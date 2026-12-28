-- ============================================================================
-- Migration 0027 — one idempotency key per tenant
-- ============================================================================
-- An idempotency key names one external write inside one tenant. Uniqueness
-- moves from the key alone to (tenant_id, idempotency_key).
--
-- Existing rows: untouched. Every row already has a tenant (NOT NULL since
-- 0008) and a globally unique key, so the wider index cannot fail on them.
--
-- Order: apply before the Runtime that relies on it. A Runtime built against
-- the older Data keeps working: it names no index and still looks the key up
-- on its own, so its behaviour does not change until it is replaced.
--
-- Rollback (forward-only policy: ship it as a new migration). Possible only
-- while no two tenants share a key:
--   SELECT idempotency_key FROM external_side_effects
--    GROUP BY idempotency_key HAVING count(*) > 1;   -- must return no rows
--   CREATE UNIQUE INDEX external_side_effects_idempotency_uidx
--     ON external_side_effects (idempotency_key);
--   DROP INDEX external_side_effects_tenant_idempotency_uidx;
-- ============================================================================

-- Give up instead of queueing behind a long transaction and blocking writers.
SET LOCAL lock_timeout = '10s';

CREATE UNIQUE INDEX external_side_effects_tenant_idempotency_uidx
  ON external_side_effects (tenant_id, idempotency_key);
DROP INDEX external_side_effects_idempotency_uidx;
