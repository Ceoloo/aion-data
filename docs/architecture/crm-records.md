# CRM, Calendars and Conversations records (0026)

One set of shared records behind three Workspace apps: contacts, companies,
opportunities, tasks, bookings, conversations, team chat and their setup. Records
only. Nothing here sends a message, invites anyone or takes a payment.

Approved as built-in apps under ADR-015 on 2026-12-27. Public booking pages are not
covered by that approval, and nothing here serves them.

## Who can see and change what

PostgreSQL decides, through row-level security, on every query. Each person is a row
in `aion_auth.crm_members`:

| Column | What it opens |
|---|---|
| `scope = 'own'` | Contacts they own, what belongs to those contacts, and work assigned to them |
| `scope = 'all'` | Every contact and booking |
| `sees_deals` | Opportunities, within their scope |
| `sees_messages` | Conversations and messages, within their scope |
| `can_edit` | Change what they can see |
| `can_manage` | Pipelines, calendars, fields, scoring, team members and other setup |

- Setup, companies, lists, snippets and team chat are readable by every active member.
- Someone with `scope = 'own'` also learns when colleagues are taken, never who with.
- They may hand their own contact to a colleague, and then no longer see it.
- Everyone may change their own working hours. Only a manager may change roles.
- Without `can_manage`, nobody can write a note, message or chat in another person's
  name, or change what someone else wrote.
- The app login cannot read, add or change members. An administrator does, with the
  migration login:

```sql
-- principal_id is the Runtime principal. member_id is who they are in the CRM.
INSERT INTO aion_auth.crm_members
  (tenant_id, principal_id, member_id, can_edit, can_manage, sees_deals, sees_messages, scope, changed_by)
VALUES ('<tenant>', '<principal>', '<member id>', true, false, false, true, 'own', '<your name>');
-- Take access away:
UPDATE aion_auth.crm_members SET status = 'revoked', changed_by = '<your name>', updated_at = now()
WHERE tenant_id = '<tenant>' AND principal_id = '<principal>';
```

For someone already in the CRM, use the ID of their `members` record. Otherwise choose
a new one, such as `mem_dana`; they add their name the first time they open it.

Runtime is trusted to name the principal it authenticated, as for Music Label. These
rules do not defend against a compromised Runtime process. Changes to the member list
itself are not kept in a history table.

## One table

Every kind of record is a row in `crm_records`, with its fields in `body`. Runtime
checks the fields. The database decides identity, access, the link to a contact and
history, and works out those columns itself. A new field needs no migration; a new
kind does.

## Saving

- A save is a list of changes in one transaction: all or none.
- Each record has a `revision`. A change based on an old one is refused (`stale`).
- A save that includes a booking is refused if any booking changed since the caller
  last read, including one they can't see. Two devices can't take the same time.
- A contact or stage can't be removed while something uses it, even something the
  caller can't see (`in_use`).
- Each save raises the tenant's `version`. A device asks for what changed since the
  one it has. Someone limited to their own records always gets everything they may
  see, because a record can leave their view without changing.

## Removing and erasing people

Removing a record empties it: only its ID and whose it was remain in `crm_records`.
`aion_auth.crm_history` still holds earlier versions, for administrators only.

When someone asks to be deleted, remove the contact in the app, then:

```sql
SELECT aion_auth.crm_erase_contact('<tenant>', '<contact id>', '<your name>');
```

That blanks every version of them and of their messages, notes, bookings and
opportunities, and leaves who changed what and when. It cannot be undone. It does not
reach backups, team chat text, or companies and lists that name them.

The table owner can still disable the history triggers, so it is not tamper-proof.

Classification: setup INTERNAL; everything about a person RESTRICTED. Backups contain all of it.
