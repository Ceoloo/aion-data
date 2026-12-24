import type { Queryable } from '../db/client.js';
import { PersistenceError } from '../errors/index.js';
import { INTEROPERABILITY_SOURCES, type InteroperabilitySource } from './postgres-interoperability-link-repository.js';

export const CONNECTOR_OPERATIONS = ['reference.read', 'intent.submit'] as const;
export type ConnectorOperation = typeof CONNECTOR_OPERATIONS[number];

export interface ConnectorBindingKey {
  tenantId: string;
  source: InteroperabilitySource;
  sourceInstance: string;
  principalId: string;
  actorId: string;
  principalKind: 'service' | 'agent-worker';
}

export interface ActiveConnectorBinding extends ConnectorBindingKey {
  status: 'active';
  version: number;
  expiresAt: string;
  permissions: ConnectorOperation[];
  capabilities: string[];
}
interface BindingRow {
  tenant_id: string;
  source: InteroperabilitySource;
  source_instance: string;
  principal_id: string;
  actor_id: string;
  principal_kind: string;
  status: string;
  version: number;
  expires_at: Date | string;
  permissions: unknown;
  capabilities: unknown;
}

function valid(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && value.trim() === value && pattern.test(value);
}
const scopedId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const identityId = /^[A-Za-z0-9._:/-]{1,128}$/;
const cap = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;

function operations(value: unknown): value is ConnectorOperation[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 2 &&
    value.every(v => CONNECTOR_OPERATIONS.includes(v)) &&
    new Set(value).size === value.length;
}
function capabilities(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 64 &&
    value.every(v => valid(v, cap) && v.length <= 128) &&
    new Set(value).size === value.length;
}

/** Read-only, fresh lookup from the canonical Data store. No self-registration,
 * cache, default grant or write method. Runtime still authenticates and
 * authorizes each request using its existing Core policy.
 */
export class PostgresConnectorBindingRepository {
  constructor(private readonly db: Queryable) {}

  async getActive(key: ConnectorBindingKey): Promise<ActiveConnectorBinding | undefined> {
    if (!valid(key.tenantId, scopedId) || !INTEROPERABILITY_SOURCES.includes(key.source) ||
        !valid(key.sourceInstance, scopedId) || !valid(key.principalId, identityId) ||
        !valid(key.actorId, identityId) || !['service', 'agent-worker'].includes(key.principalKind)) return undefined;
    try {
      const { rows } = await this.db.query<BindingRow>(
        `SELECT tenant_id, source, source_instance, principal_id, actor_id,
                principal_kind, status, version, expires_at, permissions, capabilities
           FROM aion_auth.connector_bindings
          WHERE tenant_id = $1 AND tenant_id = public.aion_request_tenant_id()
            AND source = $2 AND source_instance = $3 AND principal_id = $4
            AND actor_id = $5 AND principal_kind = $6
            AND status = 'active' AND expires_at > clock_timestamp()`,
        [key.tenantId, key.source, key.sourceInstance, key.principalId, key.actorId, key.principalKind],
      );
      const row = rows[0];
      if (!row || row.status !== 'active' || row.tenant_id !== key.tenantId ||
          row.source !== key.source || row.source_instance !== key.sourceInstance ||
          row.principal_id !== key.principalId || row.actor_id !== key.actorId ||
          row.principal_kind !== key.principalKind || !Number.isSafeInteger(row.version) ||
          row.version < 1 || !operations(row.permissions) || !capabilities(row.capabilities) ||
          row.permissions.includes('intent.submit') !== (row.capabilities.length > 0)) return undefined;
      const expiry = new Date(row.expires_at);
      if (!Number.isFinite(expiry.getTime())) return undefined;
      return {
        ...key, status: 'active', version: row.version, expiresAt: expiry.toISOString(),
        permissions: [...row.permissions], capabilities: [...row.capabilities],
      };
    } catch {
      // Do not propagate SQL details, identifiers or credentials.
      throw new PersistenceError('connector binding lookup unavailable');
    }
  }
}
