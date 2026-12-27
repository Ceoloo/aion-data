import { AsyncLocalStorage } from 'node:async_hooks';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAutonomyEvidence,
  createAutonomyGrant,
  formatServiceKey,
  newAgentId,
} from '@aion/core';
import {
  applyTenant,
  createDataLayer,
  TenantScopedPool,
  type DataLayer,
} from '../../src/index.js';
import {
  createTestDataLayer,
  ensureMigrated,
  testConnectionString,
  truncateAll,
} from '../setup/test-db.js';

/**
 * Issue #30: a tenant set on a pooled connection must not be inherited by the
 * next user of that connection. One connection is the worst case, since every
 * unit of work reuses it. All reads run as a non-owner role, so RLS applies.
 */
const ROLE = 'aion_pool_probe';
const COUNT = 'SELECT count(*)::int AS n FROM autonomy_grants';
const TENANTS = 'SELECT DISTINCT tenant_id FROM autonomy_grants ORDER BY 1';
const SETTING = "SELECT current_setting('aion.tenant_id', true) AS tenant";

function grantFor(tenantId: string) {
  return createAutonomyGrant({
    agentId: newAgentId(),
    tenantId,
    environment: 'staging',
    currentLevel: 'L2',
    eligibleLevel: 'L2',
    evidence: buildAutonomyEvidence({
      sampleCount: 5,
      successCount: 5,
      policyViolationCount: 0,
      humanInterventionCount: 0,
      sumEvalScore: 5,
      costs: Array(5).fill(1),
    }),
    grantReason: 'qualified',
    l4Allowed: false,
    serviceKey: formatServiceKey('revenue.followup.execute', 1),
    createdAt: '2026-09-26T00:00:00.000Z',
    lastReviewedAt: '2026-09-26T00:00:00.000Z',
  });
}

describe('tenant isolation across pooled connections', () => {
  let admin: DataLayer;
  let app: DataLayer;
  let current: string | undefined;

  const connectAs = (maxConnections: number, tenantContext?: () => string | undefined) => {
    const url = new URL(testConnectionString());
    url.username = ROLE;
    url.password = ROLE;
    return createDataLayer({
      connectionString: url.toString(),
      maxConnections,
      ...(tenantContext ? { tenantContext } : {}),
    });
  };
  const rawCount = async () => (await app.pool.query<{ n: number }>(COUNT)).rows[0]?.n;
  const rawSetting = async () =>
    (await app.pool.query<{ tenant: string | null }>(SETTING)).rows[0]?.tenant || undefined;
  const backend = async () =>
    (await app.pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;

  beforeAll(async () => {
    admin = createTestDataLayer();
    await ensureMigrated(admin);
    await admin.pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${ROLE}') THEN
          CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE}' NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$;`);
    await admin.pool.query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
    await admin.pool.query(`GRANT SELECT, INSERT, UPDATE ON autonomy_grants TO ${ROLE}`);
  });

  afterAll(async () => {
    await admin.close();
  });

  beforeEach(async () => {
    await truncateAll(admin);
    app = connectAs(1, () => current);
    for (const tenant of ['tenant-a', 'tenant-b']) {
      current = tenant;
      await app.autonomyGrants.save(grantFor(tenant));
    }
  });

  afterEach(async () => {
    await app.close();
  });

  describe('the raw pool', () => {
    it('does not inherit the tenant of an earlier repository call', async () => {
      const pid = await backend();
      current = 'tenant-a';
      expect(await app.autonomyGrants.listForTenant('tenant-a')).toHaveLength(1);

      current = 'tenant-b';
      expect(await rawCount()).toBe(0);
      expect(await rawSetting()).toBeUndefined();
      expect(await backend()).toBe(pid); // the same connection, really reused
    });

    it('does not inherit it after a repository query fails', async () => {
      current = 'tenant-a';
      // Another tenant's row: refused by RLS, inside the scoped query.
      await expect(app.autonomyGrants.save(grantFor('tenant-b'))).rejects.toThrow();
      current = 'tenant-b';
      expect(await rawCount()).toBe(0);
      expect(await rawSetting()).toBeUndefined();
    });

    it('does not inherit it after a transaction commits or rolls back', async () => {
      current = 'tenant-a';
      await app.transaction((tx) => tx.autonomyGrants.save(grantFor('tenant-a')));
      expect(await rawCount()).toBe(0);
      await expect(
        app.transaction(async (tx) => {
          await tx.autonomyGrants.save(grantFor('tenant-a'));
          throw new Error('stop');
        }),
      ).rejects.toThrow('stop');
      expect(await rawCount()).toBe(0);
      expect(await rawSetting()).toBeUndefined();
      expect(await app.autonomyGrants.listForTenant('tenant-a')).toHaveLength(2);
    });

    it('is the same pool under both names', () => {
      expect(app.adminPool).toBe(app.pool);
    });
  });

  describe('a scoped connection that is released', () => {
    const scoped = () => new TenantScopedPool(app.adminPool, () => current);

    it('is closed, not reused, when it is still inside a transaction', async () => {
      const pid = await backend();
      current = 'tenant-a';
      const client = await scoped().connect();
      // Rolling this back later would bring tenant-a back.
      await client.query('BEGIN');
      client.release();
      expect(await rawCount()).toBe(0);
      expect(await backend()).not.toBe(pid);
    });

    it('is closed when its transaction had already failed', async () => {
      const pid = await backend();
      current = 'tenant-a';
      const client = await scoped().connect();
      await client.query('BEGIN');
      await expect(client.query('SELECT 1/0')).rejects.toThrow();
      client.release();
      expect(await rawCount()).toBe(0);
      expect(await backend()).not.toBe(pid);
    });

    it('is cleared when applyTenant was used directly, and refuses a second release', async () => {
      const client = await app.adminPool.connect();
      await applyTenant(client, 'tenant-a');
      await applyTenant(client, 'tenant-b');
      expect((await client.query<{ tenant_id: string }>(TENANTS)).rows).toEqual([
        { tenant_id: 'tenant-b' },
      ]);
      client.release();
      expect(() => client.release()).toThrow(/already been released/);
      expect(await rawSetting()).toBeUndefined();
    });

    it('never trusts what an earlier user left on the connection', async () => {
      current = undefined;
      await app.autonomyGrants.listForTenant('tenant-a');
      await app.adminPool.query("SELECT set_config('aion.tenant_id', 'tenant-b', false)");
      expect(await app.autonomyGrants.listForTenant('tenant-b')).toHaveLength(0);
    });

    it('lets the layer close while a connection is still being cleared', async () => {
      const other = connectAs(1, () => 'tenant-a');
      await other.autonomyGrants.listForTenant('tenant-a');
      await other.close();
    });
  });

  describe('tenantReader', () => {
    const tenants = async (dl = app) =>
      (await dl.tenantReader.query<{ tenant_id: string }>(TENANTS)).rows.map((r) => r.tenant_id);

    it('A then B on one connection: B sees only its own rows', async () => {
      const pid = await backend();
      current = 'tenant-a';
      expect(await app.autonomyGrants.listForTenant('tenant-a')).toHaveLength(1);
      expect(await tenants()).toEqual(['tenant-a']);
      current = 'tenant-b';
      expect(await tenants()).toEqual(['tenant-b']);
      expect(
        (await app.tenantReader.query(`${COUNT} WHERE tenant_id = $1`, ['tenant-a'])).rows,
      ).toEqual([{ n: 0 }]);
      expect(await rawSetting()).toBeUndefined();
      expect(await backend()).toBe(pid);
    });

    it('refuses to run without a tenant', async () => {
      for (const none of [undefined, '', '  ']) {
        current = none;
        await expect(app.tenantReader.query(COUNT)).rejects.toThrow(/needs a current tenant/);
      }
      const noContext = connectAs(1);
      await expect(noContext.tenantReader.query(COUNT)).rejects.toThrow(/needs a current tenant/);
      await noContext.close();
    });

    it('keeps the tenant it started with while waiting for a connection', async () => {
      const held = await app.adminPool.connect();
      current = 'tenant-a';
      const waiting = tenants();
      current = 'tenant-b';
      held.release();
      expect(await waiting).toEqual(['tenant-a']);
    });

    it('leaves nothing behind when a query fails', async () => {
      const pid = await backend();
      current = 'tenant-a';
      await expect(app.tenantReader.query('SELECT 1/0')).rejects.toThrow(/division by zero/);
      expect(await rawSetting()).toBeUndefined();
      current = 'tenant-b';
      expect(await tenants()).toEqual(['tenant-b']);
      expect(await backend()).toBe(pid);
    });

    it('survives losing its connection mid-query', async () => {
      const pid = await backend();
      current = 'tenant-a';
      const lost = app.tenantReader.query('SELECT pg_sleep(20)');
      const outcome = expect(lost).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 100));
      await admin.adminPool.query('SELECT pg_terminate_backend($1)', [pid]);
      await outcome;
      current = 'tenant-b';
      expect(await tenants()).toEqual(['tenant-b']);
    });

    it('cannot write, run a second statement, or leave a session setting', async () => {
      current = 'tenant-a';
      await expect(
        app.tenantReader.query("UPDATE autonomy_grants SET environment = 'x'"),
      ).rejects.toThrow(/read-only transaction/);
      await expect(
        app.tenantReader.query("COMMIT; SELECT set_config('aion.tenant_id', 'tenant-b', false)"),
      ).rejects.toThrow(/multiple commands/);
      await app.tenantReader.query("SELECT set_config('aion.tenant_id', 'tenant-b', false)");
      expect(await rawSetting()).toBeUndefined();
      expect(await rawCount()).toBe(0);
    });
  });

  it('keeps concurrent tenants apart when they share connections', async () => {
    const context = new AsyncLocalStorage<string>();
    const shared = connectAs(3, () => context.getStore());
    const seen = await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const tenant = i % 2 ? 'tenant-a' : 'tenant-b';
        return context.run(tenant, async () => {
          if (i % 5 === 0) await shared.tenantReader.query('SELECT 1/0').catch(() => undefined);
          const own = await shared.autonomyGrants.listForTenant(tenant);
          const read = await shared.tenantReader.query<{ tenant_id: string }>(TENANTS);
          const raw = await shared.adminPool.query<{ n: number }>(COUNT);
          return {
            ok: own.length === 1 && read.rows.length === 1 && read.rows[0]?.tenant_id === tenant,
            raw: raw.rows[0]?.n,
          };
        });
      }),
    );
    await shared.close();
    expect(seen).toEqual(Array(60).fill({ ok: true, raw: 0 }));
  });
});
