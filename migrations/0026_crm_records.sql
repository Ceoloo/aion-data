-- CRM, Calendars and Conversations: one set of shared records. Records only:
-- nothing here sends a message, invites anyone or takes a payment.
--
-- Access is decided by PostgreSQL, person by person:
--   * every row belongs to one tenant (aion_request_tenant_id, 0010);
--   * the request's principal must be an active member of that tenant's CRM;
--   * scope 'own' sees only what is theirs: contacts they own and whatever
--     belongs to those contacts, plus work assigned to them;
--   * opportunities (money) and conversations each need their own permission;
--   * pipelines, calendars, fields and scoring need `can_manage` to change.
-- Members are added by an administrator with the migration login. The app login
-- cannot read or change the member list; it can only ask about the principal it
-- has set for the current transaction (aion.crm_principal).

CREATE TABLE aion_auth.crm_members (
  tenant_id     text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  principal_id  text NOT NULL CHECK (principal_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  -- Who this principal is inside the CRM: the ID of a 'members' record.
  member_id     text NOT NULL CHECK (member_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  can_edit      boolean NOT NULL DEFAULT false,
  can_manage    boolean NOT NULL DEFAULT false,
  sees_deals    boolean NOT NULL DEFAULT false,
  sees_messages boolean NOT NULL DEFAULT false,
  scope         text NOT NULL DEFAULT 'own' CHECK (scope IN ('own', 'all')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  changed_by    text NOT NULL CHECK (length(changed_by) BETWEEN 1 AND 128),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id),
  UNIQUE (tenant_id, member_id),
  CHECK (NOT can_manage OR can_edit)
);
ALTER TABLE aion_auth.crm_members ENABLE ROW LEVEL SECURITY; -- no policy: owner only
REVOKE ALL ON TABLE aion_auth.crm_members FROM PUBLIC;

CREATE FUNCTION public.aion_crm_principal() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT nullif(current_setting('aion.crm_principal', true), '')
$fn$;
-- What the current principal may do in the current tenant. No tenant, no
-- principal or no active membership means no.
CREATE FUNCTION public.aion_crm_can(need text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM aion_auth.crm_members m
     WHERE m.tenant_id = public.aion_request_tenant_id()
       AND m.principal_id = public.aion_crm_principal()
       AND m.status = 'active'
       AND CASE need
             WHEN 'read' THEN true
             WHEN 'edit' THEN m.can_edit
             WHEN 'manage' THEN m.can_manage
             WHEN 'deals' THEN m.sees_deals
             WHEN 'messages' THEN m.sees_messages
             WHEN 'all' THEN m.scope = 'all'
             ELSE false
           END)
$fn$;
CREATE FUNCTION public.aion_crm_member() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT m.member_id FROM aion_auth.crm_members m
   WHERE m.tenant_id = public.aion_request_tenant_id() AND m.principal_id = public.aion_crm_principal() AND m.status = 'active'
$fn$;

-- One row per tenant. Every save locks it, so saves happen one at a time and a
-- device can ask for only what changed since its last look.
CREATE TABLE crm_state (
  tenant_id text PRIMARY KEY CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  version   bigint NOT NULL DEFAULT 0 CHECK (version >= 0)
);

-- One table for every kind of record. Runtime checks each kind's fields; the
-- database decides identity, access, links to a contact and history. The columns
-- beside `body` are worked out from it by trigger, never taken from the caller.
CREATE TABLE crm_records (
  tenant_id    text NOT NULL REFERENCES crm_state (tenant_id),
  kind         text NOT NULL CHECK (kind IN (
    'settings', 'members', 'pipelines', 'fieldDefs', 'values', 'objectTypes', 'rules', 'calendars',
    'companies', 'contacts', 'threads', 'deals', 'tasks', 'notes', 'objects', 'bookings', 'messages', 'manual', 'clicks',
    'lists', 'runs', 'snippets', 'links', 'rooms', 'chats')),
  id           text NOT NULL CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  body         jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object' AND octet_length(body::text) <= 100000),
  owner_id     text,
  contact_id   text,
  removed      boolean NOT NULL DEFAULT false,
  live         boolean GENERATED ALWAYS AS (NOT removed) STORED,
  -- A live record may only point at a live contact. The key below then refuses,
  -- at commit, to remove a contact that something still uses, including something
  -- the caller is not allowed to see.
  contact_kind text GENERATED ALWAYS AS (CASE WHEN contact_id IS NULL OR removed THEN NULL ELSE 'contacts' END) STORED,
  contact_live boolean GENERATED ALWAYS AS (CASE WHEN contact_id IS NULL OR removed THEN NULL ELSE true END) STORED,
  version      bigint NOT NULL DEFAULT 0,
  revision     integer NOT NULL DEFAULT 1,
  updated_by   text NOT NULL DEFAULT '',
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, id),
  UNIQUE (tenant_id, kind, id, live),
  FOREIGN KEY (tenant_id, contact_kind, contact_id, contact_live) REFERENCES crm_records (tenant_id, kind, id, live) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX crm_records_version_idx ON crm_records (tenant_id, version);
CREATE INDEX crm_records_contact_idx ON crm_records (tenant_id, contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX crm_records_owner_idx ON crm_records (tenant_id, owner_id) WHERE kind = 'contacts';

-- The current person's own contacts. A set, so PostgreSQL can look each row up in
-- a hash instead of walking a list. Security definer, because a policy on
-- crm_records cannot read crm_records.
CREATE FUNCTION public.aion_crm_mine() RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT r.id FROM public.crm_records r
   WHERE r.tenant_id = public.aion_request_tenant_id() AND r.kind = 'contacts' AND r.owner_id = (SELECT public.aion_crm_member())
$fn$;
-- Two devices must not take the same time. Bookings this person can't see count too.
CREATE FUNCTION public.aion_crm_changed_since(which text, since bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT public.aion_crm_can('read') AND EXISTS (
    SELECT 1 FROM public.crm_records r WHERE r.tenant_id = public.aion_request_tenant_id() AND r.version > since AND r.kind = which)
$fn$;
-- When colleagues are taken, and nothing about who with or why.
CREATE FUNCTION public.aion_crm_busy() RETURNS TABLE (id text, calendar_id text, starts text, ends text, member_ids jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT r.id, r.body->>'calendarId', r.body->>'start', r.body->>'end', r.body->'memberIds'
    FROM public.crm_records r
   WHERE r.tenant_id = public.aion_request_tenant_id() AND (SELECT public.aion_crm_can('read')) AND NOT (SELECT public.aion_crm_can('all'))
     AND r.kind = 'bookings' AND NOT r.removed AND r.body->>'state' <> 'Cancelled'
     AND NOT (r.body->'memberIds' ? (SELECT public.aion_crm_member()))
     AND (r.contact_id IS NULL OR r.contact_id NOT IN (SELECT public.aion_crm_mine()))
   ORDER BY r.id
$fn$;
-- An opportunity must sit in a stage that exists, whoever removed the stage.
CREATE FUNCTION public.aion_crm_loose_deals() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT public.aion_crm_can('read') AND EXISTS (
    SELECT 1 FROM public.crm_records d
     WHERE d.tenant_id = public.aion_request_tenant_id() AND d.kind = 'deals' AND NOT d.removed AND NOT EXISTS (
       SELECT 1 FROM public.crm_records p
        WHERE p.tenant_id = d.tenant_id AND p.kind = 'pipelines' AND NOT p.removed AND p.id = d.body->>'pipelineId'
          AND p.body->'stages' @> jsonb_build_array(jsonb_build_object('id', d.body->>'stageId'))))
$fn$;

-- Who changed what, kept where the app login cannot read or write it.
CREATE TABLE aion_auth.crm_history (
  history_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text NOT NULL,
  kind         text NOT NULL,
  record_id    text NOT NULL,
  contact_id   text,
  revision     integer NOT NULL,
  removed      boolean NOT NULL,
  record       jsonb,
  principal_id text NOT NULL,
  db_login     text NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  erased_at    timestamptz,
  erased_by    text,
  CHECK ((record IS NULL) = (erased_at IS NOT NULL) AND (erased_at IS NULL) = (erased_by IS NULL))
);
CREATE INDEX crm_history_record_idx ON aion_auth.crm_history (tenant_id, kind, record_id, revision);
CREATE INDEX crm_history_contact_idx ON aion_auth.crm_history (tenant_id, contact_id) WHERE contact_id IS NOT NULL;
ALTER TABLE aion_auth.crm_history ENABLE ROW LEVEL SECURITY; -- no policy: owner only
REVOKE ALL ON TABLE aion_auth.crm_history FROM PUBLIC;

-- The database, not the caller, decides who made the change, whose it is and its revision.
CREATE FUNCTION aion_auth.crm_before_write() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE me text := public.aion_crm_member(); boss boolean := public.aion_crm_can('manage'); author text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.revision := 1; NEW.removed := false;
  ELSE
    IF OLD.removed THEN
      RAISE EXCEPTION 'a removed CRM record is final' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.tenant_id, NEW.kind, NEW.id) IS DISTINCT FROM (OLD.tenant_id, OLD.kind, OLD.id) THEN
      RAISE EXCEPTION 'CRM record identity is immutable' USING ERRCODE = 'check_violation';
    END IF;
    NEW.revision := OLD.revision + 1;
  END IF;

  IF me IS NOT NULL AND NOT boss THEN
    -- Nobody writes in someone else's name.
    IF NEW.kind IN ('notes', 'messages', 'runs', 'chats') AND NOT NEW.removed THEN
      author := NEW.body->>'by';
      IF author IS NOT NULL AND author <> me AND (TG_OP = 'INSERT' OR author IS DISTINCT FROM OLD.body->>'by') THEN
        RAISE EXCEPTION 'written in another person''s name' USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;
    -- Nor changes what they wrote. Unlinking a removed contact is not a change to it.
    IF TG_OP = 'UPDATE' AND OLD.body->>'by' IS DISTINCT FROM me AND (
         NEW.kind = 'chats' AND (NEW.removed OR NEW.body - 'contactId' <> OLD.body - 'contactId')
      OR NEW.kind = 'notes' AND NOT NEW.removed AND NEW.body <> OLD.body) THEN
      RAISE EXCEPTION 'only its author may change that' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.kind = 'members' AND TG_OP = 'UPDATE' AND NEW.body->>'role' IS DISTINCT FROM OLD.body->>'role' THEN
      RAISE EXCEPTION 'a role is set by a manager' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.removed THEN
    -- Removing really removes: only the ID and whose it was are kept here.
    NEW.owner_id := OLD.owner_id; NEW.contact_id := OLD.contact_id;
    NEW.body := CASE WHEN OLD.kind = 'bookings' THEN jsonb_build_object('memberIds', OLD.body->'memberIds') ELSE '{}'::jsonb END;
  ELSE
    NEW.owner_id := CASE WHEN NEW.kind IN ('contacts', 'threads', 'deals', 'tasks', 'manual') THEN NEW.body->>'ownerId' END;
    NEW.contact_id := CASE WHEN NEW.kind IN ('threads', 'deals', 'tasks', 'notes', 'objects', 'bookings', 'manual', 'clicks', 'chats') THEN NEW.body->>'contactId' END;
    IF NEW.kind = 'messages' THEN
      SELECT t.contact_id INTO NEW.contact_id FROM public.crm_records t
       WHERE t.tenant_id = NEW.tenant_id AND t.kind = 'threads' AND t.id = NEW.body->>'threadId' AND NOT t.removed;
      IF NEW.contact_id IS NULL THEN
        RAISE EXCEPTION 'a message needs its conversation' USING ERRCODE = 'foreign_key_violation';
      END IF;
    END IF;
  END IF;
  SELECT s.version INTO NEW.version FROM public.crm_state s WHERE s.tenant_id = NEW.tenant_id;
  NEW.version := coalesce(NEW.version, 0);
  NEW.updated_by := coalesce(public.aion_crm_principal(), session_user);
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
CREATE FUNCTION aion_auth.crm_record_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  INSERT INTO aion_auth.crm_history (tenant_id, kind, record_id, contact_id, revision, removed, record, principal_id, db_login)
  VALUES (NEW.tenant_id, NEW.kind, NEW.id, CASE WHEN NEW.kind = 'contacts' THEN NEW.id ELSE NEW.contact_id END, NEW.revision, NEW.removed, NEW.body, NEW.updated_by, session_user);
  RETURN NULL;
END
$fn$;
-- History never changes, except that a person's details can be blanked for good.
CREATE FUNCTION aion_auth.crm_history_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.record IS NOT NULL AND NEW.record IS NULL
     AND to_jsonb(NEW) - ARRAY['record', 'erased_at', 'erased_by'] = to_jsonb(OLD) - ARRAY['record', 'erased_at', 'erased_by'] THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'CRM history is append-only' USING ERRCODE = 'insufficient_privilege';
END
$fn$;
CREATE FUNCTION aion_auth.crm_history_keep() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'CRM history is append-only' USING ERRCODE = 'insufficient_privilege';
END
$fn$;
CREATE TRIGGER crm_before_write BEFORE INSERT OR UPDATE ON crm_records FOR EACH ROW EXECUTE FUNCTION aion_auth.crm_before_write();
CREATE TRIGGER crm_record_history AFTER INSERT OR UPDATE ON crm_records FOR EACH ROW EXECUTE FUNCTION aion_auth.crm_record_history();
CREATE TRIGGER crm_history_guard BEFORE UPDATE ON aion_auth.crm_history FOR EACH ROW EXECUTE FUNCTION aion_auth.crm_history_guard();
CREATE TRIGGER crm_history_keep BEFORE DELETE OR TRUNCATE ON aion_auth.crm_history FOR EACH STATEMENT EXECUTE FUNCTION aion_auth.crm_history_keep();

-- For someone who asks to be forgotten. Remove the contact in the app first.
CREATE FUNCTION aion_auth.crm_erase_contact(tenant text, contact text, by_whom text) RETURNS bigint
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE n bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.crm_records WHERE tenant_id = tenant AND kind = 'contacts' AND id = contact AND removed) THEN
    RAISE EXCEPTION 'remove this contact in the CRM first' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE aion_auth.crm_history SET record = NULL, erased_at = clock_timestamp(), erased_by = by_whom
   WHERE tenant_id = tenant AND contact_id = contact AND record IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;
REVOKE ALL ON FUNCTION aion_auth.crm_erase_contact(text, text, text) FROM PUBLIC;

-- `(SELECT ...)` makes PostgreSQL ask once per statement, not once per row.
DO $do$
DECLARE
  here text := 'tenant_id = (SELECT public.aion_request_tenant_id())';
  sees text := $see$(SELECT public.aion_crm_can('read'))
    AND (kind <> 'deals' OR (SELECT public.aion_crm_can('deals')))
    AND (kind NOT IN ('threads', 'messages') OR (SELECT public.aion_crm_can('messages')))
    AND (kind IN ('settings', 'members', 'pipelines', 'fieldDefs', 'values', 'objectTypes', 'rules', 'calendars', 'companies', 'lists', 'runs', 'snippets', 'links', 'rooms', 'chats')
      OR (SELECT public.aion_crm_can('all'))
      OR owner_id = (SELECT public.aion_crm_member())
      OR contact_id IN (SELECT public.aion_crm_mine())
      OR kind = 'contacts' AND id IN (SELECT public.aion_crm_mine())
      OR kind = 'bookings' AND body->'memberIds' ? (SELECT public.aion_crm_member()))$see$;
  changes text := $chg$(SELECT public.aion_crm_can('edit'))
    AND (kind NOT IN ('settings', 'members', 'pipelines', 'fieldDefs', 'values', 'objectTypes', 'rules', 'calendars')
      OR (SELECT public.aion_crm_can('manage'))
      OR kind = 'members' AND id = (SELECT public.aion_crm_member()) AND NOT removed)$chg$;
BEGIN
  ALTER TABLE public.crm_state ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.crm_records ENABLE ROW LEVEL SECURITY;
  EXECUTE format('CREATE POLICY crm_state_read ON public.crm_state FOR SELECT USING (%s AND (SELECT public.aion_crm_can(''read'')))', here);
  EXECUTE format('CREATE POLICY crm_state_insert ON public.crm_state FOR INSERT WITH CHECK (%s AND (SELECT public.aion_crm_can(''edit'')))', here);
  EXECUTE format('CREATE POLICY crm_state_update ON public.crm_state FOR UPDATE USING (%1$s AND (SELECT public.aion_crm_can(''edit''))) WITH CHECK (%1$s AND (SELECT public.aion_crm_can(''edit'')))', here);
  EXECUTE format('CREATE POLICY crm_records_read ON public.crm_records FOR SELECT USING (%s AND %s)', here, sees);
  -- A new contact's own row isn't in aion_crm_mine() yet, so its owner is checked directly.
  EXECUTE format('CREATE POLICY crm_records_insert ON public.crm_records FOR INSERT WITH CHECK (%s AND %s AND %s)', here, sees, changes);
  EXECUTE format('CREATE POLICY crm_records_update ON public.crm_records FOR UPDATE USING (%1$s AND %2$s AND %3$s) WITH CHECK (%1$s AND %2$s AND %3$s)', here, sees, changes);
  REVOKE ALL ON TABLE public.crm_state, public.crm_records FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
    REVOKE ALL ON TABLE public.crm_state, public.crm_records, aion_auth.crm_members, aion_auth.crm_history FROM aion_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.crm_state, public.crm_records TO aion_app;
  END IF;
END
$do$;

COMMENT ON TABLE aion_auth.crm_members IS 'Admin-managed: who may see and change CRM records, and how much of them.';
COMMENT ON TABLE aion_auth.crm_history IS 'Append-only record of every revision; admin evidence only. crm_erase_contact blanks one person.';
