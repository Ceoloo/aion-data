import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDataLayer, type DataLayer } from '../../src/index.js';
import { createTestDataLayer, ensureMigrated, testConnectionString, truncateAll } from '../setup/test-db.js';
import { makeHuman } from '../setup/fixtures.js';

const APP = 'aion_principal_history_app_probe';
const ADMIN = 'aion_principal_history_admin_probe';
const key = { issuer: 'https://auth.example.test/realms/aion', subject: 'fixture-subject', clientId: 'aion-console' };
interface HistoryRow {
  operation: string; version: number; status: string; roles: string[]; actor_id: string; changed_by: string; db_login: string;
}

describe('sign-in binding version and history: enforced by PostgreSQL', () => {
  let owner: DataLayer;
  let app: DataLayer;
  let provisioner: DataLayer;
  let actorId: string;

  function connect(role: string) {
    const url = new URL(testConnectionString());
    url.username = role;
    url.password = role;
    return createDataLayer({ connectionString: url.toString() });
  }
  const run = (sql: string, params?: unknown[]) => owner.pool.query(sql, params);
  const insert = (version = 1) => run(
    `INSERT INTO aion_auth.principal_bindings
      (issuer,subject,client_id,principal_id,actor_id,kind,tenant_ids,roles,status,version,provisioned_by,changed_by)
     VALUES ($1,$2,$3,'operator-1',$4,'operator',ARRAY['tenant-a'],ARRAY['invoke'],'active',$5,'alice','alice')`,
    [key.issuer, key.subject, key.clientId, actorId, version]);
  const binding = async () => (await owner.pool.query<{ version: number; changed_by: string; moved: boolean }>(
    'SELECT version, changed_by, updated_at > created_at AS moved FROM aion_auth.principal_bindings')).rows[0];
  const history = async () => (await owner.pool.query<HistoryRow>(
    `SELECT operation, version, status, roles, actor_id, changed_by, db_login
       FROM aion_auth.principal_binding_history ORDER BY history_id`)).rows;
  async function as(name: string, sql: string) {
    const client = await owner.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('aion.changed_by', $1, true)", [name]);
      await client.query(sql);
      await client.query('COMMIT');
    } finally { client.release(); }
  }

  beforeAll(async () => {
    owner = createTestDataLayer();
    await ensureMigrated(owner);
    for (const role of [APP, ADMIN]) {
      await run(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN
          CREATE ROLE ${role} LOGIN PASSWORD '${role}' NOSUPERUSER;
        END IF;
      END $$`);
      await run(`GRANT USAGE ON SCHEMA aion_auth TO ${role}`);
    }
    await run(`GRANT SELECT ON aion_auth.principal_bindings TO ${APP}`);
    // A provisioner that can edit bindings but was never granted the history.
    await run(`GRANT SELECT, UPDATE ON aion_auth.principal_bindings TO ${ADMIN}`);
    app = connect(APP);
    provisioner = connect(ADMIN);
  });
  afterAll(async () => { await app.close(); await provisioner.close(); await owner.close(); });
  beforeEach(async () => {
    await truncateAll(owner);
    const actor = makeHuman('History Operator');
    await owner.actors.save(actor);
    actorId = actor.actorId;
    await insert();
  });

  it('revoking and restoring access never returns to an earlier version', async () => {
    expect(await app.identityBindings.getActive(key)).toBeDefined();
    await run("UPDATE aion_auth.principal_bindings SET status='revoked'");
    expect(await app.identityBindings.getActive(key)).toBeUndefined();
    await run("UPDATE aion_auth.principal_bindings SET status='active'");
    expect(await app.identityBindings.getActive(key)).toBeDefined();
    expect(await binding()).toMatchObject({ version: 3, moved: true });
    expect((await history()).map((h) => [h.operation, h.version, h.status])).toEqual([
      ['insert', 1, 'active'], ['update', 2, 'revoked'], ['update', 3, 'active'],
    ]);
  });
  it('every kind of access change is a new recorded version', async () => {
    const other = makeHuman('Replacement Operator');
    await owner.actors.save(other);
    const changes = ["roles=ARRAY['invoke','approve']", "tenant_ids=ARRAY['tenant-a','tenant-b']",
      "expires_at=now()+interval '1 hour'", "principal_id='operator-2'", `actor_id='${other.actorId}'`,
      "kind='service',roles=ARRAY['invoke']"];
    for (const [i, set] of changes.entries()) {
      await run(`UPDATE aion_auth.principal_bindings SET ${set}`);
      expect((await binding())?.version).toBe(i + 2);
    }
    const rows = await history();
    expect(rows).toHaveLength(changes.length + 1);
    expect(rows[1]?.roles).toEqual(['invoke', 'approve']);
    expect(rows.at(-1)?.actor_id).toBe(other.actorId);
  });
  it('names the editor, never the previous one', async () => {
    const login = new URL(testConnectionString()).username;
    await run("UPDATE aion_auth.principal_bindings SET status='disabled'");
    await run("UPDATE aion_auth.principal_bindings SET status='active', changed_by='bob'");
    await as('carol', "UPDATE aion_auth.principal_bindings SET status='revoked'");
    await as('dave', 'DELETE FROM aion_auth.principal_bindings');
    expect((await history()).map((h) => h.changed_by)).toEqual(['alice', `db:${login}`, 'bob', 'carol', 'dave']);
  });
  it('records the real login of a provisioner that cannot read or write the history', async () => {
    await provisioner.pool.query("UPDATE aion_auth.principal_bindings SET status='revoked', changed_by='someone-else'");
    expect((await history()).at(-1)).toMatchObject({ status: 'revoked', changed_by: 'someone-else', db_login: ADMIN });
    for (const role of [provisioner, app])
      await expect(role.pool.query('SELECT 1 FROM aion_auth.principal_binding_history')).rejects.toMatchObject({ code: '42501' });
  });
  it('accepts the documented version + 1; refuses skips, rewinds and a changed sign-in; a no-op records nothing', async () => {
    await run("UPDATE aion_auth.principal_bindings SET status='revoked', version=version+1");
    expect((await binding())?.version).toBe(2);
    for (const set of ['version=9', 'version=1', "subject='other'", "client_id='other'",
      "issuer='https://other.example/realms/aion'", "provisioned_by='bob'"])
      await expect(run(`UPDATE aion_auth.principal_bindings SET ${set}`)).rejects.toMatchObject({ code: '23514' });
    await run("UPDATE aion_auth.principal_bindings SET status='revoked'");
    expect((await history()).map((h) => h.version)).toEqual([1, 2]);
  });
  it('ignores a supplied version, and a re-created sign-in never reuses one', async () => {
    await run("UPDATE aion_auth.principal_bindings SET status='disabled'");
    await run('DELETE FROM aion_auth.principal_bindings');
    await insert(2147483647);
    expect((await history()).map((h) => [h.operation, h.version])).toEqual([
      ['insert', 1], ['update', 2], ['delete', 2], ['insert', 3],
    ]);
  });
  it('concurrent edits each get their own version', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      run('UPDATE aion_auth.principal_bindings SET tenant_ids=ARRAY[$1::text]', [`tenant-${i}`])));
    expect((await history()).map((h) => h.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
  it('an exhausted sign-in can still be shut off, but never becomes active again', async () => {
    // Only a row that predates 0024 can hold this version; write one as the owner.
    await run(`BEGIN;
      ALTER TABLE aion_auth.principal_bindings DISABLE TRIGGER USER;
      UPDATE aion_auth.principal_bindings SET version = 2147483647;
      ALTER TABLE aion_auth.principal_bindings ENABLE TRIGGER USER;
      COMMIT`);
    await run("UPDATE aion_auth.principal_bindings SET status='disabled'");
    await run("UPDATE aion_auth.principal_bindings SET status='revoked'");
    await expect(run("UPDATE aion_auth.principal_bindings SET status='active'")).rejects.toMatchObject({ code: '23514' });
    expect(await app.identityBindings.getActive(key)).toBeUndefined();
  });
  it('history cannot be edited, even by the owner', async () => {
    for (const sql of ["UPDATE aion_auth.principal_binding_history SET changed_by='x'",
      'DELETE FROM aion_auth.principal_binding_history', 'TRUNCATE aion_auth.principal_binding_history'])
      await expect(run(sql)).rejects.toMatchObject({ code: '42501' });
  });
});
