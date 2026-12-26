-- UIF-003: immutable, inert intake receipt. No job, command, execution or
-- approval is created here. No raw task content, credentials or provider calls.
CREATE TABLE connector_intent_receipts (
  tenant_id       text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  source          text NOT NULL CHECK (source IN ('paperclip', 'forge', 'herdr', 'action-engine', 'agent-os')),
  source_instance text NOT NULL CHECK (source_instance ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  external_ref    text NOT NULL CHECK (external_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  principal_id    text NOT NULL,
  actor_id        text NOT NULL REFERENCES actors(actor_id) ON DELETE RESTRICT,
  principal_kind  text NOT NULL CHECK (principal_kind IN ('service', 'agent-worker')),
  binding_version integer NOT NULL CHECK (binding_version > 0),
  capability      text NOT NULL CHECK (length(capability) <= 128 AND capability ~ '^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$'),
  request_id      text NOT NULL UNIQUE CHECK (request_id ~ '^req_[A-Za-z0-9._:-]{1,124}$'),
  state           text NOT NULL DEFAULT 'received' CHECK (state = 'received'),
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, source, source_instance, external_ref),
  FOREIGN KEY (tenant_id, source, source_instance, principal_id)
    REFERENCES aion_auth.connector_bindings (tenant_id, source, source_instance, principal_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE INDEX connector_receipts_actor_idx ON connector_intent_receipts (actor_id);
ALTER TABLE connector_intent_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_intent_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY connector_receipts_read ON connector_intent_receipts FOR SELECT
  USING (tenant_id = public.aion_request_tenant_id());
-- Recheck active binding and exact version/capability at DB insertion as
-- defense in depth. A receipt is NOT authorization to dispatch; concurrent
-- revocation after this statement cannot be solved by a stored receipt.
CREATE POLICY connector_receipts_insert ON connector_intent_receipts FOR INSERT
  WITH CHECK (tenant_id = public.aion_request_tenant_id() AND EXISTS (
    SELECT 1 FROM aion_auth.connector_bindings b
    WHERE b.tenant_id = connector_intent_receipts.tenant_id
      AND b.source = connector_intent_receipts.source
      AND b.source_instance = connector_intent_receipts.source_instance
      AND b.principal_id = connector_intent_receipts.principal_id
      AND b.actor_id = connector_intent_receipts.actor_id
      AND b.principal_kind = connector_intent_receipts.principal_kind
      AND b.version = connector_intent_receipts.binding_version
      AND b.status = 'active' AND b.expires_at > clock_timestamp()
      AND 'intent.submit' = ANY(b.permissions)
      AND connector_intent_receipts.capability = ANY(b.capabilities)
  ));
REVOKE ALL ON TABLE connector_intent_receipts FROM PUBLIC;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
    EXECUTE 'REVOKE ALL ON TABLE connector_intent_receipts FROM aion_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE connector_intent_receipts TO aion_app';
  END IF;
END;
$do$;
COMMENT ON TABLE connector_intent_receipts IS 'Inert immutable connector intake receipts; not a dispatch queue or execution ledger.';
