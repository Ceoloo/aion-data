# Music Label records (0025)

Shared records for the Music Label app: artists, releases (with their tasks and
tracks), agreements and imported earnings. Records only. Nothing here
distributes music, signs anything or moves money.

## Who can see and change what

PostgreSQL decides, through row-level security, on every query:

| | artists, releases | agreements, earnings |
|---|---|---|
| see | any active member | `restricted` |
| change | `can_edit` | `can_edit` and `restricted` |

- Membership is a row in `aion_auth.label_members` for one tenant and one Runtime
  principal. An administrator adds it with the migration login. The app login
  cannot read, add or change members.
- The repository sets `aion.label_principal` for one transaction. No principal,
  no membership or a revoked one sees nothing.
- Runtime is trusted to name the principal it authenticated, the same trust it
  already has for the tenant. These rules do not defend against a compromised
  Runtime process.

```sql
-- As the migration login. principal_id is the Runtime principal.
INSERT INTO aion_auth.label_members (tenant_id, principal_id, can_edit, restricted, changed_by)
VALUES ('<tenant>', '<principal>', true, false, '<your name>');
-- Take access away:
UPDATE aion_auth.label_members SET status = 'revoked', changed_by = '<your name>', updated_at = now()
WHERE tenant_id = '<tenant>' AND principal_id = '<principal>';
```

Changes to the member list itself are not kept in a history table.

## Saving

- A save is a list of changes in one transaction: all or none.
- Each record has a `revision`. A change based on an old one is refused (`stale`).
- An artist cannot be removed while a live release, agreement or earning uses it,
  including one the caller may not see (`in_use`).
- Removing marks a row; nothing is deleted. A removed record is final.
- Earnings rows never change. An import names the earnings version its file was
  checked against, so the same file sent from two devices is added once.
- Money is a whole number of micro-dollars.

`aion_auth.label_history` keeps every revision of artists, releases and
agreements with the principal and database login. The app login cannot read or
write it. The table owner can still disable its triggers, so it is not
tamper-proof storage.

Classification: artists and releases INTERNAL; agreements, earnings and their
history RESTRICTED. Backups contain all of it.
