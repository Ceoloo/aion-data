import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newRequestId } from '@aion/core';
import { createDataLayer, type DataLayer } from '../../src/index.js';
import { createTestDataLayer, ensureMigrated, testConnectionString, truncateAll } from '../setup/test-db.js';
import { makeAgent } from '../setup/fixtures.js';

const APP = 'aion_binding_history_probe';
const ADMIN = 'aion_binding_provisioner_probe';
interface HistoryRow {
  operation: string; version: number; capabilities: string[]; status: string; changed_by: string; db_login: string;
}

describe('connector binding version and history: enforced by PostgreSQL', () => {
  let owner: DataLayer;
  let app: DataLayer;
  let provisioner: DataLayer;
  let actorId: string;
  let run = 0;
  let principal: string;

  function connect(role: string, tenantContext?: () => string) {
    const url = new URL(testConnectionString());
    url.username = role;
    url.password = role;
    return createDataLayer({ connectionString: url.toString(), ...(tenantContext ? { tenantContext } : {}) });
  }
  const insert = (version?: number) => owner.pool.query(
    `INSERT INTO aion_auth.connector_bindings
      (tenant_id,source,source_instance,principal_id,actor_id,principal_kind,permissions,capabilities,
       status,expires_at,provisioned_by,changed_by${version ? ',version' : ''})
     VALUES ('tenant-a','paperclip','ops-1',$1,$2,'agent-worker',ARRAY['reference.read','intent.submit'],
       ARRAY['code.review'],'active',now()+interval '1 hour','alice','alice'${version ? `,${version}` : ''})`,
    [principal, actorId]);
  const binding = async () => (await owner.pool.query<{ version: number; changed_by: string; moved: boolean }>(
    'SELECT version, changed_by, updated_at > created_at AS moved FROM aion_auth.connector_bindings WHERE principal_id=$1',
    [principal])).rows[0];
  const history = async () => (await owner.pool.query<HistoryRow>(
    `SELECT operation, version, capabilities, status, changed_by, db_login
       FROM aion_auth.connector_binding_history WHERE principal_id=$1 ORDER BY history_id`, [principal])).rows;
  const receipt = (bindingVersion: number, capability: string, externalRef: string) =>
    app.connectorIntents.acceptOnce({ tenantId: 'tenant-a', source: 'paperclip', sourceInstance: 'ops-1',
      externalRef, principalId: principal, actorId, principalKind: 'agent-worker', bindingVersion, capability,
      requestId: newRequestId() });

  beforeAll(async () => {
    owner = createTestDataLayer();
    await ensureMigrated(owner);
    for (const role of [APP, ADMIN]) {
      await owner.pool.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN
          CREATE ROLE ${role} LOGIN PASSWORD '${role}' NOSUPERUSER;
        END IF;
      END $$`);
      await owner.pool.query(`GRANT USAGE ON SCHEMA public, aion_auth TO ${role}`);
    }
    await owner.pool.query(`GRANT SELECT ON aion_auth.connector_bindings TO ${APP}`);
    await owner.pool.query(`GRANT SELECT, INSERT ON connector_intent_receipts TO ${APP}`);
    // A provisioner that can edit bindings but was never granted the history.
    await owner.pool.query(`ALTER ROLE ${ADMIN} BYPASSRLS`);
    await owner.pool.query(`GRANT SELECT, UPDATE ON aion_auth.connector_bindings TO ${ADMIN}`);
    app = connect(APP, () => 'tenant-a');
    provisioner = connect(ADMIN);
  });
  afterAll(async () => { await app.close(); await provisioner.close(); await owner.close(); });
  beforeEach(async () => {
    await truncateAll(owner);
    principal = `history-${process.pid}-${Date.now()}-${++run}`;
    const actor = makeAgent({ tenantId: 'tenant-a' });
    await owner.actors.save(actor);
    actorId = actor.actorId;
    await insert();
  });

  it('widening capabilities without touching version still moves it, and the old version stops working', async () => {
    expect((await receipt(1, 'code.review', 'issue:1'))?.inserted).toBe(true);
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET capabilities = capabilities || '{deployment.execute}'");
    expect(await binding()).toMatchObject({ version: 2, moved: true });
    expect(await receipt(1, 'deployment.execute', 'issue:2')).toBeUndefined();
    expect((await receipt(2, 'deployment.execute', 'issue:2'))?.inserted).toBe(true);
    expect((await history()).map((h) => [h.operation, h.version, h.capabilities])).toEqual([
      ['insert', 1, ['code.review']], ['update', 2, ['code.review', 'deployment.execute']],
    ]);
  });
  it('never credits a change to the previous editor', async () => {
    const login = new URL(testConnectionString()).username;
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET status='disabled'");
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET status='active', changed_by='bob'");
    const client = await owner.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL aion.changed_by = 'bob'");
      await client.query("UPDATE aion_auth.connector_bindings SET status='revoked'");
      await client.query('COMMIT');
    } finally { client.release(); }
    expect((await history()).map((h) => h.changed_by)).toEqual(['alice', `db:${login}`, 'bob', 'bob']);
    expect((await binding())?.changed_by).toBe('bob');
  });
  it('records the real login of a provisioner that cannot read or write the history', async () => {
    await provisioner.pool.query("UPDATE aion_auth.connector_bindings SET status='revoked', changed_by='someone-else'");
    expect((await history()).at(-1)).toMatchObject({ status: 'revoked', changed_by: 'someone-else', db_login: ADMIN });
    await expect(provisioner.pool.query('SELECT 1 FROM aion_auth.connector_binding_history'))
      .rejects.toMatchObject({ code: '42501' });
  });
  it('refuses skipped or rewound versions and identity changes; a no-op records nothing', async () => {
    for (const set of ['version=5', "principal_id='other'", "source_instance='ops-2'", "principal_kind='service'", "provisioned_by='bob'"])
      await expect(owner.pool.query(`UPDATE aion_auth.connector_bindings SET ${set}`)).rejects.toMatchObject({ code: '23514' });
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET status='active'");
    expect(await binding()).toMatchObject({ version: 1, changed_by: 'alice' });
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET status='disabled', version=2");
    await expect(owner.pool.query('UPDATE aion_auth.connector_bindings SET version=1')).rejects.toMatchObject({ code: '23514' });
    expect((await history()).map((h) => h.version)).toEqual([1, 2]);
  });
  it('concurrent edits each get their own version', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      owner.pool.query('UPDATE aion_auth.connector_bindings SET capabilities=ARRAY[$1::text]', [`code.step${i}`])));
    expect((await history()).map((h) => h.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
  it('records deletion, and a re-created binding never reuses a version', async () => {
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET status='disabled'");
    await owner.pool.query('DELETE FROM aion_auth.connector_bindings');
    await insert();
    expect((await history()).map((h) => [h.operation, h.version])).toEqual([
      ['insert', 1], ['update', 2], ['delete', 2], ['insert', 3],
    ]);
    expect(await receipt(1, 'code.review', 'issue:1')).toBeUndefined();
  });
  it('names the editor the same way on creation as on later changes', async () => {
    await owner.pool.query('DELETE FROM aion_auth.connector_bindings');
    const client = await owner.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL aion.changed_by = 'bob'");
      await client.query(
        `INSERT INTO aion_auth.connector_bindings
          (tenant_id,source,source_instance,principal_id,actor_id,principal_kind,permissions,expires_at,provisioned_by,changed_by)
         VALUES ('tenant-a','paperclip','ops-1',$1,$2,'agent-worker',ARRAY['reference.read'],now()+interval '1 hour','alice','alice')`,
        [principal, actorId]);
      await client.query('COMMIT');
    } finally { client.release(); }
    expect((await binding())?.changed_by).toBe('bob');
    expect((await history()).at(-1)).toMatchObject({ operation: 'insert', changed_by: 'bob' });
  });
  it('ignores a caller-supplied version, so versions cannot be used up on purpose', async () => {
    await owner.pool.query('DELETE FROM aion_auth.connector_bindings');
    await insert(2147483647);
    expect((await binding())?.version).toBe(2);
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET status='revoked'");
    expect((await binding())?.version).toBe(3);
  });
  it('an exhausted binding can still be shut off, but never becomes active again', async () => {
    // Only a row that predates 0022 can hold this version; write one as the owner.
    await owner.pool.query(`BEGIN;
      ALTER TABLE aion_auth.connector_bindings DISABLE TRIGGER USER;
      UPDATE aion_auth.connector_bindings SET version = 2147483647;
      ALTER TABLE aion_auth.connector_bindings ENABLE TRIGGER USER;
      COMMIT`);
    expect((await receipt(2147483647, 'code.review', 'issue:1'))?.inserted).toBe(true);
    await expect(owner.pool.query("UPDATE aion_auth.connector_bindings SET capabilities = capabilities || '{deployment.execute}'"))
      .rejects.toMatchObject({ code: '23514' });
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET status='disabled'");
    await owner.pool.query("UPDATE aion_auth.connector_bindings SET status='revoked'");
    expect(await receipt(2147483647, 'code.review', 'issue:2')).toBeUndefined();
    await expect(owner.pool.query("UPDATE aion_auth.connector_bindings SET status='active'"))
      .rejects.toMatchObject({ code: '23514' });
    expect((await history()).map((h) => [h.version, h.status])).toEqual([
      [1, 'active'], [2147483647, 'disabled'], [2147483647, 'revoked'],
    ]);
  });
  it('a rolled-back change leaves no record', async () => {
    const client = await owner.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("UPDATE aion_auth.connector_bindings SET status='revoked'");
      await client.query('ROLLBACK');
    } finally { client.release(); }
    expect(await history()).toHaveLength(1);
  });
  it('history cannot be edited, even by the owner, and the app cannot see it', async () => {
    // (The test reset helper disables this trigger first; ordinary SQL cannot get past it.)
    for (const sql of ["UPDATE aion_auth.connector_binding_history SET changed_by='x'",
      'DELETE FROM aion_auth.connector_binding_history', 'TRUNCATE aion_auth.connector_binding_history'])
      await expect(owner.pool.query(sql)).rejects.toMatchObject({ code: '42501' });
    await expect(app.pool.query('SELECT 1 FROM aion_auth.connector_binding_history')).rejects.toMatchObject({ code: '42501' });
  });
});
