# Durable agent platform evidence — proposed

Retain authoritative migrations and Core ports. Existing canonical actors, runs, approvals, executions, events, telemetry and outcomes are the source of truth. Preserve the existing Sentinel identity-binding proposal and contract pins; do not apply migrations from this document.

## Incremental schema assessment
- Reuse execution identifiers and tenant-scoped existing records for adapter evidence; inventory actual schema and constraints before proposing new tables.
- Agent sessions/checkpoints and Compute reservations may have subordinate local journals; promote only cross-node durable records required by a proved mission, with explicit owner, retention and lineage.
- Action-to-run mapping is product-owned unless a canonical need is ratified. Do not duplicate approvals or outcomes.
- If additional canonical records are required, define Core ports first; add forward-only reviewed migrations, least-privilege grants, uniqueness/tenant constraints and compatible rollout/backfill. Separate app and migration roles.
- Store only redacted telemetry and scoped artifact references. Append-only facts; no policy decisions in SQL.

## Acceptance
Integration on disposable PostgreSQL: tenant isolation, stable IDs, duplicate writes, transaction rollback, restart, migration compatibility, least-privilege checks, backup/restore, identity binding disabled/revoked. Existing known tenant limitations must block multi-tenant activation until resolved. No production schema or data mutation.

## Cross-repository invariants
- Proposed architecture; requires ratification in aion-docs before implementation or activation. Existing ADR-002, ADR-003, ADR-016 and platform contract lock remain binding.
- Core decides; Runtime is the sole governed command ingress; Data persists canonical truth. Satellites are authenticated clients/adapters, never alternative authorization authorities.
- Use existing tenant, actor, run, execution and approval identifiers and pinned contracts. Never trust client-asserted tenant or role. Fail closed on missing/stale authority; no public inference for protected data.
- No production activation, migration, remote execution, or credential changes are authorized by this document.
- Shared proposal: https://github.com/Ceoloo/aion-docs/blob/architecture/sovereign-platform-consolidation/architecture/agent-platform-consolidation.md
