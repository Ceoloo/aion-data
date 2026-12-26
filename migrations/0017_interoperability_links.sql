-- UIF-001: immutable external work references to canonical executions.
-- 0016 is reserved by the separate Sentinel audit candidate (PR #29).
-- No payloads, credentials, status copies, execution grants, or dispatch.
-- The composite FK pins the tenant and run to the *same* execution.
ALTER TABLE executions ADD CONSTRAINT executions_interop_scope_key
  UNIQUE (tenant_id, run_id, execution_id);

CREATE TABLE interoperability_links (
  tenant_id       text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source          text NOT NULL CHECK (source IN ('paperclip', 'forge', 'herdr', 'action-engine', 'agent-os')),
  source_instance text NOT NULL CHECK (source_instance ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  external_ref    text NOT NULL CHECK (external_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  run_id          text NOT NULL,
  execution_id    text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, source, source_instance, external_ref),
  FOREIGN KEY (tenant_id, run_id, execution_id)
    REFERENCES executions (tenant_id, run_id, execution_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE INDEX interoperability_links_execution_idx
  ON interoperability_links (tenant_id, execution_id, source, source_instance, external_ref);

-- Only insert/read policies. Even broad app DML grants cannot update or
-- delete existing links through RLS. Unset context sees no rows.
ALTER TABLE interoperability_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE interoperability_links FORCE ROW LEVEL SECURITY;
CREATE POLICY interoperability_links_read ON interoperability_links FOR SELECT
  USING (tenant_id = aion_request_tenant_id());
CREATE POLICY interoperability_links_insert ON interoperability_links FOR INSERT
  WITH CHECK (tenant_id = aion_request_tenant_id());

REVOKE ALL ON TABLE interoperability_links FROM PUBLIC;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
    EXECUTE 'REVOKE ALL ON TABLE interoperability_links FROM aion_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE interoperability_links TO aion_app';
  END IF;
END;
$do$;

COMMENT ON TABLE interoperability_links IS
  'Immutable external reference to canonical AION execution, tenant-scoped; never authority or dispatch state.';
