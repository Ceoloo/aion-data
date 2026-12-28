import type { ExecutionObject, ExecutionId, RunId } from '@aion/core';
import type { Queryable } from '../db/client.js';
import type { ExecutionRow } from '../types/database.js';
import { ConcurrencyError, toPersistenceError, type DataError } from '../errors/index.js';
import {
  executionToColumns,
  rowToExecution,
} from '../mappers/execution-mapper.js';

/**
 * Durable Execution Object repository — LOCAL to aion-data.
 *
 * Persists Core's canonical `aion_execution` so Runtime's Execution Gateway
 * HTTP surface (reconciled into aion-runtime — not a second gateway) can create
 * and serve the enterprise labor unit. Core defines the contract and factory;
 * Data owns durability.
 */
export class PostgresExecutionRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: ExecutionId): Promise<ExecutionObject | undefined> {
    try {
      const { rows } = await this.db.query<ExecutionRow>(
        'SELECT * FROM executions WHERE execution_id = $1',
        [id],
      );
      const row = rows[0];
      return row ? rowToExecution(row) : undefined;
    } catch (err) {
      throw wrap('get execution', err, { executionId: id });
    }
  }

  async getByRunId(runId: RunId): Promise<ExecutionObject | undefined> {
    try {
      const { rows } = await this.db.query<ExecutionRow>(
        'SELECT * FROM executions WHERE run_id = $1',
        [runId],
      );
      const row = rows[0];
      return row ? rowToExecution(row) : undefined;
    } catch (err) {
      throw wrap('get execution by run', err, { runId });
    }
  }

  /**
   * Mission 004 — list child executions under a root (lineage tree query).
   * Ordered by created_at so orchestrated step order is reconstructible.
   */
  async listByRoot(rootExecutionId: ExecutionId): Promise<ExecutionObject[]> {
    try {
      const { rows } = await this.db.query<ExecutionRow>(
        `SELECT * FROM executions
         WHERE root_execution_id = $1 OR execution_id = $1
         ORDER BY created_at ASC`,
        [rootExecutionId],
      );
      return rows.map(rowToExecution);
    } catch (err) {
      throw wrap('list executions by root', err, { rootExecutionId });
    }
  }

  /** Mission 004 — list direct children of a parent execution. */
  async listByParent(parentExecutionId: ExecutionId): Promise<ExecutionObject[]> {
    try {
      const { rows } = await this.db.query<ExecutionRow>(
        `SELECT * FROM executions
         WHERE parent_execution_id = $1
         ORDER BY created_at ASC`,
        [parentExecutionId],
      );
      return rows.map(rowToExecution);
    } catch (err) {
      throw wrap('list executions by parent', err, { parentExecutionId });
    }
  }

  /**
   * Mission 006 — recent executions for a tenant (Control Center feed).
   * Ordered by started_at/created_at descending.
   */
  async listRecentForTenant(
    tenantId: string,
    limit = 50,
  ): Promise<ExecutionObject[]> {
    const capped = Math.max(1, Math.min(Math.trunc(limit), 500));
    try {
      const { rows } = await this.db.query<ExecutionRow>(
        `SELECT * FROM executions
         WHERE tenant_id = $1
         ORDER BY COALESCE(started_at, created_at) DESC, created_at DESC
         LIMIT $2`,
        [tenantId, capped],
      );
      return rows.map(rowToExecution);
    } catch (err) {
      throw wrap('list recent executions for tenant', err, { tenantId, limit: capped });
    }
  }

  /**
   * Insert, or update the same execution. An id already held by another run,
   * tenant or actor is refused, and a finished record keeps its result: later
   * saves may annotate it (outcome, evaluation) but not reopen it. The agent
   * address stays as first recorded.
   */
  async save(exe: ExecutionObject): Promise<void> {
    const c = executionToColumns(exe);
    try {
      const { rowCount } = await this.db.query(
        `INSERT INTO executions (
           execution_id, actor_id, agent_uri, tenant_id, domain,
           company_id, venture_id, project_id, parent_execution_id, root_execution_id,
           run_id, request_id, command_id, mission_id, workflow_id,
           correlation_id, status, autonomy_level, risk_level, approval_id,
           cost, outcome_id, outcome_summary, revenue_attributed, audit_trace,
           started_at, completed_at, metadata, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
           $21::jsonb, $22, $23, $24, $25::jsonb, $26, $27, $28::jsonb, $29, $30
         )
         ON CONFLICT (execution_id) DO UPDATE SET
           agent_uri = COALESCE(executions.agent_uri, EXCLUDED.agent_uri),
           domain = EXCLUDED.domain,
           company_id = EXCLUDED.company_id,
           venture_id = EXCLUDED.venture_id,
           project_id = EXCLUDED.project_id,
           parent_execution_id = EXCLUDED.parent_execution_id,
           root_execution_id = EXCLUDED.root_execution_id,
           status = EXCLUDED.status,
           autonomy_level = EXCLUDED.autonomy_level,
           risk_level = EXCLUDED.risk_level,
           approval_id = EXCLUDED.approval_id,
           cost = EXCLUDED.cost,
           outcome_id = EXCLUDED.outcome_id,
           outcome_summary = EXCLUDED.outcome_summary,
           revenue_attributed = EXCLUDED.revenue_attributed,
           audit_trace = EXCLUDED.audit_trace,
           started_at = EXCLUDED.started_at,
           completed_at = EXCLUDED.completed_at,
           metadata = EXCLUDED.metadata,
           updated_at = EXCLUDED.updated_at
         WHERE executions.run_id = EXCLUDED.run_id
           AND executions.actor_id = EXCLUDED.actor_id
           AND executions.tenant_id IS NOT DISTINCT FROM EXCLUDED.tenant_id
           AND (executions.status = EXCLUDED.status
                OR executions.status NOT IN ('succeeded', 'failed', 'denied', 'cancelled'))`,
        [
          c.execution_id, c.actor_id, c.agent_uri, c.tenant_id, c.domain,
          c.company_id, c.venture_id, c.project_id, c.parent_execution_id,
          c.root_execution_id,
          c.run_id, c.request_id, c.command_id, c.mission_id, c.workflow_id,
          c.correlation_id, c.status, c.autonomy_level, c.risk_level,
          c.approval_id, c.cost, c.outcome_id, c.outcome_summary,
          c.revenue_attributed, c.audit_trace, c.started_at, c.completed_at,
          c.metadata, c.created_at, c.updated_at,
        ],
      );
      if (rowCount === 0) {
        throw new ConcurrencyError('execution id is held by another or a finished execution', {
          executionId: exe.executionId,
        });
      }
    } catch (err) {
      throw wrap('save execution', err, { executionId: exe.executionId });
    }
  }
}

function wrap(
  op: string,
  err: unknown,
  details: Record<string, unknown>,
): DataError {
  return toPersistenceError(op, err, details);
}
