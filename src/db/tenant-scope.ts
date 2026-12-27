import type pg from 'pg';
import type { Queryable } from './client.js';
import { PersistenceError } from '../errors/index.js';

/** The session setting the tenant RLS policies read (migration 0010). */
export const TENANT_SETTING = 'aion.tenant_id';

/**
 * Supplies the tenant of the unit of work currently executing, or `undefined`
 * when there is none. Typically backed by the host's request context
 * (AsyncLocalStorage); AION Data never decides *which* tenant — it only makes
 * sure every connection it hands out carries the one it is given.
 */
export type TenantContext = () => string | undefined;

const setTenant = (client: pg.PoolClient, value: string, local = false) =>
  client.query('SELECT set_config($1, $2, $3)', [TENANT_SETTING, value, local]);

/** Connections that will clear their tenant when released from this checkout. */
const clearing = new WeakSet<pg.PoolClient>();

/**
 * Makes this checkout's `release()` clear the tenant before the connection
 * becomes available again. A connection that cannot be proven clean (it is
 * broken, or was left inside a transaction, whose rollback would bring the old
 * value back) is closed instead of reused. The caller does not wait for this.
 */
function clearTenantOnRelease(client: pg.PoolClient): void {
  if (clearing.has(client)) return;
  clearing.add(client);
  // node-postgres installs a fresh `release` on every checkout.
  const giveBack = client.release.bind(client);
  let released = false;
  client.release = (err) => {
    if (released) {
      throw new Error('Release called on client which has already been released to the pool.');
    }
    released = true;
    clearing.delete(client);
    if (err) return giveBack(err);

    // Nobody else is listening between the caller's release and ours.
    const ignore = () => undefined;
    client.on('error', ignore);
    const done = (failure?: Error | boolean) => {
      giveBack(failure);
      client.off('error', ignore);
    };
    setTenant(client, '').then(
      () => done(client.getTransactionStatus() !== 'I'),
      () => done(true),
    );
  };
}

/**
 * Sets `aion.tenant_id` on a checked-out connection to exactly the current
 * tenant — or to empty (fail closed: only tenant-less rows) when there is none.
 * It is always issued, never assumed from an earlier checkout, and a non-empty
 * tenant is cleared again when the connection is released.
 */
export async function applyTenant(
  client: pg.PoolClient,
  tenantId: string | undefined,
): Promise<void> {
  if (tenantId) clearTenantOnRelease(client);
  await setTenant(client, tenantId ?? '');
}

/**
 * A pool facade whose every query and checkout is bound to the current tenant,
 * so the tenant Row Level Security policies see the caller's tenant instead of
 * an unset setting (which denies all tenant-owned rows to non-owner roles).
 */
export class TenantScopedPool implements Queryable {
  constructor(
    private readonly pool: pg.Pool,
    private readonly tenant: TenantContext,
  ) {}

  /** Checks out a connection already bound to the current tenant. */
  async connect(): Promise<pg.PoolClient> {
    const client = await this.pool.connect();
    try {
      await applyTenant(client, this.tenant());
    } catch (err) {
      // Never hand out a connection whose tenant binding is unknown.
      client.release(err instanceof Error ? err : true);
      throw new PersistenceError('could not bind tenant to database connection', {
        cause: err instanceof Error ? err.message : String(err),
      });
    }
    return client;
  }

  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<pg.QueryResult<R>> {
    const client = await this.connect();
    try {
      return await client.query<R>(text, params as unknown[] | undefined);
    } finally {
      client.release();
    }
  }
}

/**
 * Extra tenant-scoped reads that no repository covers. Prefer a repository
 * method; use this instead of the raw pool when there is none.
 *
 * Each call checks out a connection and runs one statement in its own READ ONLY
 * transaction, with the tenant set for that transaction only, then rolls back.
 * Without a current tenant it refuses before touching the database.
 *
 * Isolation comes from the tables' Row Level Security policies, so it holds only
 * for a non-owner role and only on tables that have a tenant policy. `runs`,
 * `missions`, `outcomes`, `events` and others have none: filter those by an
 * ownership you have checked. The SQL text must be written in code; pass caller
 * input as parameters.
 */
export class TenantReader implements Queryable {
  constructor(
    private readonly pool: pg.Pool,
    private readonly tenant: TenantContext,
  ) {}

  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const tenantId = this.tenant();
    if (!tenantId?.trim()) {
      throw new PersistenceError('a tenant-scoped read needs a current tenant');
    }
    // The extended protocol refuses several statements in one text, so a query
    // cannot end the transaction and carry on outside it.
    const statement: pg.QueryConfig & { queryMode: 'extended' } = {
      text,
      values: [...params],
      queryMode: 'extended',
    };

    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } catch (err) {
      throw new PersistenceError('could not acquire a database connection', {
        cause: err instanceof Error ? err.message : String(err),
      });
    }
    // A lost connection already fails the pending query; without a listener it
    // would also be an uncaught 'error' event.
    const ignore = () => undefined;
    client.on('error', ignore);
    let unclean = true;
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      await setTenant(client, tenantId, true);
      return await client.query<R>(statement);
    } finally {
      try {
        await client.query('ROLLBACK');
        unclean = false;
      } catch {
        // The original outcome matters more; the connection is closed below.
      }
      client.release(unclean);
      client.off('error', ignore);
    }
  }
}
