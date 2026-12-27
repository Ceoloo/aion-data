import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDataLayer, type DataLayer, type LabelAgreement, type LabelArtist, type LabelChange, type LabelEarning, type LabelRelease } from '../../src/index.js';
import { createTestDataLayer, ensureMigrated, testConnectionString, truncateAll } from '../setup/test-db.js';

const APP = 'aion_label_app_probe';
const artist = (over: Partial<LabelArtist> = {}): LabelArtist => ({ id: 'a1', revision: 0, name: 'First Act', genre: '', location: '', ...over });
const release = (over: Partial<LabelRelease> = {}): LabelRelease => ({
  id: 'r1', revision: 0, artistId: 'a1', title: 'Song', type: 'Single', date: '2027-03-05', upc: '', state: 'In progress', tasks: [{ id: 't1' }], tracks: [], ...over });
const agreement = (over: Partial<LabelAgreement> = {}): LabelAgreement => ({
  id: 'd1', revision: 0, artistId: 'a1', type: 'Single deal', counterparty: '', start: '2026-01-01', end: '2027-12-31', territory: '', share: 62.5, advance: 100_000_000, state: 'Signed', ...over });
const earning = (id: string, over: Partial<LabelEarning> = {}): LabelEarning => ({
  id, date: '2026-02-01', source: 'Store', artistId: 'a1', release: 'R', song: 'S', amount: 3400, streams: null, territory: 'US', ...over });

/** Everything runs as a non-owner login, the way Runtime connects. */
describe('music label records: access enforced by PostgreSQL', () => {
  let owner: DataLayer;
  let app: DataLayer;
  let tenant: string | undefined;

  const member = (principal: string, edit: boolean, restricted: boolean, t = 'label-a', status = 'active') => owner.pool.query(
    `INSERT INTO aion_auth.label_members (tenant_id, principal_id, can_edit, restricted, status, changed_by) VALUES ($1,$2,$3,$4,$5,'admin')`, [t, principal, edit, restricted, status]);
  const save = (principal: string, ...changes: LabelChange[]) => app.transaction(tx => tx.label.save(principal, changes));
  const read = (principal: string) => app.transaction(tx => tx.label.snapshot(principal));
  const refused = (p: Promise<unknown>, reason: string) => expect(p).rejects.toMatchObject({ reason });
  /** Raw SQL as the app login, so a repository mistake is not what stops it. */
  const raw = (principal: string | null, sql: string) => app.transaction(async () => {
    const client = await app.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('aion.tenant_id',$1,true), set_config('aion.label_principal',$2,true)", [tenant ?? '', principal ?? '']);
      return await client.query(sql);
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  beforeAll(async () => {
    owner = createTestDataLayer();
    await ensureMigrated(owner);
    await owner.pool.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${APP}') THEN CREATE ROLE ${APP} LOGIN PASSWORD '${APP}' NOSUPERUSER; END IF; END $$`);
    await owner.pool.query(`GRANT USAGE ON SCHEMA public, aion_auth TO ${APP}`);
    await owner.pool.query(`GRANT SELECT, INSERT, UPDATE ON label_state, label_artists, label_releases, label_agreements, label_earnings TO ${APP}`);
    const url = new URL(testConnectionString()); url.username = APP; url.password = APP;
    app = createDataLayer({ connectionString: url.toString(), tenantContext: () => tenant });
  });
  afterAll(async () => { await app.close(); await owner.close(); });
  beforeEach(async () => {
    await truncateAll(owner);
    tenant = 'label-a';
    await member('boss', true, true); await member('staff', true, false); await member('viewer', false, false); await member('auditor', false, true);
    await member('gone', true, true, 'label-a', 'revoked'); await member('other-boss', true, true, 'label-b');
  });

  it('saves and reads back every field, and counts revisions itself', async () => {
    expect(await read('boss')).toEqual({ access: { edit: true, restricted: true }, version: 0, earningsVersion: 0, artists: [], releases: [], agreements: [] });
    // A release before its artist: order within one save does not matter.
    expect(await save('boss', { kind: 'release', record: release() }, { kind: 'artist', record: artist() }, { kind: 'agreement', record: agreement() })).toEqual({ version: 1, earningsVersion: 0 });
    expect(await read('boss')).toMatchObject({ version: 1, artists: [artist({ revision: 1 })], releases: [release({ revision: 1 })], agreements: [agreement({ revision: 1 })] });
    await save('boss', { kind: 'artist', record: artist({ revision: 1, name: 'Renamed' }) });
    expect((await read('boss'))!.artists).toEqual([artist({ revision: 2, name: 'Renamed' })]);
  });

  it('agreements and earnings need the extra permission, and the others are told they exist only as null', async () => {
    await save('boss', { kind: 'artist', record: artist() }, { kind: 'agreement', record: agreement() });
    await app.transaction(tx => tx.label.addEarnings('boss', 0, [earning('e1')]));
    for (const who of ['staff', 'viewer']) {
      expect(await read(who)).toMatchObject({ access: { restricted: false }, agreements: null, earningsVersion: null });
      await refused(app.transaction(tx => tx.label.earnings(who, 1, 0, 10)), 'forbidden');
      for (const t of ['label_agreements', 'label_earnings']) expect((await raw(who, `SELECT 1 FROM ${t}`)).rowCount).toBe(0);
    }
    await refused(save('staff', { kind: 'agreement', record: agreement({ id: 'd2' }) }), 'forbidden');
    await refused(app.transaction(tx => tx.label.addEarnings('staff', 1, [earning('e2')])), 'forbidden');
    expect((await raw('staff', 'UPDATE label_agreements SET share = 1')).rowCount).toBe(0);
    await expect(raw('staff', `INSERT INTO label_agreements (tenant_id,id,artist_id,type,counterparty,starts_on,ends_on,territory,share,advance,state,updated_by) VALUES ('label-a','x','a1','Producer','','2026-01-01','2026-02-01','',0,0,'Draft','')`)).rejects.toMatchObject({ code: '42501' });
    // Seeing them is not permission to change them.
    expect((await read('auditor'))!.agreements).toHaveLength(1);
    await refused(app.transaction(tx => tx.label.clearEarnings('auditor', 1)), 'forbidden');
  });

  it('no membership, a revoked one, another label or no tenant means nothing at all', async () => {
    await save('boss', { kind: 'artist', record: artist() });
    for (const who of ['stranger', 'gone', 'other-boss']) {
      expect(await read(who)).toBeUndefined();
      await refused(save(who, { kind: 'artist', record: artist({ id: 'a2', name: 'X' }) }), 'forbidden');
      expect((await raw(who, 'SELECT 1 FROM label_artists')).rowCount).toBe(0);
    }
    expect((await raw(null, 'SELECT 1 FROM label_artists')).rowCount).toBe(0);
    await refused(save('viewer', { kind: 'artist', record: artist({ revision: 1 }) }), 'forbidden');
    tenant = 'label-b';
    expect(await read('other-boss')).toMatchObject({ artists: [] }); expect(await read('boss')).toBeUndefined();
    await save('other-boss', { kind: 'artist', record: artist({ name: 'Same id, other label' }) });
    tenant = undefined; expect(await read('boss')).toBeUndefined();
    tenant = 'label-a'; expect((await read('boss'))!.artists[0]!.name).toBe('First Act');
    await expect(raw('boss', `UPDATE label_artists SET tenant_id = 'label-b'`)).rejects.toThrow();
  });

  it('the principal never outlives its transaction', async () => {
    await save('boss', { kind: 'artist', record: artist() });
    for (let i = 0; i < 12; i++) expect((await app.pool.query('SELECT 1 FROM label_artists')).rowCount).toBe(0);
    expect(await app.label.snapshot('boss').catch(() => undefined)).toBeUndefined();
  });

  it('refuses a stale save and keeps none of it', async () => {
    await save('boss', { kind: 'artist', record: artist() });
    await save('staff', { kind: 'artist', record: artist({ revision: 1, genre: 'Soul' }) });
    await refused(save('boss', { kind: 'release', record: release() }, { kind: 'artist', record: artist({ revision: 1, genre: 'Rock' }) }), 'stale');
    await refused(save('boss', { kind: 'artist', record: artist({ name: 'Same id again' }) }), 'stale');
    expect(await read('boss')).toMatchObject({ version: 2, releases: [], artists: [{ genre: 'Soul', revision: 2 }] });
    const both = await Promise.allSettled([1, 2].map(n => save('boss', { kind: 'artist', record: artist({ revision: 2, genre: `G${n}` }) })));
    expect(both.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('an artist in use stays, even when the user of it is hidden from the caller', async () => {
    await save('boss', { kind: 'artist', record: artist() }, { kind: 'agreement', record: agreement() });
    await refused(save('staff', { kind: 'artist', remove: { id: 'a1', revision: 1 } }), 'in_use');
    await refused(save('boss', { kind: 'release', record: release({ artistId: 'nobody' }) }), 'in_use');
    await save('boss', { kind: 'artist', remove: { id: 'a1', revision: 1 } }, { kind: 'agreement', remove: { id: 'd1', revision: 1 } });
    expect(await read('boss')).toMatchObject({ artists: [], agreements: [] });
    await refused(save('boss', { kind: 'release', record: release() }), 'in_use');
    await refused(save('boss', { kind: 'artist', record: artist({ revision: 2 }) }), 'stale'); // removed is final
    await save('boss', { kind: 'artist', record: artist({ id: 'a2' }) }); // the name is free again
    await refused(save('boss', { kind: 'artist', record: artist({ id: 'a3', name: ' first ACT ' }) }), 'duplicate_name');
  });

  it('earnings: exact amounts, pages, one winner per file, and rows that never change', async () => {
    await save('boss', { kind: 'artist', record: artist() });
    const add = (v: number, rows: LabelEarning[]) => app.transaction(tx => tx.label.addEarnings('boss', v, rows));
    const page = (v: number, after = 0) => app.transaction(tx => tx.label.earnings('boss', v, after, 2));
    const race = await Promise.allSettled([1, 2].map(n => add(0, [earning(`x${n}`), earning(`y${n}`, { amount: -5, streams: 9_000_000_000 }), earning(`z${n}`)])));
    expect(race.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const one = await page(1), two = await page(1, one.next!);
    expect([one.earnings.length, two.earnings.length, two.next]).toEqual([2, 1, null]);
    expect(one.earnings[1]).toMatchObject({ amount: -5, streams: 9_000_000_000, date: '2026-02-01' });
    await refused(page(0), 'stale'); await refused(add(1, [earning('bad', { artistId: 'nobody' })]), 'in_use');
    await expect(raw('boss', 'UPDATE label_earnings SET amount = 1')).rejects.toThrow(/only be marked removed/);
    expect(await app.transaction(tx => tx.label.clearEarnings('boss', 1))).toMatchObject({ earningsVersion: 2 });
    expect((await page(2)).earnings).toEqual([]);
    const kept = await owner.pool.query('SELECT DISTINCT removed_by, amount FROM label_earnings ORDER BY amount'); expect(kept.rows).toEqual([{ removed_by: 'boss', amount: '-5' }, { removed_by: 'boss', amount: '3400' }]);
  });

  it('records who changed what, where the app cannot reach it', async () => {
    await save('boss', { kind: 'artist', record: artist() }, { kind: 'agreement', record: agreement() });
    await save('boss', { kind: 'agreement', record: agreement({ revision: 1, share: 50 }) });
    const { rows } = await owner.pool.query(`SELECT record_kind, revision, record->>'share' AS share, principal_id, db_login FROM aion_auth.label_history WHERE record_kind='agreement' ORDER BY history_id`);
    expect(rows).toEqual([{ record_kind: 'agreement', revision: 1, share: '62.50', principal_id: 'boss', db_login: APP }, { record_kind: 'agreement', revision: 2, share: '50.00', principal_id: 'boss', db_login: APP }]);
    for (const sql of ['SELECT 1 FROM aion_auth.label_history', 'SELECT 1 FROM aion_auth.label_members', `INSERT INTO aion_auth.label_members (tenant_id,principal_id,changed_by) VALUES ('label-a','me','me')`, 'DELETE FROM label_artists']) {
      await expect(raw('boss', sql)).rejects.toMatchObject({ code: '42501' });
    }
    await expect(owner.pool.query('DELETE FROM aion_auth.label_history')).rejects.toThrow(/append-only/);
  });
});
