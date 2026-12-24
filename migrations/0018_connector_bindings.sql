-- UIF-002: post-auth connector admission bindings. This is NOT an identity
-- provider, execution grant, credential store, or satellite-managed table.
-- 0016 remains reserved for the separate Forge audit candidate; 0017 is UIF-001.
CREATE TABLE aion_auth.connector_bindings (
  tenant_id       text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source          text NOT NULL CHECK (source IN ('paperclip', 'forge', 'herdr', 'action-engine', 'agent-os')),
  source_instance text NOT NULL CHECK (source_instance ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  principal_id    text NOT NULL CHECK (principal_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  actor_id        text NOT NULL REFERENCES public.actors(actor_id) ON DELETE RESTRICT,
  principal_kind  text NOT NULL CHECK (principal_kind IN ('service', 'agent-worker')),
  permissions     text[] NOT NULL CHECK (
    cardinality(permissions) BETWEEN 1 AND 2 AND
    permissions <@ ARRAY['reference.read', 'intent.submit']::text[] AND
    array_position(permissions, NULL) IS NULL AND
    (cardinality(permissions) = 1 OR permissions[1] <> permissions[2])
  ),
  capabilities    text[] NOT NULL DEFAULT '{}' CHECK (
    cardinality(capabilities) <= 64 AND array_position(capabilities, NULL) IS NULL
  ),
  status          text NOT NULL DEFAULT 'disabled' CHECK (status IN ('active', 'disabled', 'revoked')),
  expires_at      timestamptz NOT NULL CHECK (isfinite(expires_at)),
  version         integer NOT NULL DEFAULT 1 CHECK (version > 0),
  provisioned_by  text NOT NULL CHECK (length(provisioned_by) BETWEEN 1 AND 128),
  changed_by      text NOT NULL CHECK (length(changed_by) BETWEEN 1 AND 128),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source, source_instance, principal_id),
  CHECK (('intent.submit' = ANY(permissions)) = (cardinality(capabilities) > 0))
);
CREATE INDEX connector_bindings_actor_idx ON aion_auth.connector_bindings (actor_id);

-- Post-auth lookup, unlike principal_bindings: require the trusted request
-- tenant. The table owner is the separate provisioner; normal app roles are
-- subject to RLS and never granted mutation/TRUNCATE privileges.
ALTER TABLE aion_auth.connector_bindings ENABLE ROW LEVEL SECURITY;
CREATE POLICY connector_bindings_select ON aion_auth.connector_bindings FOR SELECT
  USING (tenant_id = public.aion_request_tenant_id());

REVOKE ALL ON TABLE aion_auth.connector_bindings FROM PUBLIC;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA aion_auth TO aion_app';
    EXECUTE 'REVOKE ALL ON TABLE aion_auth.connector_bindings FROM aion_app';
    EXECUTE 'GRANT SELECT ON TABLE aion_auth.connector_bindings TO aion_app';
  END IF;
END;
$do$;

COMMENT ON TABLE aion_auth.connector_bindings IS
  'Admin-provisioned tenant/source/principal/actor connector admission only; no credentials or execution authority.';
