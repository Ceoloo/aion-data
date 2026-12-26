-- Forge audit evidence must accept every principal the identity registry can
-- issue. 0015 allows '/' and leading punctuation (for example service/forge);
-- 0016 used a narrower pattern, so those principals' events were refused.
-- Same pattern as aion_auth.principal_bindings.principal_id. This only widens
-- the accepted set, so existing rows remain valid. 0016 keeps its checksum.
-- 0021 and 0022 are reserved for separate candidates.
ALTER TABLE public.forge_audit_events
  DROP CONSTRAINT forge_audit_events_principal_id_check,
  ADD CONSTRAINT forge_audit_events_principal_id_check
    CHECK (principal_id ~ '^[A-Za-z0-9._:/-]{1,128}$');
