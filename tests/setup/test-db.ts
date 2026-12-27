import 'dotenv/config';
import { createDataLayer, type DataLayer } from '../../src/index.js';

/**
 * Test-database helpers.
 *
 * Integration tests run against a REAL PostgreSQL instance (Phase 2 §34): the
 * connection comes from TEST_DATABASE_URL (or DATABASE_URL), always an isolated,
 * disposable database. Suites share one database and coordinate through
 * per-test truncation; vitest runs files serially (see vitest.config.ts).
 */

const DEFAULT_URL = 'postgresql://postgres:postgres@localhost:5432/aion_data_test';

export function testConnectionString(): string {
  return process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? DEFAULT_URL;
}

export function createTestDataLayer(): DataLayer {
  return createDataLayer({
    connectionString: testConnectionString(),
    applicationName: 'aion-data-tests',
  });
}

/** The canonical tables, most-dependent first (order is moot under CASCADE). */
export const ALL_TABLES = [
  'crm_records',
  'crm_state',
  'label_earnings',
  'label_agreements',
  'label_releases',
  'label_artists',
  'label_state',
  'forge_audit_events',
  'connector_intent_receipts',
  'interoperability_links',
  'implementation_cases',
  'external_side_effects',
  'autonomy_grants',
  'evaluation_results',
  'executions',
  'services',
  'revenue_sessions',
  'outcomes',
  'approvals',
  'telemetry_records',
  'events',
  'runs',
  'workflows',
  'missions',
  'actors',
] as const;

/** Drops and recreates the public schema (a from-scratch slate). */
export async function resetSchema(dl: DataLayer): Promise<void> {
  await dl.pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await dl.pool.query('CREATE SCHEMA public');
  await dl.pool.query('DROP SCHEMA IF EXISTS aion_auth CASCADE');
}

/** Ensures the schema is migrated (idempotent). */
export async function ensureMigrated(dl: DataLayer): Promise<void> {
  await dl.migrate();
}

/** Empties every canonical table between tests, resetting identity sequences. */
export async function truncateAll(dl: DataLayer): Promise<void> {
  await dl.pool.query(
    `TRUNCATE ${ALL_TABLES.join(', ')} RESTART IDENTITY CASCADE`,
  );
  await dl.pool.query('TRUNCATE aion_auth.connector_bindings, aion_auth.principal_bindings, aion_auth.label_members, aion_auth.crm_members CASCADE');
  await dl.pool.query(`BEGIN;
    ALTER TABLE aion_auth.label_history DISABLE TRIGGER label_history_locked;
    TRUNCATE aion_auth.label_history;
    ALTER TABLE aion_auth.label_history ENABLE TRIGGER label_history_locked;
    COMMIT`);
  await dl.pool.query(`BEGIN;
    ALTER TABLE aion_auth.crm_history DISABLE TRIGGER crm_history_keep;
    TRUNCATE aion_auth.crm_history;
    ALTER TABLE aion_auth.crm_history ENABLE TRIGGER crm_history_keep;
    COMMIT`);
  // Binding history is append-only and outlives its binding, so versions would
  // carry across tests. Only the table owner can lift the guard, as done here.
  for (const kind of ['connector', 'principal']) {
    await dl.pool.query(`BEGIN;
      ALTER TABLE aion_auth.${kind}_binding_history DISABLE TRIGGER ${kind}_binding_history_locked;
      TRUNCATE aion_auth.${kind}_binding_history;
      ALTER TABLE aion_auth.${kind}_binding_history ENABLE TRIGGER ${kind}_binding_history_locked;
      COMMIT`);
  }
}
