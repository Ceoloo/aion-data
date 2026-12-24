import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createExecutionObject } from '@aion/core';
import { createDataLayer, type DataLayer, type InteroperabilityKey } from '../../src/index.js';
import { createTestDataLayer, ensureMigrated, testConnectionString, truncateAll } from '../setup/test-db.js';
import { makeAgent, makeRun } from '../setup/fixtures.js';

const ROLE = 'aion_interop_probe';
const key: InteroperabilityKey = {
  tenantId: 'tenant-a', source: 'paperclip', sourceInstance: 'local-ops',
  externalRef: 'issue:42',
};
describe('UIF-001: immutable tenant-scoped interoperability links (Postgres)', () => {
  let admin: DataLayer;
  let scoped: DataLayer;
  let tenant: string | undefined;
  function connect(): DataLayer {
    const url = new URL(testConnectionString());
    url.username = ROLE;
    url.password = ROLE;
    return createDataLayer({ connectionString: url.toString(), tenantContext: () => tenant });
  }
  async function execution(tenantId: string) {
    const agent = makeAgent({ tenantId });
    await admin.actors.save(agent);
    const run = makeRun({ actorId: agent.actorId });
    await admin.runs.save(run);
    const exe = createExecutionObject({ run, agent });
    await admin.executions.save(exe);
    return { runId: run.runId, executionId: exe.executionId };
  }

  beforeAll(async () => {
    admin = createTestDataLayer();
    await ensureMigrated(admin);
    await admin.pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${ROLE}') THEN
          CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE}' NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$`);
    await admin.pool.query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
    await admin.pool.query(`GRANT SELECT ON executions TO ${ROLE}`);
    // Deliberately grant UPDATE/DELETE to show the RLS policies deny them.
    await admin.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON interoperability_links TO ${ROLE}`);
    scoped = connect();
  });
  afterAll(async () => {
    await scoped.close();
    await admin.close();
  });
  beforeEach(async () => {
    tenant = 'tenant-a';
    await truncateAll(admin);
  });

  it('concurrent exact replay inserts once and survives a fresh pool', async () => {
    const target = await execution('tenant-a');
    const results = await Promise.all(Array.from({ length: 8 }, () => scoped.interoperabilityLinks.bindOnce(key, target)));
    expect(results.filter(r => r.inserted)).toHaveLength(1);
    expect(results.every(r => r.link.executionId === target.executionId)).toBe(true);
    const restarted = connect();
    try {
      expect(await restarted.interoperabilityLinks.get(key)).toEqual(results[0]!.link);
      const replay = await restarted.interoperabilityLinks.bindOnce(key, target);
      expect(replay.inserted).toBe(false);
    } finally { await restarted.close(); }
  });

  it('rejects rebinding and mismatched run/execution pairs', async () => {
    const first = await execution('tenant-a');
    const second = await execution('tenant-a');
    await scoped.interoperabilityLinks.bindOnce(key, first);
    await expect(scoped.interoperabilityLinks.bindOnce(key, second)).rejects.toMatchObject({ code: 'CONCURRENCY' });
    await expect(scoped.interoperabilityLinks.bindOnce(
      { ...key, externalRef: 'issue:43' }, { runId: first.runId, executionId: second.executionId },
    )).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await scoped.interoperabilityLinks.get(key))?.executionId).toBe(first.executionId);
  });

  it('isolates tenants, missing context, and cross-tenant targets', async () => {
    const a = await execution('tenant-a');
    const b = await execution('tenant-b');
    await scoped.interoperabilityLinks.bindOnce(key, a);
    await expect(scoped.interoperabilityLinks.bindOnce({ ...key, externalRef: 'issue:43' }, b))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    tenant = 'tenant-b';
    expect(await scoped.interoperabilityLinks.get(key)).toBeUndefined();
    expect(await scoped.interoperabilityLinks.listForExecution('tenant-a', a.executionId)).toEqual([]);
    await expect(scoped.interoperabilityLinks.bindOnce(key, a)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const bKey = { ...key, tenantId: 'tenant-b' };
    await scoped.interoperabilityLinks.bindOnce(bKey, b);
    expect((await scoped.interoperabilityLinks.get(bKey))?.executionId).toBe(b.executionId);
    tenant = undefined;
    expect(await scoped.interoperabilityLinks.get(bKey)).toBeUndefined();
    await expect(scoped.interoperabilityLinks.bindOnce(bKey, b)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // No implicit global lookup, even when using an unscoped admin pool.
    expect(await admin.interoperabilityLinks.get(key)).toBeUndefined();
  });

  it('resolves multiple scoped adapter references to one canonical execution', async () => {
    const target = await execution('tenant-a');
    await scoped.interoperabilityLinks.bindOnce(key, target);
    await scoped.interoperabilityLinks.bindOnce({ ...key, source: 'herdr', externalRef: 'session:42' }, target);
    await scoped.interoperabilityLinks.bindOnce({ ...key, source: 'forge', externalRef: 'job:42' }, target);
    await scoped.interoperabilityLinks.bindOnce({ ...key, source: 'action-engine', externalRef: 'action:42' }, target);
    await scoped.interoperabilityLinks.bindOnce({ ...key, source: 'agent-os', externalRef: 'attempt:42' }, target);
    await scoped.interoperabilityLinks.bindOnce({ ...key, sourceInstance: 'other-ops' }, target);
    const links = await scoped.interoperabilityLinks.listForExecution(key.tenantId, target.executionId);
    expect(links).toHaveLength(6);
    expect(links.every(link => link.runId === target.runId)).toBe(true);
    expect(await scoped.interoperabilityLinks.listForExecution(key.tenantId, target.executionId, 2)).toHaveLength(2);
    await expect(scoped.interoperabilityLinks.bindOnce({ ...key, externalRef: 'secret with spaces' }, target))
      .rejects.toMatchObject({ code: 'MAPPING' });
  });

  it('enforces immutable links and canonical target integrity in the database', async () => {
    const target = await execution('tenant-a');
    const other = await execution('tenant-b');
    await scoped.interoperabilityLinks.bindOnce(key, target);
    const direct = connect();
    const client = await direct.pool.connect();
    try {
      await client.query("SELECT set_config('aion.tenant_id', 'tenant-a', false)");
      const updated = await client.query("UPDATE interoperability_links SET external_ref = 'issue:99'");
      expect(updated.rowCount).toBe(0);
      const deleted = await client.query('DELETE FROM interoperability_links');
      expect(deleted.rowCount).toBe(0);
      await expect(client.query(`
        INSERT INTO interoperability_links
          (tenant_id, source, source_instance, external_ref, run_id, execution_id)
        VALUES ('tenant-a', 'forge', 'local-ops', 'job:99', $1, $2)
      `, [other.runId, other.executionId])).rejects.toMatchObject({ code: '23503' });
    } finally {
      await client.query("SELECT set_config('aion.tenant_id', '', false)");
      client.release();
      await direct.close();
    }
    expect((await scoped.interoperabilityLinks.get(key))?.executionId).toBe(target.executionId);
  });
});
