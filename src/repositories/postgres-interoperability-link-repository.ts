import type { Queryable } from '../db/client.js';
import { ConcurrencyError, MappingError, NotFoundError, PersistenceError, isDataError } from '../errors/index.js';

/** Installed adapter families. Runtime must authorize the actual source instance. */
export const INTEROPERABILITY_SOURCES = ['paperclip', 'forge', 'herdr', 'action-engine', 'agent-os'] as const;
export type InteroperabilitySource = typeof INTEROPERABILITY_SOURCES[number];

export interface InteroperabilityKey {
  /** Trusted request tenant, never taken directly from a satellite payload. */
  tenantId: string;
  source: InteroperabilitySource;
  /** Server-configured installation/workspace identifier, not an endpoint URL. */
  sourceInstance: string;
  /** Opaque stable reference including kind, e.g. issue:123 or session:123. */
  externalRef: string;
}
export interface InteroperabilityTarget {
  runId: string;
  executionId: string;
}
export interface InteroperabilityLink extends InteroperabilityKey, InteroperabilityTarget {
  createdAt: string;
}

interface LinkRow {
  tenant_id: string;
  source: InteroperabilitySource;
  source_instance: string;
  external_ref: string;
  run_id: string;
  execution_id: string;
  created_at: Date | string;
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && identifier.test(value);
}
function keyParams(key: InteroperabilityKey): string[] {
  if (!validId(key.tenantId) || !INTEROPERABILITY_SOURCES.includes(key.source) ||
      !validId(key.sourceInstance) || !validId(key.externalRef)) {
    throw new MappingError('invalid interoperability reference');
  }
  return [key.tenantId, key.source, key.sourceInstance, key.externalRef];
}
function map(row: LinkRow): InteroperabilityLink {
  return {
    tenantId: row.tenant_id, source: row.source, sourceInstance: row.source_instance,
    externalRef: row.external_ref, runId: row.run_id, executionId: row.execution_id,
    createdAt: new Date(row.created_at).toISOString(),
  };
}
function safeError(error: unknown): never {
  if (isDataError(error)) throw error;
  // SQL errors may contain private identifiers. Do not expose them to adapters.
  throw new PersistenceError('interoperability link persistence failed');
}

/**
 * Data-owned durable correlation only. Not an authorization or execution API.
 * Call exclusively from Runtime after source/tenant/actor authorization using
 * a TenantScopedPool (or its transaction). Explicit SQL tenant checks are
 * required even for an owner/bypass-RLS database connection.
 */
export class PostgresInteroperabilityLinkRepository {
  constructor(private readonly db: Queryable) {}

  async get(key: InteroperabilityKey): Promise<InteroperabilityLink | undefined> {
    const params = keyParams(key);
    try {
      const { rows } = await this.db.query<LinkRow>(
        `SELECT * FROM interoperability_links
         WHERE tenant_id = $1 AND tenant_id = aion_request_tenant_id()
           AND source = $2 AND source_instance = $3 AND external_ref = $4`, params,
      );
      return rows[0] ? map(rows[0]) : undefined;
    } catch (error) { safeError(error); }
  }

  /** Bind once, exact replay is harmless, conflicting target is never overwritten. */
  async bindOnce(key: InteroperabilityKey, target: InteroperabilityTarget):
    Promise<{ link: InteroperabilityLink; inserted: boolean }> {
    const params = keyParams(key);
    if (!validId(target.runId) || !validId(target.executionId)) {
      throw new MappingError('invalid interoperability target');
    }
    try {
      const { rows } = await this.db.query<LinkRow>(
        `INSERT INTO interoperability_links
           (tenant_id, source, source_instance, external_ref, run_id, execution_id)
         SELECT e.tenant_id, $2, $3, $4, e.run_id, e.execution_id
         FROM executions e
         WHERE e.tenant_id = $1 AND e.tenant_id = aion_request_tenant_id()
           AND e.run_id = $5 AND e.execution_id = $6
         ON CONFLICT (tenant_id, source, source_instance, external_ref) DO NOTHING
         RETURNING *`, [...params, target.runId, target.executionId],
      );
      if (rows[0]) return { link: map(rows[0]), inserted: true };
      // A concurrent insert may have won; use a second statement (READ COMMITTED).
      // Under a stricter transaction snapshot, fail closed and let the caller reconcile.
      const existing = await this.get(key);
      if (!existing) throw new NotFoundError('interoperability target unavailable');
      if (existing.runId !== target.runId || existing.executionId !== target.executionId) {
        throw new ConcurrencyError('interoperability reference already bound to a different target');
      }
      return { link: existing, inserted: false };
    } catch (error) { safeError(error); }
  }

  /** Reverse lookup; never copies canonical execution status or outcome data. */
  async listForExecution(tenantId: string, executionId: string, limit = 100): Promise<InteroperabilityLink[]> {
    if (!validId(tenantId) || !validId(executionId) || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new MappingError('invalid interoperability lookup');
    }
    try {
      const { rows } = await this.db.query<LinkRow>(
        `SELECT * FROM interoperability_links
         WHERE tenant_id = $1 AND tenant_id = aion_request_tenant_id()
           AND execution_id = $2
         ORDER BY source, source_instance, external_ref LIMIT $3`,
        [tenantId, executionId, limit],
      );
      return rows.map(map);
    } catch (error) { safeError(error); }
  }
}
