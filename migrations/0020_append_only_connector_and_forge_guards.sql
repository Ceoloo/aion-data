-- Preserve 0016--0019 checksums. Enforce append-only audit even if a host
-- later misconfigures broad public-table grants; Runtime's grant script still
-- must explicitly preserve ACLs after migration on every supported image.
DROP POLICY forge_audit_events_tenant_policy ON public.forge_audit_events;
CREATE POLICY forge_audit_events_read ON public.forge_audit_events FOR SELECT
  USING (tenant_id = public.aion_request_tenant_id());
CREATE POLICY forge_audit_events_insert ON public.forge_audit_events FOR INSERT
  WITH CHECK (tenant_id = public.aion_request_tenant_id());

REVOKE ALL ON TABLE public.forge_audit_events, public.interoperability_links,
  public.connector_intent_receipts FROM PUBLIC;
REVOKE ALL ON SCHEMA aion_auth FROM PUBLIC;
REVOKE ALL ON TABLE aion_auth.principal_bindings, aion_auth.connector_bindings FROM PUBLIC;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.forge_audit_events, public.interoperability_links, public.connector_intent_receipts FROM aion_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE public.forge_audit_events, public.interoperability_links, public.connector_intent_receipts TO aion_app';
    EXECUTE 'REVOKE ALL ON SCHEMA aion_auth FROM aion_app';
    EXECUTE 'GRANT USAGE ON SCHEMA aion_auth TO aion_app';
    EXECUTE 'REVOKE ALL ON TABLE aion_auth.principal_bindings, aion_auth.connector_bindings FROM aion_app';
    EXECUTE 'GRANT SELECT ON TABLE aion_auth.principal_bindings, aion_auth.connector_bindings TO aion_app';
  END IF;
END;
$do$;
