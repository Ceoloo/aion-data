-- Sentinel identity follow-up: a sign-in binding must not change without a new
-- version and a durable record. 0015 left version/changed_by/updated_at to the
-- caller, so access could be revoked and later restored under the same version,
-- which would revive anything pinned to that version (for example a session).
-- Same rules as connector bindings (0022). 0021 stays reserved for the separate
-- operator-session candidate. No app grant, no new write path, and no change to
-- which identities are admitted.

CREATE TABLE aion_auth.principal_binding_history (
  history_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation    text NOT NULL CHECK (operation IN ('baseline', 'insert', 'update', 'delete')),
  issuer       text NOT NULL,
  subject      text NOT NULL,
  client_id    text NOT NULL,
  principal_id text NOT NULL,
  actor_id     text NOT NULL,
  kind         text NOT NULL,
  tenant_ids   text[] NOT NULL,
  roles        text[] NOT NULL,
  status       text NOT NULL,
  expires_at   timestamptz,
  version      integer NOT NULL,
  -- Who the writer says they are, and the login PostgreSQL actually saw.
  changed_by   text NOT NULL,
  db_login     text NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- One row per version; a delete is recorded beside the last version it removed.
-- The integer maximum is exempt: see the exhausted case in the write trigger.
CREATE UNIQUE INDEX principal_binding_history_version_idx
  ON aion_auth.principal_binding_history (issuer, subject, client_id, version)
  WHERE operation <> 'delete' AND version < 2147483647;

CREATE FUNCTION aion_auth.principal_binding_before_write()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE last_version integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The database assigns versions; a caller-supplied one is ignored. A deleted
    -- and re-created binding must never reuse an earlier version.
    SELECT max(h.version) INTO last_version FROM aion_auth.principal_binding_history h
     WHERE h.issuer = NEW.issuer AND h.subject = NEW.subject AND h.client_id = NEW.client_id;
    IF last_version = 2147483647 THEN
      RAISE EXCEPTION 'principal binding versions are exhausted for this sign-in'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.version := coalesce(last_version, 0) + 1;
    -- Editor rule from 0022: aion.changed_by, else a new name, else the login.
    NEW.changed_by := aion_auth.connector_binding_editor(NULL, NEW.changed_by);
    RETURN NEW;
  END IF;

  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW; -- nothing changed; the after trigger records nothing
  END IF;
  -- The external sign-in and its provenance are fixed. Principal, actor, kind,
  -- tenants and roles may still be corrected in place, under a new version.
  IF (NEW.issuer, NEW.subject, NEW.client_id, NEW.provisioned_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.issuer, OLD.subject, OLD.client_id, OLD.provisioned_by, OLD.created_at) THEN
    RAISE EXCEPTION 'principal binding sign-in is immutable; revoke it and create another'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.version = 2147483647 THEN
    -- Exhausted (only possible for a row older than 0024). Shutting it off must
    -- still work, so keep the version; it can never be active again.
    IF NEW.status = 'active' OR NEW.version <> OLD.version THEN
      RAISE EXCEPTION 'principal binding versions are exhausted; it can only be disabled or revoked'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.version NOT IN (OLD.version, OLD.version + 1) THEN
    RAISE EXCEPTION 'principal binding version must advance by one from %', OLD.version
      USING ERRCODE = 'check_violation';
  ELSE
    NEW.version := OLD.version + 1;
  END IF;
  NEW.changed_by := aion_auth.connector_binding_editor(OLD.changed_by, NEW.changed_by);
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$fn$;

CREATE FUNCTION aion_auth.principal_binding_record()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE r aion_auth.principal_bindings; editor text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    r := OLD;
    editor := aion_auth.connector_binding_editor(NULL, NULL);
  ELSE
    r := NEW;
    editor := NEW.changed_by;
  END IF;
  INSERT INTO aion_auth.principal_binding_history
    (operation, issuer, subject, client_id, principal_id, actor_id, kind, tenant_ids, roles,
     status, expires_at, version, changed_by, db_login)
  VALUES (lower(TG_OP), r.issuer, r.subject, r.client_id, r.principal_id, r.actor_id, r.kind,
     r.tenant_ids, r.roles, r.status, r.expires_at, r.version, editor, session_user);
  RETURN NULL;
END
$fn$;

CREATE FUNCTION aion_auth.principal_binding_history_locked()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'principal binding history is append-only' USING ERRCODE = 'insufficient_privilege';
END
$fn$;

-- Block writers until triggers exist, so no change falls between baseline and
-- enforcement. Sign-in lookups continue.
LOCK TABLE aion_auth.principal_bindings IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO aion_auth.principal_binding_history
  (operation, issuer, subject, client_id, principal_id, actor_id, kind, tenant_ids, roles,
   status, expires_at, version, changed_by, db_login)
SELECT 'baseline', issuer, subject, client_id, principal_id, actor_id, kind, tenant_ids, roles,
       status, expires_at, version, changed_by, session_user
  FROM aion_auth.principal_bindings;

CREATE TRIGGER principal_binding_before_write
  BEFORE INSERT OR UPDATE ON aion_auth.principal_bindings
  FOR EACH ROW EXECUTE FUNCTION aion_auth.principal_binding_before_write();
CREATE TRIGGER principal_binding_record
  AFTER INSERT OR UPDATE OR DELETE ON aion_auth.principal_bindings
  FOR EACH ROW EXECUTE FUNCTION aion_auth.principal_binding_record();
CREATE TRIGGER principal_binding_history_locked
  BEFORE UPDATE OR DELETE OR TRUNCATE ON aion_auth.principal_binding_history
  FOR EACH STATEMENT EXECUTE FUNCTION aion_auth.principal_binding_history_locked();

-- Admin evidence only: the app has no access, and RLS without a policy denies
-- any non-owner even if a broad grant is added later.
ALTER TABLE aion_auth.principal_binding_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE aion_auth.principal_binding_history FROM PUBLIC;
REVOKE ALL ON FUNCTION aion_auth.principal_binding_before_write(),
  aion_auth.principal_binding_record(), aion_auth.principal_binding_history_locked() FROM PUBLIC;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
    EXECUTE 'REVOKE ALL ON TABLE aion_auth.principal_binding_history FROM aion_app';
  END IF;
END;
$do$;

COMMENT ON TABLE aion_auth.principal_binding_history IS
  'Append-only record of every sign-in binding version; admin evidence, not an identity source.';
