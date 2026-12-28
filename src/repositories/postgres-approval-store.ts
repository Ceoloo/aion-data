import type {
  ApprovalId,
  ApprovalRequest,
  ApprovalStatus,
  ApprovalStore,
  RunId,
} from '@aion/core';
import type { Queryable } from '../db/client.js';
import type { ApprovalRow } from '../types/database.js';
import { toPersistenceError, type DataError } from '../errors/index.js';
import { approvalToColumns, rowToApprovalRequest } from '../mappers/approval-mapper.js';

/**
 * Durable {@link ApprovalStore} backed by PostgreSQL.
 *
 * Human gates survive restarts here (aion-docs/governance/human-gates.md). The
 * immutable command snapshot travels in `command_snapshot`, so a decision made
 * after a process restart resumes the exact original run. `save` upserts on
 * `approval_id`; the DB's coherence CHECK guarantees a decided approval always
 * carries a decider and a decision time, so a contradictory state cannot be
 * persisted. A decision and its use are final: `compareAndSave` moves the row in
 * one conditional UPDATE, and `save` keeps a recorded decision or consumption
 * when it is handed an older copy. Approval authority (no self-approval, single decision) remains a
 * Core policy rule — it is NOT reimplemented in SQL.
 */
export class PostgresApprovalStore implements ApprovalStore {
  constructor(private readonly db: Queryable) {}

  async get(id: ApprovalId): Promise<ApprovalRequest | undefined> {
    try {
      const { rows } = await this.db.query<ApprovalRow>(
        'SELECT * FROM approvals WHERE approval_id = $1',
        [id],
      );
      const row = rows[0];
      return row ? rowToApprovalRequest(row) : undefined;
    } catch (err) {
      throw wrap('get approval', err, { approvalId: id });
    }
  }

  async save(request: ApprovalRequest): Promise<void> {
    const c = approvalToColumns(request);
    try {
      await this.db.query(
        `INSERT INTO approvals (
           approval_id, run_id, request_id, mission_id, execution_id, tenant_id,
           command_snapshot, risk_level, reason, status, requested_at,
           decided_at, decided_by, note, expires_at, consumed_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16
         )
         ON CONFLICT (approval_id) DO UPDATE SET
           status = CASE WHEN approvals.status = 'pending' THEN EXCLUDED.status ELSE approvals.status END,
           decided_at = CASE WHEN approvals.status = 'pending' THEN EXCLUDED.decided_at ELSE approvals.decided_at END,
           decided_by = CASE WHEN approvals.status = 'pending' THEN EXCLUDED.decided_by ELSE approvals.decided_by END,
           note = CASE WHEN approvals.status = 'pending' THEN EXCLUDED.note ELSE approvals.note END,
           expires_at = EXCLUDED.expires_at,
           consumed_at = COALESCE(approvals.consumed_at, EXCLUDED.consumed_at),
           execution_id = EXCLUDED.execution_id,
           tenant_id = EXCLUDED.tenant_id,
           updated_at = now()`,
        [
          c.approval_id, c.run_id, c.request_id, c.mission_id, c.execution_id,
          c.tenant_id, c.command_snapshot, c.risk_level, c.reason, c.status,
          c.requested_at, c.decided_at, c.decided_by, c.note, c.expires_at,
          c.consumed_at,
        ],
      );
    } catch (err) {
      throw wrap('save approval', err, { approvalId: request.approvalId });
    }
  }

  /** One conditional UPDATE: PostgreSQL's row lock picks the single winner. */
  async compareAndSave(
    request: ApprovalRequest,
    expectedStatus: ApprovalStatus,
  ): Promise<boolean> {
    const c = approvalToColumns(request);
    try {
      const { rowCount } = await this.db.query(
        `UPDATE approvals SET
           status = $3, decided_at = $4, decided_by = $5, note = $6,
           consumed_at = $7, updated_at = now()
         WHERE approval_id = $1 AND status = $2 AND consumed_at IS NULL`,
        [
          c.approval_id, expectedStatus, c.status, c.decided_at, c.decided_by,
          c.note, c.consumed_at,
        ],
      );
      return rowCount === 1;
    } catch (err) {
      throw wrap('decide approval', err, { approvalId: request.approvalId });
    }
  }

  async list(status?: ApprovalStatus): Promise<ApprovalRequest[]> {
    try {
      const { rows } = status
        ? await this.db.query<ApprovalRow>(
            'SELECT * FROM approvals WHERE status = $1 ORDER BY requested_at, approval_id',
            [status],
          )
        : await this.db.query<ApprovalRow>(
            'SELECT * FROM approvals ORDER BY requested_at, approval_id',
          );
      return rows.map(rowToApprovalRequest);
    } catch (err) {
      throw wrap('list approvals', err, { status });
    }
  }

  /**
   * Convenience: all approvals for a run (an example of a durable-correctness
   * capability Core's port cannot express — "fetch pending approvals by run" —
   * reported in docs/phase-2.md). Not part of the Core ApprovalStore port.
   */
  async listByRun(runId: RunId, status?: ApprovalStatus): Promise<ApprovalRequest[]> {
    try {
      const { rows } = status
        ? await this.db.query<ApprovalRow>(
            'SELECT * FROM approvals WHERE run_id = $1 AND status = $2 ORDER BY requested_at',
            [runId, status],
          )
        : await this.db.query<ApprovalRow>(
            'SELECT * FROM approvals WHERE run_id = $1 ORDER BY requested_at',
            [runId],
          );
      return rows.map(rowToApprovalRequest);
    } catch (err) {
      throw wrap('list approvals by run', err, { runId });
    }
  }

  /**
   * Mission 006 — approvals for a tenant (Control Center inspect queue).
   * Primary filter is `approvals.tenant_id`. Also includes approvals linked to
   * the tenant's executions/runs (rows stamped before tenant_id was always set).
   */
  async listForTenant(
    tenantId: string,
    status?: ApprovalStatus,
  ): Promise<ApprovalRequest[]> {
    try {
      const { rows } = status
        ? await this.db.query<ApprovalRow>(
            `SELECT a.*
             FROM approvals a
             WHERE (
               a.tenant_id = $1
               OR EXISTS (
                 SELECT 1 FROM executions e
                 WHERE e.tenant_id = $1
                   AND (
                     e.execution_id = a.execution_id
                     OR e.run_id = a.run_id
                   )
               )
             )
             AND a.status = $2
             ORDER BY a.requested_at DESC, a.approval_id`,
            [tenantId, status],
          )
        : await this.db.query<ApprovalRow>(
            `SELECT a.*
             FROM approvals a
             WHERE (
               a.tenant_id = $1
               OR EXISTS (
                 SELECT 1 FROM executions e
                 WHERE e.tenant_id = $1
                   AND (
                     e.execution_id = a.execution_id
                     OR e.run_id = a.run_id
                   )
               )
             )
             ORDER BY a.requested_at DESC, a.approval_id`,
            [tenantId],
          );
      return rows.map(rowToApprovalRequest);
    } catch (err) {
      throw wrap('list approvals for tenant', err, { tenantId, status });
    }
  }
}

function wrap(op: string, err: unknown, details: Record<string, unknown>): DataError {
  return toPersistenceError(op, err, details);
}
