import type { Queryable } from '../db/client.js';
import { MappingError, PersistenceError } from '../errors/index.js';
import type { ConnectorBindingKey } from './postgres-connector-binding-repository.js';
import { INTEROPERABILITY_SOURCES } from './postgres-interoperability-link-repository.js';

export interface ConnectorIntentKey extends ConnectorBindingKey {
  externalRef: string;
  /** Current binding revision from Runtime admission, not caller input. */
  bindingVersion: number;
}
export interface ConnectorIntentInput extends ConnectorIntentKey {
  capability: string;
  requestId: string;
}
export interface ConnectorIntentReceipt extends ConnectorIntentKey {
  capability: string;
  requestId: string;
  state: 'received';
  createdAt: string;
}
export type ConnectorIntentAcceptance =
  | { receipt: ConnectorIntentReceipt; inserted: boolean }
  | undefined;
interface Row {
  tenant_id: string; source: ConnectorBindingKey['source']; source_instance: string;
  external_ref: string; principal_id: string; actor_id: string;
  principal_kind: ConnectorBindingKey['principalKind']; binding_version: number;
  capability: string; request_id: string; state: 'received'; created_at: Date | string;
}
const scopedId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const identityId = /^[A-Za-z0-9._:/-]{1,128}$/;
const cap = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const requestId = /^req_[A-Za-z0-9._:-]{1,124}$/;
function valid(v: unknown, pattern: RegExp): v is string {
  return typeof v === 'string' && v.trim() === v && pattern.test(v);
}
function params(key: ConnectorIntentKey): unknown[] {
  if (!valid(key.tenantId, scopedId) || !INTEROPERABILITY_SOURCES.includes(key.source) ||
      !valid(key.sourceInstance, scopedId) || !valid(key.externalRef, scopedId) ||
      !valid(key.principalId, identityId) || !valid(key.actorId, identityId) ||
      !['service','agent-worker'].includes(key.principalKind) ||
      !Number.isSafeInteger(key.bindingVersion) || key.bindingVersion < 1 || key.bindingVersion > 2147483647) {
    throw new MappingError('invalid connector intake scope');
  }
  return [key.tenantId,key.source,key.sourceInstance,key.externalRef,key.principalId,key.actorId,key.principalKind,key.bindingVersion];
}
function map(r: Row): ConnectorIntentReceipt {
  return {tenantId:r.tenant_id,source:r.source,sourceInstance:r.source_instance,externalRef:r.external_ref,
    principalId:r.principal_id,actorId:r.actor_id,principalKind:r.principal_kind,bindingVersion:r.binding_version,
    capability:r.capability,requestId:r.request_id,state:r.state,createdAt:new Date(r.created_at).toISOString()};
}
// The exact principal/actor/tenant and CURRENT binding version must be active.
// The receipt itself retains the version at first acceptance.
const activeBinding = `b.tenant_id = $1 AND b.tenant_id = public.aion_request_tenant_id()
  AND b.source = $2 AND b.source_instance = $3 AND b.principal_id = $5
  AND b.actor_id = $6 AND b.principal_kind = $7 AND b.version = $8
  AND b.status = 'active' AND b.expires_at > clock_timestamp()`;
const sameOwner = `r.tenant_id = $1 AND r.source = $2 AND r.source_instance = $3
  AND r.external_ref = $4 AND r.principal_id = $5 AND r.actor_id = $6 AND r.principal_kind = $7`;

/** Intake receipts only. No mutable state, job claims, dispatch, or retries.
 * Runtime authenticates and uses Core permission preflight before calling.
 * PostgreSQL arbitrates the external-ref uniqueness and checks fresh binding.
 */
export class PostgresConnectorIntentRepository {
  constructor(private readonly db: Queryable) {}

  async acceptOnce(input: ConnectorIntentInput): Promise<ConnectorIntentAcceptance> {
    const values = params(input);
    if (!valid(input.capability, cap) || input.capability.length > 128 || !valid(input.requestId, requestId)) {
      throw new MappingError('invalid connector intent');
    }
    try {
      const {rows} = await this.db.query<Row>(
        `INSERT INTO connector_intent_receipts
           (tenant_id,source,source_instance,external_ref,principal_id,actor_id,principal_kind,binding_version,capability,request_id)
         SELECT b.tenant_id,b.source,b.source_instance,$4,b.principal_id,b.actor_id,b.principal_kind,b.version,$9,$10
         FROM aion_auth.connector_bindings b
         WHERE ${activeBinding} AND 'intent.submit' = ANY(b.permissions) AND $9 = ANY(b.capabilities)
         ON CONFLICT (tenant_id,source,source_instance,external_ref) DO NOTHING
         RETURNING *`, [...values,input.capability,input.requestId],
      );
      if (rows[0]) return {receipt:map(rows[0]),inserted:true};
      // Second statement resolves a concurrent winner on READ COMMITTED.
      // Only current authorized submitter of the exact capability may replay;
      // stale/revoked binding, another principal, or changed capability get no receipt.
      const replay = await this.db.query<Row>(
        `SELECT r.* FROM connector_intent_receipts r
         JOIN aion_auth.connector_bindings b ON b.tenant_id=r.tenant_id AND b.source=r.source
           AND b.source_instance=r.source_instance AND b.principal_id=r.principal_id
         WHERE ${sameOwner} AND ${activeBinding} AND r.capability=$9
           AND 'intent.submit' = ANY(b.permissions) AND $9=ANY(b.capabilities)`,
         [...values,input.capability],
      );
      return replay.rows[0] ? {receipt:map(replay.rows[0]),inserted:false} : undefined;
    } catch {
      // Unknown commit outcome is possible: repeat the same external ref only.
      throw new PersistenceError('connector intake persistence unavailable');
    }
  }

  async getReceipt(key: ConnectorIntentKey): Promise<ConnectorIntentReceipt | undefined> {
    const values = params(key);
    try {
      const {rows} = await this.db.query<Row>(
        `SELECT r.* FROM connector_intent_receipts r
         JOIN aion_auth.connector_bindings b ON b.tenant_id=r.tenant_id AND b.source=r.source
           AND b.source_instance=r.source_instance AND b.principal_id=r.principal_id
         WHERE ${sameOwner} AND ${activeBinding} AND 'reference.read' = ANY(b.permissions)`, values,
      );
      return rows[0] ? map(rows[0]) : undefined;
    } catch {
      throw new PersistenceError('connector receipt lookup unavailable');
    }
  }
}
