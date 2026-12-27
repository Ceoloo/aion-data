/**
 * AION Data — public API.
 *
 * The canonical durable truth layer for the AION control plane. It implements
 * AION Core's persistence PORTS with PostgreSQL adapters so the Phase 1 Core
 * lifecycle survives process restarts, while Core stays database-agnostic:
 *
 *   AION Core (ports/contracts)  →  AION Data (adapters)  →  PostgreSQL
 *
 * Core governs behavior; Data persists truth. Consumers import from this entry
 * point only — internal module paths are not part of the contract.
 */

// ── Data layer factory + repository set ─────────────────────────────────────
export {
  createDataLayer,
  buildRepositories,
  type DataLayer,
  type DataRepositories,
  type TransactionRepositories,
} from './data-layer.js';

// ── Configuration + DB primitives (injectable; no global connection) ────────
export { type DataLayerConfig, configFromEnv } from './db/config.js';
export { createPool, type Queryable } from './db/client.js';
export { withTransaction } from './db/transaction.js';
export {
  TenantScopedPool,
  applyTenant,
  TENANT_SETTING,
  type TenantContext,
} from './db/tenant-scope.js';

// ── Durable Core-port adapters ──────────────────────────────────────────────
export { PostgresMissionRepository } from './repositories/postgres-mission-repository.js';
export { PostgresWorkflowRepository } from './repositories/postgres-workflow-repository.js';
export {
  PostgresRunRepository,
  type VersionedRun,
} from './repositories/postgres-run-repository.js';
export { PostgresApprovalStore } from './repositories/postgres-approval-store.js';
export { PostgresEventSink } from './repositories/postgres-event-sink.js';
export { PostgresTelemetrySink } from './repositories/postgres-telemetry-sink.js';

// ── aion-data-local repositories (no Core port) ─────────────────────────────
export { PostgresActorRepository } from './repositories/postgres-actor-repository.js';
export { PostgresIdentityBindingRepository, type ActiveIdentityBinding } from './repositories/postgres-identity-binding-repository.js';
export { PostgresForgeAuditRepository, type ForgeAuditRecord, type ForgeAuditAck } from './repositories/postgres-forge-audit-repository.js';
export { PostgresExecutionRepository } from './repositories/postgres-execution-repository.js';
export { PostgresServiceRepository } from './repositories/postgres-service-repository.js';
export { PostgresRevenueSessionRepository, type RevenueSessionRow } from './repositories/postgres-revenue-session-repository.js';
export { PostgresOutcomeRepository } from './outcomes/outcome-repository.js';
export {
  type OutcomeRecord,
  type CreateOutcomeInput,
  type UpdateOutcomeInput,
} from './outcomes/outcome.js';
export { PostgresEconomicsRepository } from './repositories/postgres-economics-repository.js';
export { PostgresEvaluationRepository } from './repositories/postgres-evaluation-repository.js';
export { PostgresAutonomyGrantRepository } from './repositories/postgres-autonomy-grant-repository.js';
export { PostgresExternalSideEffectRepository } from './repositories/postgres-external-side-effect-repository.js';
export { PostgresImplementationCaseRepository } from './repositories/postgres-implementation-case-repository.js';

export {
  PostgresInteroperabilityLinkRepository,
  INTEROPERABILITY_SOURCES,
  type InteroperabilitySource,
  type InteroperabilityKey,
  type InteroperabilityTarget,
  type InteroperabilityLink,
} from './repositories/postgres-interoperability-link-repository.js';

export {
  PostgresConnectorBindingRepository,
  CONNECTOR_OPERATIONS,
  type ConnectorOperation,
  type ConnectorBindingKey,
  type ActiveConnectorBinding,
} from './repositories/postgres-connector-binding-repository.js';

export {
  PostgresConnectorIntentRepository,
  type ConnectorIntentKey,
  type ConnectorIntentInput,
  type ConnectorIntentReceipt,
  type ConnectorIntentAcceptance,
} from './repositories/postgres-connector-intent-repository.js';

export {
  PostgresLabelRepository,
  LabelRefusedError,
  type LabelAccess,
  type LabelAgreement,
  type LabelArtist,
  type LabelChange,
  type LabelEarning,
  type LabelRefusal,
  type LabelRelease,
  type LabelSnapshot,
  type LabelVersions,
} from './repositories/postgres-label-repository.js';
export {
  PostgresCrmRepository,
  CrmRefusedError,
  CRM_KINDS,
  type CrmAccess,
  type CrmBusy,
  type CrmChange,
  type CrmKind,
  type CrmPage,
  type CrmRefusal,
  type CrmRow,
} from './repositories/postgres-crm-repository.js';

// ── Migrations ──────────────────────────────────────────────────────────────
export {
  runMigrations,
  reconcileLegacyMigrationLineage,
  readMigrations,
  defaultMigrationsDir,
  type Migration,
  type MigrationResult,
} from './migrations/runner.js';

// ── Mappers (persistence boundary; validated row ⇄ contract) ────────────────
export { rowToMission, missionToColumns } from './mappers/mission-mapper.js';
export { rowToWorkflow, workflowToColumns } from './mappers/workflow-mapper.js';
export { rowToRun, runToColumns } from './mappers/run-mapper.js';
export { rowToApprovalRequest, approvalToColumns } from './mappers/approval-mapper.js';
export { rowToEvent, eventToColumns } from './mappers/event-mapper.js';
export { rowToTelemetryRecord, telemetryToColumns } from './mappers/telemetry-mapper.js';
export { rowToActor, actorToColumns } from './mappers/actor-mapper.js';
export {
  rowToExecution,
  executionToColumns,
} from './mappers/execution-mapper.js';
export { rowToService, serviceToColumns } from './mappers/service-mapper.js';
export {
  rowToOutcomeRecord,
  outcomeToColumns,
  toOutcomeReference,
} from './mappers/outcome-mapper.js';
export {
  rowToEvaluation,
  evaluationToColumns,
} from './mappers/evaluation-mapper.js';
export {
  rowToAutonomyGrant,
  autonomyGrantToColumns,
} from './mappers/autonomy-grant-mapper.js';
export {
  rowToExternalSideEffect,
  externalSideEffectToColumns,
} from './mappers/external-side-effect-mapper.js';
export {
  rowToImplementationCase,
  implementationCaseToColumns,
} from './mappers/implementation-case-mapper.js';

// ── Errors ──────────────────────────────────────────────────────────────────
export {
  DataError,
  ConfigError,
  MigrationError,
  MappingError,
  PersistenceError,
  ConcurrencyError,
  NotFoundError,
  isDataError,
  DATA_ERROR_CODES,
  type DataErrorCode,
} from './errors/index.js';
