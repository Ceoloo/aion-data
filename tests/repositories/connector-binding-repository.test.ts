import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDataLayer, type ConnectorBindingKey, type DataLayer } from '../../src/index.js';
import { createTestDataLayer, ensureMigrated, testConnectionString, truncateAll } from '../setup/test-db.js';
import { makeAgent } from '../setup/fixtures.js';

const ROLE = 'aion_connector_probe';
describe('UIF-002 connector bindings: real PostgreSQL / non-owner read-only role', () => {
  let admin: DataLayer;
  let scoped: DataLayer;
  let tenant: string | undefined;
  let key: ConnectorBindingKey;
  function connect() {
    const url = new URL(testConnectionString());
    url.username = ROLE;
    url.password = ROLE;
    return createDataLayer({ connectionString: url.toString(), tenantContext: () => tenant });
  }
  async function seed(status?: 'active' | 'disabled' | 'revoked', expired = false) {
    await admin.pool.query(
      `INSERT INTO aion_auth.connector_bindings
        (tenant_id, source, source_instance, principal_id, actor_id, principal_kind,
         permissions, capabilities, expires_at, provisioned_by, changed_by)
       VALUES ($1,$2,$3,$4,$5,$6,ARRAY['reference.read','intent.submit'],
               ARRAY['code.review'],clock_timestamp() + $7::interval,'test-admin','test-admin')`,
      [key.tenantId,key.source,key.sourceInstance,key.principalId,key.actorId,key.principalKind,expired ? '-1 hour' : '1 hour'],
    );
    if (status) await admin.pool.query(
      'UPDATE aion_auth.connector_bindings SET status = $1 WHERE principal_id = $2', [status, key.principalId],
    );
  }
  beforeAll(async () => {
    admin = createTestDataLayer();
    await ensureMigrated(admin);
    await admin.pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${ROLE}') THEN
        CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE}' NOSUPERUSER NOBYPASSRLS;
      END IF;
    END $$`);
    await admin.pool.query(`GRANT USAGE ON SCHEMA public, aion_auth TO ${ROLE}`);
    await admin.pool.query(`GRANT SELECT ON aion_auth.connector_bindings TO ${ROLE}`);
    scoped = connect();
  });
  afterAll(async () => { await scoped.close(); await admin.close(); });
  beforeEach(async () => {
    await truncateAll(admin);
    tenant = 'tenant-a';
    const actor = makeAgent({ tenantId: tenant });
    await admin.actors.save(actor);
    key = { tenantId: tenant, source: 'paperclip', sourceInstance: 'ops-1',
      principalId: 'fixture-principal', actorId: actor.actorId, principalKind: 'agent-worker' };
  });
  it('defaults to disabled; exact active binding survives a fresh pool', async () => {
    await seed();
    expect(await scoped.connectorBindings.getActive(key)).toBeUndefined();
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET status = 'active', version = 2");
    const first = await scoped.connectorBindings.getActive(key);
    expect(first).toMatchObject({ ...key, status: 'active', version: 2,
      permissions: ['reference.read','intent.submit'], capabilities: ['code.review'] });
    const restarted = connect();
    try { expect(await restarted.connectorBindings.getActive(key)).toEqual(first); }
    finally { await restarted.close(); }
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET status = 'revoked', version = 3");
    expect(await scoped.connectorBindings.getActive(key)).toBeUndefined();
  });
  it('denies expired, missing tenant context and wrong connector or principal', async () => {
    await seed('active', true);
    expect(await scoped.connectorBindings.getActive(key)).toBeUndefined();
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET expires_at = now() + interval '1 hour'");
    expect(await scoped.connectorBindings.getActive(key)).toBeDefined();
    for (const altered of [
      { ...key, source: 'forge' as const }, { ...key, sourceInstance: 'other-ops' },
      { ...key, principalId: 'other-principal' }, { ...key, actorId: 'other-actor' },
      { ...key, principalKind: 'service' as const },
    ]) expect(await scoped.connectorBindings.getActive(altered)).toBeUndefined();
    tenant = 'tenant-b';
    expect(await scoped.connectorBindings.getActive(key)).toBeUndefined();
    tenant = undefined;
    expect(await scoped.connectorBindings.getActive(key)).toBeUndefined();
    expect(await admin.connectorBindings.getActive(key)).toBeUndefined();
  });
  it('app role cannot self-grant or alter bindings', async () => {
    await seed('active');
    await expect(scoped.pool.query("UPDATE aion_auth.connector_bindings SET status = 'active'")).rejects.toMatchObject({code:'42501'});
    await expect(scoped.pool.query('DELETE FROM aion_auth.connector_bindings')).rejects.toMatchObject({code:'42501'});
    await expect(scoped.pool.query('TRUNCATE aion_auth.connector_bindings')).rejects.toMatchObject({code:'42501'});
    const { rows } = await admin.pool.query<{ allowed: boolean }>(
      "SELECT has_table_privilege($1, 'aion_auth.connector_bindings', 'INSERT') AS allowed", [ROLE]);
    expect(rows[0]?.allowed).toBe(false);
    // Even a scoped probe role cannot see cross-tenant rows on raw SELECT.
    const client = await scoped.pool.connect();
    try {
      await client.query("SELECT set_config('aion.tenant_id','tenant-b',false)");
      expect((await client.query('SELECT * FROM aion_auth.connector_bindings')).rowCount).toBe(0);
    } finally {
      // Do not return a differently scoped connection to the scoped pool.
      client.release(true);
    }
  });
  it('rejects malformed capability grants and duplicate operation permissions', async () => {
    await seed('active');
    await admin.pool.query("UPDATE aion_auth.connector_bindings SET capabilities = ARRAY['*']");
    expect(await scoped.connectorBindings.getActive(key)).toBeUndefined();
    await expect(admin.pool.query("UPDATE aion_auth.connector_bindings SET permissions = ARRAY['intent.submit','intent.submit']"))
      .rejects.toMatchObject({code:'23514'});
  });
});
