# UIF-001 — Durable inter-system references (candidate)

**Scope:** Data-owned, PostgreSQL-backed correlation; no live dispatch, HTTP
routes, credentials, provider activation, or production migration. This candidate
does not ratify the wider architecture or change Runtime dependency pins.

Paperclip owns operational assignments; Forge owns engineering coordination;
Herdr owns execution sessions/workspaces; Agent OS owns bounded harness
lifecycle; Action Engine owns intent/projection. All resolve to the canonical
AION Runtime execution via AION Data. No satellite owns canonical execution
state, approval, policy, or evidence. This mapping is not a dispatch lease.

## Server-only interface

- `bindOnce(key, target)`: after Runtime authenticates and authorizes the actor,
  tenant and configured source instance, binds its opaque external reference to
  an existing canonical run/execution pair. Exact replay returns the original
  link. Conflicting targets fail closed; no remapping API.
- `get(key)`: retrieves one link using the same trusted tenant context.
- `listForExecution(tenantId, executionId, limit)`: reverse mapping to attached
  references. Runtime still filters by actor and connector permissions before
  returning any external-facing projection.

Key = tenant + source + configured installation/workspace + kind-prefixed
external reference. Values are opaque bounded identifiers; never transmit
credentials, prompts, PII, URLs, raw transcripts or agent memory here.
The canonical execution already holds actor, status, cost and outcome fields.
Only identifiers and creation time are persisted here.

The composite foreign key refuses mixed-tenant and mixed-run targets; it also
prevents changing the canonical execution's identity/scope while a link exists.
The new table has forced tenant RLS, read/insert-only policies, explicit
request-tenant predicates even for privileged connections, and no app
UPDATE/DELETE grant. Runtime must establish trusted tenant context; RLS is
defense in depth, not a replacement for authorizing each source/actor.
Database administrators retain maintenance authority.

## Recovery and interchangeability

A newly constructed repository can recover the same link after restart.
Different installed adapters can refer to the same execution without copying
status or launching a new run. A link does not mean a run was dispatched,
succeeded, or produced a business outcome. An ambiguous provider outcome must
remain reconciliation-required; no switch/retry is authorized by a link.

The next Runtime increment is a reviewed, server-only connector registration
and correlation projection around existing authenticated ingress. It must use
the pinned Data API, source/actor authorization, existing Core/Compute gates,
and event/audit evidence; no direct satellite DB access. Full UIF-001 still
requires synthetic end-to-end proof (including unknown completion, restart,
authorization, cost and provider interchangeability) before live adapters.

## Review / test plan

- Postgres integration: concurrent idempotency, fresh pool, conflicting and
  mixed run/tenant targets, no-context denial, reverse lookup, immutable RLS.
- Migration: fresh schema and legacy lineage. 0016 is reserved by separate
  Sentinel audit PR #29; 0017 is proposed here. Reconcile the migration sequence
  with #29 before pin promotion. Composite unique index creation takes an
  execution-table lock; measure it in staging and obtain approval.
- No protected data, production connections or actual executions in tests.
