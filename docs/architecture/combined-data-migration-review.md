# Combined migration candidate — review only

Combine Data #29 (0016) and #31 (0017–0019) over their common main base `a9653d0d771613b43cc0b52966fd493c4f6c9b51`. Do not separately merge the overlapping branches after this candidate lands. The four migration files retain their original, exact content; 0020 adds Forge SELECT/INSERT-only policies and reinforces sensitive table/schema ACLs without editing prior checksums. Existing migrations 0001–0015 are unchanged.

## Test scope
- Full Data CI and disposable Postgres tests on the existing pin.
- Exact previous Data source package upgraded from 0015 through 0020, ledger name/checksum/applied_at preserved, no changes on rerun; previous source actor read/write and identity lookup against migrated schema.
- Fresh and legacy lineage, test-only Core candidate compatibility, new table ACL and forced RLS negative probes. Temporarily simulated broad UPDATE/DELETE grants on Forge within a rolled-back transaction.
- **Not** an exact production image rollback qualification, real schema compatibility drill, signed evidence, or production deployment. No live migrations or credentials.

## Remaining release gates (must not be waived)
- Independent review of #29/#31 + combined exact-head tests, Data #30 (raw pool/tenant context), SQL grant inheritance and application vs migration identities.
- Runtime's post-migration grant script must explicitly preserve SELECT/INSERT only on all append-only public tables; broad public-table UPDATE grants must not be reintroduced. Verify the final ACL and RLS after **actual grant-script execution** against disposable Postgres. Previous Runtime source grant behavior is incompatible with the intended least-privilege ACL and must not be assumed safe.
- Round-trip exact prior and candidate immutable Runtime digest pair against isolated post-migration schema. Forward-fix or separately approved recovery unless compatible; no down migration and no automatic rollback on unknown compatibility.
- Review 0017's added UNIQUE constraint for lock/large-table behavior before release; test backup/restore, application role constraints, deployment readiness.
- Ratify and reconcile reachable Core/Data/Runtime/Products/Sentinel pins and manifest; coordinate the contract lock. The proposed Core SHA is a **test-only override**; no default pin changed here.
- AIO-122/123/124 independent security/maintainer/operator approvals and exact staging target remain outstanding. No Forge workers, live connector dispatch, or production activation.

The candidate may be reviewed together with Runtime's matching grant hardening and independent approval package. It does not authorize a merge or deployment.
