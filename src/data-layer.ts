import type pg from 'pg';
import type { MigrationResult } from './migrations/runner.js';
import { runMigrations } from './migrations/runner.js';
import type { DataLayerConfig } from './db/config.js';
import type { Queryable } from './db/client.js';
import { TenantReader, TenantScopedPool } from './db/tenant-scope.js';
import { createPool } from './db/client.js';
import { withTransaction } from './db/transaction.js';
import { PostgresMissionRepository } from './repositories/postgres-mission-repository.js';
import { PostgresWorkflowRepository } from './repositories/postgres-workflow-repository.js';
import { PostgresRunRepository } from './repositories/postgres-run-repository.js';
import { PostgresApprovalStore } from './repositories/postgres-approval-store.js';
import { PostgresEventSink } from './repositories/postgres-event-sink.js';
import { PostgresTelemetrySink } from './repositories/postgres-telemetry-sink.js';
import { PostgresActorRepository } from './repositories/postgres-actor-repository.js';
import { PostgresIdentityBindingRepository } from './repositories/postgres-identity-binding-repository.js';
import { PostgresForgeAuditRepository } from './repositories/postgres-forge-audit-repository.js';
import { PostgresExecutionRepository } from './repositories/postgres-execution-repository.js';
import { PostgresServiceRepository } from './repositories/postgres-service-repository.js';
import { PostgresOutcomeRepository } from './outcomes/outcome-repository.js';
import { PostgresEconomicsRepository } from './repositories/postgres-economics-repository.js';
import { PostgresEvaluationRepository } from './repositories/postgres-evaluation-repository.js';
import { PostgresAutonomyGrantRepository } from './repositories/postgres-autonomy-grant-repository.js';
import { PostgresExternalSideEffectRepository } from './repositories/postgres-external-side-effect-repository.js';
import { PostgresRevenueSessionRepository } from './repositories/postgres-revenue-session-repository.js';
import { PostgresConnectorIntentRepository } from './repositories/postgres-connector-intent-repository.js';
import { PostgresConnectorBindingRepository } from './repositories/postgres-connector-binding-repository.js';
import { PostgresInteroperabilityLinkRepository } from './repositories/postgres-interoperability-link-repository.js';
import { PostgresLabelRepository } from './repositories/postgres-label-repository.js';
import { PostgresImplementationCaseRepository } from './repositories/postgres-implementation-case-repository.js';

/**
 * The set of durable repositories/adapters, bound to a single {@link Queryable}
 * (the pool, or one transaction client). The first ports satisfy AION Core's
 * persistence contracts exactly; `actors`, `executions`, `services`,
 * `outcomes`, and `economics` are aion-data-local repositories (Core defines no
 * port for them except workflows, which Mission 004 promotes to a Core port).
 */
export interface DataRepositories {
  missions: PostgresMissionRepository;
  workflows: PostgresWorkflowRepository;
  runs: PostgresRunRepository;
  approvals: PostgresApprovalStore;
  events: PostgresEventSink;
  telemetry: PostgresTelemetrySink;
  actors: PostgresActorRepository;
  /** Sentinel v0.2: pre-auth, read-only Keycloak identity -> Runtime Principal lookup. */
  identityBindings: PostgresIdentityBindingRepository;
  /** Runtime-owned Forge v0.2 append-only security evidence. */
  forgeAudit: PostgresForgeAuditRepository;
  executions: PostgresExecutionRepository;
  services: PostgresServiceRepository;
  outcomes: PostgresOutcomeRepository;
  /** Mission 005 — SQL-derived economics rollups (no second ledger). */
  economics: PostgresEconomicsRepository;
  /** Mission 007 — durable evaluations + scorecard aggregation. */
  evaluations: PostgresEvaluationRepository;
  /** Mission 008 — scoped earned AutonomyGrant store. */
  autonomyGrants: PostgresAutonomyGrantRepository;
  /** Mission 009 — idempotent external CRM mutation ledger. */
  externalSideEffects: PostgresExternalSideEffectRepository;
  /** Revenue Copilot — opaque versioned session checkpoints. */
  revenueSessions: PostgresRevenueSessionRepository;
  /** IE-001 / IE-002 — ImplementationCase delivery records. */
  implementationCases: PostgresImplementationCaseRepository;
  /** UIF-001: immutable references, not an alternative execution ledger. */
  interoperabilityLinks: PostgresInteroperabilityLinkRepository;
  /** UIF-002: read-only post-auth connector admission bindings. */
  connectorBindings: PostgresConnectorBindingRepository;
  /** UIF-003: immutable intake receipts, not dispatch state. */
  connectorIntents: PostgresConnectorIntentRepository;
  /** Music Label: shared records. Use only inside {@link DataLayer.transaction}. */
  label: PostgresLabelRepository;
}

/**
 * Repositories available inside {@link DataLayer.transaction}. Forge audit is
 * left out: it acknowledges durable commits, which an open transaction cannot.
 */
export type TransactionRepositories = Omit<DataRepositories, 'forgeAudit'>;

/** Builds the repository set over any query surface (pool or tx client). */
export function buildRepositories(db: Queryable): DataRepositories {
  return {
    missions: new PostgresMissionRepository(db),
    workflows: new PostgresWorkflowRepository(db),
    runs: new PostgresRunRepository(db),
    approvals: new PostgresApprovalStore(db),
    events: new PostgresEventSink(db),
    telemetry: new PostgresTelemetrySink(db),
    actors: new PostgresActorRepository(db),
    identityBindings: new PostgresIdentityBindingRepository(db),
    forgeAudit: new PostgresForgeAuditRepository(db),
    executions: new PostgresExecutionRepository(db),
    services: new PostgresServiceRepository(db),
    outcomes: new PostgresOutcomeRepository(db),
    economics: new PostgresEconomicsRepository(db),
    evaluations: new PostgresEvaluationRepository(db),
    autonomyGrants: new PostgresAutonomyGrantRepository(db),
    externalSideEffects: new PostgresExternalSideEffectRepository(db),
    revenueSessions: new PostgresRevenueSessionRepository(db),
    implementationCases: new PostgresImplementationCaseRepository(db),
    interoperabilityLinks: new PostgresInteroperabilityLinkRepository(db),
    connectorBindings: new PostgresConnectorBindingRepository(db),
    connectorIntents: new PostgresConnectorIntentRepository(db),
    label: new PostgresLabelRepository(db),
  };
}

function buildTransactionRepositories(tx: Queryable): TransactionRepositories {
  const repos: Partial<DataRepositories> = buildRepositories(tx);
  delete repos.forgeAudit;
  return repos as TransactionRepositories;
}

/**
 * The AION Data layer: the durable repository set plus lifecycle operations.
 *
 * Everything the control plane persists reaches Postgres through these
 * repositories, which implement Core's ports — so Core stays database-agnostic
 * and this object is what a Core Orchestrator is wired to.
 */
export interface DataLayer extends DataRepositories {
  /**
   * Extra reads bound to the current tenant, for queries no repository covers.
   * Refuses to run without a tenant, so also when `tenantContext` is not set.
   */
  readonly tenantReader: TenantReader;
  /**
   * INTERNAL/ADMIN ONLY: the raw connection pool. It ignores `tenantContext`;
   * its queries carry no tenant, whatever request they run in. For health
   * checks, pool events, migrations and operator tooling. Never use it to answer
   * a tenant's request: use a repository or {@link DataLayer.tenantReader}.
   */
  readonly adminPool: pg.Pool;
  /**
   * The same raw pool as {@link DataLayer.adminPool}, under its old name.
   * @deprecated Use `tenantReader` for tenant reads, or `adminPool` where a
   * query is deliberately not tenant-scoped.
   */
  readonly pool: pg.Pool;
  /** Applies all pending migrations (idempotent). */
  migrate(): Promise<MigrationResult[]>;
  /**
   * Runs `fn` with a repository set bound to a single transaction — the atomic
   * multi-write boundary (docs/phase-2.md §Transactions). All writes commit
   * together or roll back together. Append Forge audit evidence outside it.
   */
  transaction<T>(fn: (repos: TransactionRepositories) => Promise<T>): Promise<T>;
  /** Closes the pool. Idempotent-safe to call once at shutdown. */
  close(): Promise<void>;
}

/**
 * Creates the AION Data layer from injectable configuration.
 *
 * No hidden global connection and no import-time environment coupling
 * (aion-docs/architecture/environments.md): the caller owns the connection
 * string, so tests point at an isolated database and each environment supplies
 * its own least-privileged credentials.
 */
export function createDataLayer(config: DataLayerConfig): DataLayer {
  const pool = createPool(config);
  // Tenant-scoped hosts route every repository query/transaction through a
  // facade that binds `aion.tenant_id`; migrations always use the raw pool.
  const scoped = config.tenantContext
    ? new TenantScopedPool(pool, config.tenantContext)
    : undefined;
  const repos = buildRepositories(scoped ?? pool);

  return {
    ...repos,
    tenantReader: new TenantReader(pool, config.tenantContext ?? (() => undefined)),
    adminPool: pool,
    pool,
    migrate: () => runMigrations(pool),
    transaction: (fn) => withTransaction(scoped ?? pool, (tx) => fn(buildTransactionRepositories(tx))),
    close: () => pool.end(),
  };
}
