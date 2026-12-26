# UIF-002 — Connector Registry persistence (candidate)

Post-auth admission metadata lives in PostgreSQL, not agent memory. An operator-provisioned connector binding ties one tenant, source family, installation, authenticated principal, durable actor and principal kind to explicit operations, allowed intent capabilities, expiry and a version. Default status is disabled. No credentials, endpoint URLs, payloads, or execution authority are stored.

`reference.read` permits requesting a scoped reference lookup; `intent.submit` permits requesting only listed capabilities. Neither operation grants access to arbitrary executions, direct mutation, approval, dispatch or funds. Runtime must still use Core permission/policy decisions and resource checks. Satellite credentials receive no direct database access. The app role can only SELECT; the migration/provisioning owner can manage the table under separate human-authorized change management. RLS plus explicit request-tenant predicate; no lookup without a trusted tenant context, even with owner access. Each lookup is fresh; revoked, disabled or expired rows never appear as active.

Migration 0018 is a candidate; reconcile 0016 and 0017 and separately review administrative provisioning, version/change audit and ACL before promotion. No production migration or self-service write path. Review durable audit/event capture for binding changes and Runtime admission decisions before live ingress activation.

## Change history (0022)

PostgreSQL, not the caller, now controls a binding's `version`, `updated_at` and history:

- Any real change advances `version` by one. Receipts must name the current version, so work prepared under older powers is refused.
- Every insert, update and delete adds a row to `aion_auth.connector_binding_history`, in the same transaction, with the full grant and the database login. Bindings that existed before 0022 get one `baseline` row; earlier changes cannot be recovered.
- The binding's identity (tenant, source, instance, principal, actor, kind) cannot be edited. Revoke it and create another.
- PostgreSQL assigns versions, ignoring one supplied on insert. A deleted and re-created binding continues its version numbers.
- A binding from before 0022 that already holds the largest integer version can still be disabled or revoked, but never made active again.

Name the person making the change. This works the same way when creating, changing or deleting a binding:

```sql
BEGIN;
SET LOCAL aion.changed_by = 'loo';
UPDATE aion_auth.connector_bindings SET status = 'revoked' WHERE ...;
COMMIT;
```

Without it, the change is recorded under the database login (`db:<login>`), so an urgent revocation is never refused. `changed_by` is what the writer claimed; `db_login` is what PostgreSQL saw.

Limits: the table owner can still disable triggers or truncate `connector_bindings`, so this is not tamper-proof storage. Use separate logins per person and export the history off the database. Sign-in bindings follow the same rules from 0024; see [sentinel-identity-bindings.md](../sentinel-identity-bindings.md).
