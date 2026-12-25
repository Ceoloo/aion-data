-- Private candidate: authenticated operator browser-session control metadata and
-- encrypted envelopes. No identity provisioning, grants, execution or agent state.
-- Dedicated trusted broker role must be separately created by the provisioner.
-- No aion_app or public data-plane access; canonical identity stays in aion_auth.
CREATE SCHEMA aion_operator_auth;
REVOKE ALL ON SCHEMA aion_operator_auth FROM PUBLIC;

CREATE TABLE aion_operator_auth.flows (
 tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
 issuer text NOT NULL CHECK (issuer ~ '^https://[^[:space:]]+/realms/[A-Za-z0-9_-]+$' AND length(issuer)<=512),
 client_id text NOT NULL CHECK (client_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
 redirect_uri text NOT NULL CHECK (redirect_uri ~ '^https://[^[:space:]]+/auth/oidc/callback$' AND length(redirect_uri)<=512),
 state_hash text NOT NULL CHECK (state_hash ~ '^[a-f0-9]{64}$'),
 browser_hash text NOT NULL CHECK (browser_hash ~ '^[a-f0-9]{64}$'),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','committed')),
 created_at_ms bigint NOT NULL CHECK (created_at_ms>0),
 expires_at_ms bigint NOT NULL CHECK (expires_at_ms-created_at_ms=300000),
 key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_-]{1,64}$'),
 iv bytea NOT NULL CHECK (octet_length(iv)=12),
 tag bytea NOT NULL CHECK (octet_length(tag)=16),
 ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 512),
 PRIMARY KEY (tenant_id,issuer,client_id,redirect_uri,state_hash),
 UNIQUE (tenant_id,issuer,client_id,redirect_uri,browser_hash)
);
CREATE TABLE aion_operator_auth.token_vault (
 tenant_id text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
 issuer text NOT NULL CHECK (issuer ~ '^https://[^[:space:]]+/realms/[A-Za-z0-9_-]+$' AND length(issuer)<=512),
 client_id text NOT NULL CHECK (client_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
 redirect_uri text NOT NULL CHECK (redirect_uri ~ '^https://[^[:space:]]+/auth/oidc/callback$' AND length(redirect_uri)<=512),
 ref_hash text NOT NULL CHECK (ref_hash ~ '^[a-f0-9]{64}$'),
 token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
 expires_at_ms bigint NOT NULL CHECK (expires_at_ms>0),
 key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_-]{1,64}$'),
 iv bytea NOT NULL CHECK (octet_length(iv)=12),
 tag bytea NOT NULL CHECK (octet_length(tag)=16),
 ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 16384),
 PRIMARY KEY (tenant_id,issuer,client_id,redirect_uri,ref_hash)
);
CREATE TABLE aion_operator_auth.sessions (
 tenant_id text NOT NULL,
 issuer text NOT NULL,
 client_id text NOT NULL,
 redirect_uri text NOT NULL,
 session_hash text NOT NULL CHECK (session_hash ~ '^[a-f0-9]{64}$'),
 flow_state_hash text NOT NULL CHECK (flow_state_hash ~ '^[a-f0-9]{64}$'),
 subject text NOT NULL CHECK (subject ~ '^[A-Za-z0-9._:/-]{1,128}$'),
 principal_id text NOT NULL CHECK (principal_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
 actor_id text NOT NULL CHECK (actor_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
 binding_version integer NOT NULL CHECK (binding_version>0),
 token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
 vault_ref text NOT NULL CHECK (vault_ref ~ '^[A-Za-z0-9_-]{43}$'),
 vault_ref_hash text NOT NULL CHECK (vault_ref_hash ~ '^[a-f0-9]{64}$'),
 created_at_ms bigint NOT NULL CHECK (created_at_ms>0),
 expires_at_ms bigint NOT NULL CHECK (expires_at_ms>created_at_ms AND expires_at_ms-created_at_ms<=900000),
 PRIMARY KEY (tenant_id,issuer,client_id,redirect_uri,session_hash),
 UNIQUE (tenant_id,issuer,client_id,redirect_uri,flow_state_hash),
 UNIQUE (tenant_id,issuer,client_id,redirect_uri,vault_ref_hash),
 FOREIGN KEY (tenant_id,issuer,client_id,redirect_uri,flow_state_hash)
 REFERENCES aion_operator_auth.flows(tenant_id,issuer,client_id,redirect_uri,state_hash) ON DELETE CASCADE
);
CREATE INDEX operator_flows_expiry ON aion_operator_auth.flows(tenant_id,issuer,client_id,redirect_uri,expires_at_ms);
CREATE INDEX operator_sessions_expiry ON aion_operator_auth.sessions(tenant_id,issuer,client_id,redirect_uri,expires_at_ms);
CREATE INDEX operator_vault_expiry ON aion_operator_auth.token_vault(tenant_id,issuer,client_id,redirect_uri,expires_at_ms);

-- The only authorization-related lookup is an exact, current canonical binding
-- check in the existing Sentinel registry; no grant/identity writes. This
-- function returns version only, never a token, list of identities, or authority.
-- Role and tenant match existing Runtime's disposable invoke-only operator check.
CREATE FUNCTION aion_operator_auth.current_binding_version(i text,s text,c text,t text,p text,a text)
RETURNS integer LANGUAGE sql SECURITY DEFINER VOLATILE SET search_path=pg_catalog AS $$
 SELECT b.version FROM aion_auth.principal_bindings b JOIN public.actors actor ON actor.actor_id=b.actor_id
 WHERE b.issuer=i AND b.subject=s AND b.client_id=c AND b.principal_id=p AND b.actor_id=a
 AND b.kind='operator' AND actor.actor_type='human' AND b.roles=ARRAY['invoke']::text[]
 AND t=ANY(b.tenant_ids) AND b.status='active' AND (b.expires_at IS NULL OR b.expires_at>clock_timestamp())
 AND t=NULLIF(current_setting('aion.tenant_id',true),'')
 AND i=NULLIF(current_setting('aion.operator_issuer',true),'')
 AND c=NULLIF(current_setting('aion.operator_client',true),'');
$$;
REVOKE ALL ON FUNCTION aion_operator_auth.current_binding_version(text,text,text,text,text,text) FROM PUBLIC;

-- FORCE RLS with exact tenant+issuer+client+redirect scoped by a trusted server
-- transaction, never caller selection. Role has no business table permissions.
DO $do$
DECLARE name text;
BEGIN
 FOR name IN SELECT unnest(ARRAY['flows','sessions','token_vault']) LOOP
  EXECUTE format('ALTER TABLE aion_operator_auth.%I ENABLE ROW LEVEL SECURITY',name);
  EXECUTE format('ALTER TABLE aion_operator_auth.%I FORCE ROW LEVEL SECURITY',name);
  EXECUTE format($policy$CREATE POLICY broker_exact_scope ON aion_operator_auth.%I
    USING (tenant_id=NULLIF(current_setting('aion.tenant_id',true),'') AND issuer=current_setting('aion.operator_issuer',true)
      AND client_id=current_setting('aion.operator_client',true) AND redirect_uri=current_setting('aion.operator_redirect',true))
    WITH CHECK (tenant_id=NULLIF(current_setting('aion.tenant_id',true),'') AND issuer=current_setting('aion.operator_issuer',true)
      AND client_id=current_setting('aion.operator_client',true) AND redirect_uri=current_setting('aion.operator_redirect',true))$policy$,name);
  EXECUTE format('REVOKE ALL ON TABLE aion_operator_auth.%I FROM PUBLIC',name);
 END LOOP;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='aion_app') THEN
  EXECUTE 'REVOKE ALL ON SCHEMA aion_operator_auth FROM aion_app';
  EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA aion_operator_auth FROM aion_app';
  EXECUTE 'REVOKE ALL ON ALL FUNCTIONS IN SCHEMA aion_operator_auth FROM aion_app';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='aion_operator_broker') THEN
  EXECUTE 'GRANT USAGE ON SCHEMA aion_operator_auth TO aion_operator_broker';
  EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA aion_operator_auth FROM aion_operator_broker';
  EXECUTE 'GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA aion_operator_auth TO aion_operator_broker';
  EXECUTE 'GRANT EXECUTE ON FUNCTION aion_operator_auth.current_binding_version(text,text,text,text,text,text) TO aion_operator_broker';
 END IF;
END;
$do$;
COMMENT ON SCHEMA aion_operator_auth IS 'Private unmounted operator session candidate; not an identity or authorization registry.';
