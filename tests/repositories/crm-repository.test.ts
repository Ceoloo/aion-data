import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDataLayer, type CrmChange, type CrmKind, type DataLayer } from '../../src/index.js';
import { createTestDataLayer, ensureMigrated, testConnectionString, truncateAll } from '../setup/test-db.js';

const APP = 'aion_crm_app_probe';
const add = (kind: CrmKind, id: string, body: Record<string, unknown> = {}, revision = 0): CrmChange => ({ kind, id, revision, body });
const drop = (kind: CrmKind, id: string, revision = 1): CrmChange => ({ kind, id, revision, remove: true });
const contact = (id: string, ownerId: string | null, over = {}) => add('contacts', id, { first: id, ownerId, ...over });
const booking = (id: string, memberIds: string[], contactId: string | null = null, over = {}) => add('bookings', id, { calendarId: 'cal', contactId, memberIds, start: 'S', end: 'E', state: 'Confirmed', title: 'Private title', ...over });
const pipe = add('pipelines', 'p1', { stages: [{ id: 's1' }, { id: 's2' }] });
const deal = (id: string, over = {}) => add('deals', id, { contactId: null, ownerId: null, pipelineId: 'p1', stageId: 's1', value: 500, ...over });

/** Everything runs as a non-owner login, the way Runtime connects. */
describe('crm records: access enforced by PostgreSQL', () => {
  let owner: DataLayer, app: DataLayer, tenant: string | undefined;
  const member = (principal: string, over: Partial<{ edit: boolean; manage: boolean; deals: boolean; messages: boolean; scope: string; status: string; tenant: string }> = {}) => {
    const m = { edit: true, manage: false, deals: false, messages: false, scope: 'own', status: 'active', tenant: 'crm-a', ...over };
    return owner.pool.query(`INSERT INTO aion_auth.crm_members (tenant_id, principal_id, member_id, can_edit, can_manage, sees_deals, sees_messages, scope, status, changed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'admin')`,
      [m.tenant, principal, `m-${principal}`, m.edit, m.manage, m.deals, m.messages, m.scope, m.status]);
  };
  const read = (who: string, ask: { since?: number; version?: number; after?: string; limit?: number } = {}) => app.transaction((tx) => tx.crm.read(who, { limit: 1000, ...ask }));
  const version = async () => Number((await owner.pool.query('SELECT coalesce(max(version), 0) AS v FROM crm_state WHERE tenant_id = $1', [tenant])).rows[0].v);
  const save = async (who: string, ...changes: CrmChange[]) => { const v = await version(); return app.transaction((tx) => tx.crm.save(who, v, changes)); };
  const refused = (p: Promise<unknown>, reason: string) => expect(p).rejects.toMatchObject({ reason });
  const ids = async (who: string) => (await read(who))!.rows.map((r) => `${r.kind}/${r.id}`);
  /** Raw SQL as the app login, so a repository mistake is not what stops it. */
  const raw = async (who: string | null, sql: string) => {
    const client = await app.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('aion.tenant_id',$1,true), set_config('aion.crm_principal',$2,true)", [tenant ?? '', who ?? '']);
      return await client.query(sql);
    } finally { await client.query('ROLLBACK'); client.release(); }
  };

  beforeAll(async () => {
    owner = createTestDataLayer(); await ensureMigrated(owner);
    await owner.pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${APP}') THEN CREATE ROLE ${APP} LOGIN PASSWORD '${APP}' NOSUPERUSER; END IF; END $$`);
    await owner.pool.query(`GRANT USAGE ON SCHEMA public, aion_auth TO ${APP}`);
    await owner.pool.query(`GRANT SELECT, INSERT, UPDATE ON crm_state, crm_records TO ${APP}`);
    const url = new URL(testConnectionString()); url.username = APP; url.password = APP;
    app = createDataLayer({ connectionString: url.toString(), tenantContext: () => tenant });
  });
  afterAll(async () => { await app.close(); await owner.close(); });
  beforeEach(async () => {
    await truncateAll(owner); tenant = 'crm-a';
    await member('boss', { manage: true, deals: true, messages: true, scope: 'all' }); await member('dana'); await member('cole', { deals: true, messages: true }); await member('desk', { scope: 'all' });
    await member('viewer', { edit: false, scope: 'all' }); await member('gone', { manage: true, scope: 'all', status: 'revoked' }); await member('other', { manage: true, scope: 'all', tenant: 'crm-b' });
  });

  it('saves and reads back, all or none, and counts revisions itself', async () => {
    expect(await read('boss')).toEqual({ access: { memberId: 'm-boss', edit: true, manage: true, deals: true, messages: true, all: true }, version: 0, full: true, rows: [], removed: [], next: null, busy: [] });
    // Given out of order: messages before their conversation, and that before its contact.
    expect(await save('boss', add('messages', 'x1', { threadId: 't1', by: null, text: 'hi' }), add('threads', 't1', { contactId: 'c1', ownerId: null }), contact('c1', 'm-dana'))).toEqual({ version: 1 });
    expect((await read('boss'))!.rows).toContainEqual({ kind: 'contacts', id: 'c1', revision: 1, body: { first: 'c1', ownerId: 'm-dana' } });
    await refused(save('boss', contact('c2', null), add('contacts', 'c1', { first: 'New', ownerId: null }, 9)), 'stale'); expect(await ids('boss')).not.toContain('contacts/c2');
    await refused(save('boss', contact('c1', null)), 'stale'); await save('boss', add('contacts', 'c1', { first: 'New', ownerId: null }, 1));
    expect((await read('boss'))!.rows.find((r) => r.id === 'c1')).toMatchObject({ revision: 2, body: { first: 'New' } });
  });
  it('sends only what changed, and pages stay on one version', async () => {
    await save('boss', contact('c1', null), contact('c2', null), contact('c3', null)); await save('boss', add('contacts', 'c1', { first: 'New', ownerId: null }, 1), drop('contacts', 'c2'));
    expect(await read('boss', { since: 1 })).toMatchObject({ version: 2, full: false, rows: [{ id: 'c1', revision: 2 }], removed: [{ kind: 'contacts', id: 'c2' }] });
    expect(await read('boss', { since: 2 })).toMatchObject({ full: false, rows: [], removed: [] });
    const first = (await read('boss', { limit: 1 }))!; expect(first).toMatchObject({ rows: [{ id: 'c1' }], next: 'contacts/c1' }); expect(await read('boss', { limit: 1, after: first.next!, version: 2 })).toMatchObject({ rows: [{ id: 'c3' }], next: null });
    await save('boss', contact('c4', null)); await refused(read('boss', { limit: 1, after: first.next!, version: 2 }), 'stale');
  });
  it('someone limited to their own sees their contacts, what belongs to them and their own work', async () => {
    await save('boss', pipe, contact('hers', 'm-dana'), contact('his', 'm-cole'), contact('nobody', null), add('notes', 'n1', { contactId: 'hers', by: null }), add('notes', 'n2', { contactId: 'his', by: null }),
      add('tasks', 'k1', { contactId: 'his', ownerId: 'm-dana' }), add('tasks', 'k2', { contactId: 'nobody', ownerId: null }), booking('b1', ['m-dana'], 'his'), booking('b2', ['m-cole'], 'his'), booking('b3', ['m-cole'], 'hers'),
      deal('d1', { contactId: 'hers' }), deal('d2', { contactId: 'his' }), add('threads', 't1', { contactId: 'hers', ownerId: null }), add('threads', 't2', { contactId: 'his', ownerId: null }), add('messages', 'x1', { threadId: 't2', by: null }), add('messages', 'x2', { threadId: 't1', by: null }));
    expect((await ids('dana')).sort()).toEqual(['bookings/b1', 'bookings/b3', 'contacts/hers', 'notes/n1', 'pipelines/p1', 'tasks/k1']);
    expect((await ids('cole')).sort()).toEqual(['bookings/b1', 'bookings/b2', 'bookings/b3', 'contacts/his', 'deals/d2', 'messages/x1', 'notes/n2', 'pipelines/p1', 'tasks/k1', 'threads/t2']);
    // Dana knows when Cole is taken, not who with.
    const page = (await read('dana'))!; expect(page.busy).toEqual([{ id: 'b2', calendarId: 'cal', start: 'S', end: 'E', memberIds: ['m-cole'] }]); expect((await read('boss'))!.busy).toEqual([]);
    // Everyone's contacts, but not their money or messages.
    const desk = await ids('desk'); expect(desk).toContain('contacts/his'); expect(desk.filter((i) => /deals|threads|messages/.test(i))).toEqual([]);
    for (const k of ['deals', 'threads', 'messages']) expect((await raw('desk', `SELECT 1 FROM crm_records WHERE kind = '${k}'`)).rowCount).toBe(0);
    // They can take on and hand over their own, not reach into a colleague's.
    await save('dana', contact('fresh', 'm-dana')); await refused(save('dana', contact('x', 'm-cole')), 'forbidden'); await refused(save('dana', add('contacts', 'his', { first: 'Mine', ownerId: 'm-dana' }, 1)), 'stale');
    await save('dana', add('contacts', 'fresh', { first: 'fresh', ownerId: 'm-cole' }, 1)); expect(await ids('dana')).not.toContain('contacts/fresh'); expect(await ids('cole')).toContain('contacts/fresh');
    expect((await read('dana', { since: 0 }))!.full).toBe(true);
  });
  it('no membership, a revoked one, another tenant or no tenant means nothing at all', async () => {
    await save('boss', contact('c1', null), add('settings', 'main', { business: 'A' }));
    for (const who of ['stranger', 'gone', 'other']) { expect(await read(who)).toBeUndefined(); await refused(save(who, contact('c2', null)), 'forbidden'); expect((await raw(who, 'SELECT 1 FROM crm_records')).rowCount).toBe(0); }
    expect((await raw(null, 'SELECT 1 FROM crm_records')).rowCount).toBe(0); expect((await raw('stranger', "SELECT aion_crm_changed_since('contacts', 0) AS c, (SELECT count(*) FROM aion_crm_busy()) AS b")).rows[0]).toEqual({ c: false, b: '0' });
    await refused(save('viewer', contact('c2', null)), 'forbidden'); expect((await raw('viewer', "UPDATE crm_records SET body = '{}'")).rowCount).toBe(0);
    tenant = 'crm-b'; expect(await read('other')).toMatchObject({ rows: [] }); await save('other', contact('c1', null)); expect(await read('boss')).toBeUndefined();
    tenant = undefined; expect(await read('boss')).toBeUndefined();
    for (const t of ['aion_auth.crm_members', 'aion_auth.crm_history']) { tenant = 'crm-a'; await expect(raw('boss', `SELECT * FROM ${t}`)).rejects.toMatchObject({ code: '42501' }); }
    await expect(raw('boss', 'DELETE FROM crm_records')).rejects.toMatchObject({ code: '42501' }); await expect(raw('boss', "SELECT aion_auth.crm_erase_contact('crm-a','c1','me')")).rejects.toMatchObject({ code: '42501' });
  });
  it('setup needs a manager, but anyone may set their own hours', async () => {
    await save('boss', pipe, add('members', 'm-dana', { role: 'Member', hours: 1 }), add('members', 'm-cole', { role: 'Member' }));
    for (const c of [add('calendars', 'x'), add('settings', 'main'), add('pipelines', 'p1', {}, 1), add('rules', 'r'), add('members', 'm-cole', { role: 'Member', hours: 2 }, 1), add('members', 'm-dana', { role: 'Admin' }, 1), add('members', 'm-new')]) await expect(save('dana', c), JSON.stringify(c)).rejects.toMatchObject({ reason: expect.stringMatching(/forbidden|stale/) });
    await save('dana', add('members', 'm-dana', { role: 'Member', hours: 2 }, 1)); await save('dana', add('lists', 'l1'), add('snippets', 's1'));
    expect((await read('boss'))!.rows.find((r) => r.id === 'm-dana')!.body).toEqual({ role: 'Member', hours: 2 });
  });
  it('nobody writes in another name or rewrites what someone said', async () => {
    await save('boss', contact('c1', 'm-dana'), add('rooms', 'r1'), add('chats', 'h1', { roomId: 'r1', by: 'm-boss', text: 'a', contactId: 'c1' }), add('notes', 'n1', { contactId: 'c1', by: 'm-boss', text: 'a' }));
    for (const c of [add('chats', 'h2', { by: 'm-boss', text: 'x', contactId: null }), add('notes', 'n2', { contactId: 'c1', by: 'm-cole' }), add('chats', 'h1', { roomId: 'r1', by: 'm-boss', text: 'b', contactId: 'c1' }, 1), add('chats', 'h1', { roomId: 'r1', by: 'm-dana', text: 'a', contactId: 'c1' }, 1), drop('chats', 'h1'), add('notes', 'n1', { contactId: 'c1', by: 'm-boss', text: 'b' }, 1)]) await refused(save('dana', c), 'forbidden');
    // She may still remove her own contact, which unlinks the chat and takes the note with it.
    await save('dana', drop('contacts', 'c1'), drop('notes', 'n1'), add('chats', 'h1', { roomId: 'r1', by: 'm-boss', text: 'a', contactId: null }, 1)); await save('dana', add('chats', 'h3', { by: 'm-dana', text: 'x', contactId: null }));
  });
  it('two devices cannot take the same time', async () => {
    await save('boss', contact('c1', null)); const seen = await version(), take = (who: string, id: string) => app.transaction((tx) => tx.crm.save(who, seen, [booking(id, [`m-${who}`])]));
    const both = await Promise.allSettled([take('dana', 'b1'), take('cole', 'b2')]); expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']); expect((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ reason: 'stale' });
    // Something else changing meanwhile doesn't get in the way, and a version from the future is refused.
    await app.transaction((tx) => tx.crm.save('dana', seen, [add('lists', 'l1')])); await refused(app.transaction((tx) => tx.crm.save('dana', 99, [add('lists', 'l2')])), 'stale');
  });
  it('a contact, conversation or stage still in use cannot disappear, even when the use is hidden', async () => {
    await save('boss', pipe, contact('c1', 'm-dana'), deal('d1', { contactId: 'c1' }), add('threads', 't1', { contactId: 'c1', ownerId: null }));
    await refused(save('dana', drop('contacts', 'c1')), 'in_use'); expect(await ids('dana')).toContain('contacts/c1');
    await refused(save('boss', add('messages', 'x', { threadId: 'none', by: null })), 'in_use'); await refused(save('boss', add('notes', 'n', { contactId: 'none', by: null })), 'in_use');
    await refused(save('boss', add('pipelines', 'p1', { stages: [{ id: 's2' }] }, 1)), 'in_use'); await refused(save('boss', drop('pipelines', 'p1')), 'in_use'); await refused(save('boss', deal('d2', { stageId: 'zz' })), 'in_use');
    await save('boss', add('pipelines', 'p1', { stages: [{ id: 's1' }] }, 1));
    await save('boss', drop('contacts', 'c1'), drop('threads', 't1'), deal('d1', { contactId: null, name: 'x' }).revision === 0 ? { kind: 'deals', id: 'd1', revision: 1, body: { contactId: null, ownerId: null, pipelineId: 'p1', stageId: 's1' } } : drop('deals', 'd1'));
    await refused(save('boss', add('contacts', 'c1', { first: 'Back' }, 2)), 'stale');
  });
  it('removing empties the record, history keeps every version, and a person can be erased from it', async () => {
    await save('boss', contact('c1', null, { email: 'lee@example.com' }), contact('c2', null), add('threads', 't1', { contactId: 'c1', ownerId: null }), add('messages', 'x1', { threadId: 't1', by: null, text: 'secret' }));
    const erase = () => owner.pool.query("SELECT aion_auth.crm_erase_contact('crm-a','c1','Admin') AS n"); await expect(erase()).rejects.toThrow(/remove this contact/);
    await save('boss', drop('contacts', 'c1'), drop('threads', 't1'), drop('messages', 'x1'));
    expect((await owner.pool.query("SELECT count(*) FROM crm_records WHERE body::text ~ 'lee@|secret'")).rows[0].count).toBe('0');
    const kept = async () => Number((await owner.pool.query("SELECT count(*) FROM aion_auth.crm_history WHERE record::text ~ 'lee@|secret'")).rows[0].count); expect(await kept()).toBe(2);
    await expect(owner.pool.query("UPDATE aion_auth.crm_history SET principal_id = 'x'")).rejects.toThrow(/append-only/); await expect(owner.pool.query('DELETE FROM aion_auth.crm_history')).rejects.toThrow(/append-only/);
    expect((await erase()).rows[0].n).toBe('6'); expect(await kept()).toBe(0);
    expect((await owner.pool.query("SELECT principal_id, db_login, record IS NULL AS blank, erased_by FROM aion_auth.crm_history WHERE record_id IN ('c1','c2') ORDER BY record_id, revision")).rows).toEqual([
      { principal_id: 'boss', db_login: APP, blank: true, erased_by: 'Admin' }, { principal_id: 'boss', db_login: APP, blank: true, erased_by: 'Admin' }, { principal_id: 'boss', db_login: APP, blank: false, erased_by: null }]);
  });
});
