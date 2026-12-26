-- UIF-002 follow-up: a connector binding must not change without a new version
-- and a durable record. 0018 left version/changed_by/updated_at to the caller,
-- so an admin could widen capabilities under the old version, and 0019 would
-- accept a receipt for the new power against that old version.
-- 0021 stays reserved for the separate operator-session candidate.
-- Database-enforced for every writer. No app grant, no new write path, and no
-- change to which bindings are admitted.

CREATE TABLE aion_auth.connector_binding_history (
  history_id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation       text NOT NULL CHECK (operation IN ('baseline', 'insert', 'update', 'delete')),
  tenant_id       text NOT NULL,
  source          text NOT NULL,
  source_instance text NOT NULL,
  principal_id    text NOT NULL,
  actor_id        text NOT NULL,
  principal_kind  text NOT NULL,
  permissions     text[] NOT NULL,
  capabilities    text[] NOT NULL,
  status          text NOT NULL,
  expires_at      timestamptz NOT NULL,
  version         integer NOT NULL,
  -- Who the writer says they are, and the login PostgreSQL actually saw.
  changed_by      text NOT NULL,
  db_login        text NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- One row per version; a delete is recorded beside the last version it removed.
-- The integer maximum is exempt: see the exhausted case in the write trigger.
CREATE UNIQUE INDEX connector_binding_history_version_idx
  ON aion_auth.connector_binding_history (tenant_id, source, source_instance, principal_id, version)
  WHERE operation <> 'delete' AND version < 2147483647;

-- The name for this change: SET LOCAL aion.changed_by, else a changed_by the
-- writer altered in this statement, else the database login. Never the previous
-- editor's name, and never a reason to refuse an urgent revocation.
CREATE FUNCTION aion_auth.connector_binding_editor(old_name text, new_name text)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT left(coalesce(
    nullif(btrim(current_setting('aion.changed_by', true)), ''),
    CASE WHEN new_name IS DISTINCT FROM old_name THEN new_name END,
    'db:' || session_user), 128)
$fn$;

CREATE FUNCTION aion_auth.connector_binding_before_write()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE last_version integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The database assigns versions; a caller-supplied one is ignored. A deleted
    -- and re-created binding must never reuse an earlier version.
    SELECT max(h.version) INTO last_version FROM aion_auth.connector_binding_history h
     WHERE h.tenant_id = NEW.tenant_id AND h.source = NEW.source
       AND h.source_instance = NEW.source_instance AND h.principal_id = NEW.principal_id;
    IF last_version = 2147483647 THEN
      RAISE EXCEPTION 'connector binding versions are exhausted; use another source instance or principal'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.version := coalesce(last_version, 0) + 1;
    NEW.changed_by := aion_auth.connector_binding_editor(NULL, NEW.changed_by);
    RETURN NEW;
  END IF;

  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW; -- nothing changed; the after trigger records nothing
  END IF;
  IF (NEW.tenant_id, NEW.source, NEW.source_instance, NEW.principal_id, NEW.actor_id,
      NEW.principal_kind, NEW.provisioned_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.source, OLD.source_instance, OLD.principal_id, OLD.actor_id,
      OLD.principal_kind, OLD.provisioned_by, OLD.created_at) THEN
    RAISE EXCEPTION 'connector binding identity is immutable; revoke it and create another'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.version = 2147483647 THEN
    -- Exhausted (only possible for a row older than 0022). Shutting it off must
    -- still work, so keep the version; it can never be active again, so no two
    -- active grants ever share a version.
    IF NEW.status = 'active' OR NEW.version <> OLD.version THEN
      RAISE EXCEPTION 'connector binding versions are exhausted; it can only be disabled or revoked'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.version NOT IN (OLD.version, OLD.version + 1) THEN
    RAISE EXCEPTION 'connector binding version must advance by one from %', OLD.version
      USING ERRCODE = 'check_violation';
  ELSE
    NEW.version := OLD.version + 1;
  END IF;
  NEW.changed_by := aion_auth.connector_binding_editor(OLD.changed_by, NEW.changed_by);
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$fn$;

CREATE FUNCTION aion_auth.connector_binding_record()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE r aion_auth.connector_bindings; editor text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    r := OLD;
    editor := aion_auth.connector_binding_editor(NULL, NULL);
  ELSE
    r := NEW;
    editor := NEW.changed_by;
  END IF;
  INSERT INTO aion_auth.connector_binding_history
    (operation, tenant_id, source, source_instance, principal_id, actor_id, principal_kind,
     permissions, capabilities, status, expires_at, version, changed_by, db_login)
  VALUES (lower(TG_OP), r.tenant_id, r.source, r.source_instance, r.principal_id, r.actor_id,
     r.principal_kind, r.permissions, r.capabilities, r.status, r.expires_at, r.version,
     editor, session_user);
  RETURN NULL;
END
$fn$;

CREATE FUNCTION aion_auth.connector_binding_history_locked()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'connector binding history is append-only' USING ERRCODE = 'insufficient_privilege';
END
$fn$;

-- Block writers until triggers exist, so no change falls between baseline and
-- enforcement. Readers continue. Bindings are few, so the lock is brief.
LOCK TABLE aion_auth.connector_bindings IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO aion_auth.connector_binding_history
  (operation, tenant_id, source, source_instance, principal_id, actor_id, principal_kind,
   permissions, capabilities, status, expires_at, version, changed_by, db_login)
SELECT 'baseline', tenant_id, source, source_instance, principal_id, actor_id, principal_kind,
       permissions, capabilities, status, expires_at, version, changed_by, session_user
  FROM aion_auth.connector_bindings;

CREATE TRIGGER connector_binding_before_write
  BEFORE INSERT OR UPDATE ON aion_auth.connector_bindings
  FOR EACH ROW EXECUTE FUNCTION aion_auth.connector_binding_before_write();
CREATE TRIGGER connector_binding_record
  AFTER INSERT OR UPDATE OR DELETE ON aion_auth.connector_bindings
  FOR EACH ROW EXECUTE FUNCTION aion_auth.connector_binding_record();
CREATE TRIGGER connector_binding_history_locked
  BEFORE UPDATE OR DELETE OR TRUNCATE ON aion_auth.connector_binding_history
  FOR EACH STATEMENT EXECUTE FUNCTION aion_auth.connector_binding_history_locked();

-- Admin evidence only: the app has no access, and RLS without a policy denies
-- any non-owner even if a broad grant is added later.
ALTER TABLE aion_auth.connector_binding_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE aion_auth.connector_binding_history FROM PUBLIC;
REVOKE ALL ON FUNCTION aion_auth.connector_binding_editor(text, text),
  aion_auth.connector_binding_before_write(), aion_auth.connector_binding_record(),
  aion_auth.connector_binding_history_locked() FROM PUBLIC;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
    EXECUTE 'REVOKE ALL ON TABLE aion_auth.connector_binding_history FROM aion_app';
  END IF;
END;
$do$;

COMMENT ON TABLE aion_auth.connector_binding_history IS
  'Append-only record of every connector binding version; admin evidence, not an authorization source.';
