-- Music Label: shared label records. Records only: nothing here distributes
-- music, signs an agreement or moves money.
--
-- Access is decided by PostgreSQL, not only by the caller:
--   * every row belongs to one tenant (aion_request_tenant_id, 0010);
--   * the request's principal must be an active member of that tenant's label;
--   * agreements and earnings also need `restricted`.
-- Members are added by an administrator with the migration login. The app login
-- cannot read or change the member list; it can only ask about the principal it
-- has set for the current transaction (aion.label_principal).

CREATE TABLE aion_auth.label_members (
  tenant_id    text NOT NULL CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  principal_id text NOT NULL CHECK (principal_id ~ '^[A-Za-z0-9._:/-]{1,128}$'),
  can_edit     boolean NOT NULL DEFAULT false,
  -- May see agreements and earnings (and change them, together with can_edit).
  restricted   boolean NOT NULL DEFAULT false,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  changed_by   text NOT NULL CHECK (length(changed_by) BETWEEN 1 AND 128),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id)
);
ALTER TABLE aion_auth.label_members ENABLE ROW LEVEL SECURITY; -- no policy: owner only
REVOKE ALL ON TABLE aion_auth.label_members FROM PUBLIC;

CREATE FUNCTION public.aion_label_principal() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT nullif(current_setting('aion.label_principal', true), '')
$fn$;

-- What the current principal may do in the current tenant. No tenant, no
-- principal or no active membership means no.
CREATE FUNCTION public.aion_label_can(need text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM aion_auth.label_members m
     WHERE m.tenant_id = public.aion_request_tenant_id()
       AND m.principal_id = public.aion_label_principal()
       AND m.status = 'active'
       AND CASE need
             WHEN 'read' THEN true
             WHEN 'edit' THEN m.can_edit
             WHEN 'restricted' THEN m.restricted
             WHEN 'edit-restricted' THEN m.can_edit AND m.restricted
             ELSE false
           END)
$fn$;

-- One row per label. Every save locks it, so saves happen one at a time and a
-- device can tell whether anything changed.
CREATE TABLE label_state (
  tenant_id        text PRIMARY KEY CHECK (tenant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  version          bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  earnings_version bigint NOT NULL DEFAULT 0 CHECK (earnings_version >= 0)
);

CREATE TABLE label_artists (
  tenant_id  text NOT NULL REFERENCES label_state (tenant_id),
  id         text NOT NULL CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 300),
  genre      text NOT NULL CHECK (length(genre) <= 300),
  location   text NOT NULL CHECK (length(location) <= 300),
  removed    boolean NOT NULL DEFAULT false,
  live       boolean GENERATED ALWAYS AS (NOT removed) STORED,
  revision   integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, id, live)
);
-- Earnings files match artists by name, so a name must mean one artist.
CREATE UNIQUE INDEX label_artists_name_idx ON label_artists (tenant_id, lower(btrim(name))) WHERE NOT removed;

-- `artist_live` is true for a live row and null for a removed one. The foreign
-- key then refuses, at commit, a live record on a removed artist, including one
-- the caller is not allowed to see.
CREATE TABLE label_releases (
  tenant_id    text NOT NULL REFERENCES label_state (tenant_id),
  id           text NOT NULL CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  artist_id    text NOT NULL,
  title        text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 300),
  type         text NOT NULL CHECK (type IN ('Single', 'EP', 'Album', 'Music video', 'Deluxe')),
  release_date date NOT NULL,
  upc          text NOT NULL CHECK (upc ~ '^([0-9]{12,13})?$'),
  state        text NOT NULL CHECK (state IN ('In progress', 'Scheduled', 'Live', 'Archived')),
  tasks        jsonb NOT NULL CHECK (jsonb_typeof(tasks) = 'array' AND jsonb_array_length(tasks) <= 200),
  tracks       jsonb NOT NULL CHECK (jsonb_typeof(tracks) = 'array' AND jsonb_array_length(tracks) <= 200),
  removed      boolean NOT NULL DEFAULT false,
  artist_live  boolean GENERATED ALWAYS AS (CASE WHEN removed THEN NULL ELSE true END) STORED,
  revision     integer NOT NULL DEFAULT 1,
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, artist_id) REFERENCES label_artists (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, artist_id, artist_live) REFERENCES label_artists (tenant_id, id, live) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX label_releases_artist_idx ON label_releases (tenant_id, artist_id);

CREATE TABLE label_agreements (
  tenant_id    text NOT NULL REFERENCES label_state (tenant_id),
  id           text NOT NULL CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  artist_id    text NOT NULL,
  type         text NOT NULL CHECK (type IN ('Exclusive recording', 'Single deal', 'EP deal', '360 deal', 'Distribution', 'Licensing / sync', 'Producer')),
  counterparty text NOT NULL CHECK (length(counterparty) <= 300),
  starts_on    date NOT NULL,
  ends_on      date NOT NULL CHECK (ends_on > starts_on),
  territory    text NOT NULL CHECK (length(territory) <= 300),
  share        numeric(5, 2) NOT NULL CHECK (share BETWEEN 0 AND 100),
  -- Micro-dollars (1,000,000 = $1), within the range JavaScript holds exactly.
  advance      bigint NOT NULL CHECK (advance BETWEEN 0 AND 9007199254740991),
  state        text NOT NULL CHECK (state IN ('Draft', 'Out for signature', 'Signed', 'Ended')),
  removed      boolean NOT NULL DEFAULT false,
  artist_live  boolean GENERATED ALWAYS AS (CASE WHEN removed THEN NULL ELSE true END) STORED,
  revision     integer NOT NULL DEFAULT 1,
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, artist_id) REFERENCES label_artists (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, artist_id, artist_live) REFERENCES label_artists (tenant_id, id, live) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX label_agreements_artist_idx ON label_agreements (tenant_id, artist_id);

-- Imported earnings. A row never changes; it can only be marked removed.
CREATE TABLE label_earnings (
  seq         bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id   text NOT NULL REFERENCES label_state (tenant_id),
  id          text NOT NULL CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  artist_id   text NOT NULL,
  sale_date   date NOT NULL,
  source      text NOT NULL CHECK (length(btrim(source)) BETWEEN 1 AND 300),
  release     text NOT NULL CHECK (length(release) <= 300),
  song        text NOT NULL CHECK (length(song) <= 300),
  amount      bigint NOT NULL CHECK (amount BETWEEN -9007199254740991 AND 9007199254740991),
  streams     bigint CHECK (streams BETWEEN 0 AND 9007199254740991),
  territory   text NOT NULL CHECK (length(territory) <= 300),
  imported_by text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  removed     boolean NOT NULL DEFAULT false,
  removed_by  text,
  removed_at  timestamptz,
  artist_live boolean GENERATED ALWAYS AS (CASE WHEN removed THEN NULL ELSE true END) STORED,
  PRIMARY KEY (tenant_id, id),
  CHECK (removed = (removed_at IS NOT NULL) AND removed = (removed_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, artist_id) REFERENCES label_artists (tenant_id, id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id, artist_id, artist_live) REFERENCES label_artists (tenant_id, id, live) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX label_earnings_page_idx ON label_earnings (tenant_id, seq) WHERE NOT removed;
CREATE INDEX label_earnings_artist_idx ON label_earnings (tenant_id, artist_id);

-- Who changed what, kept where the app login cannot read or write it.
CREATE TABLE aion_auth.label_history (
  history_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text NOT NULL,
  record_kind  text NOT NULL,
  record_id    text NOT NULL,
  revision     integer NOT NULL,
  record       jsonb NOT NULL,
  principal_id text NOT NULL,
  db_login     text NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX label_history_record_idx ON aion_auth.label_history (tenant_id, record_kind, record_id, revision);
ALTER TABLE aion_auth.label_history ENABLE ROW LEVEL SECURITY; -- no policy: owner only
REVOKE ALL ON TABLE aion_auth.label_history FROM PUBLIC;

-- The database, not the caller, decides who made the change and its revision.
CREATE FUNCTION aion_auth.label_before_write() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.revision := 1;
  ELSE
    IF OLD.removed THEN
      RAISE EXCEPTION 'a removed label record is final' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.tenant_id, NEW.id) IS DISTINCT FROM (OLD.tenant_id, OLD.id) THEN
      RAISE EXCEPTION 'label record identity is immutable' USING ERRCODE = 'check_violation';
    END IF;
    NEW.revision := OLD.revision + 1;
  END IF;
  NEW.updated_by := coalesce(public.aion_label_principal(), session_user);
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
CREATE FUNCTION aion_auth.label_record_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  INSERT INTO aion_auth.label_history (tenant_id, record_kind, record_id, revision, record, principal_id, db_login)
  VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id, NEW.revision, to_jsonb(NEW), NEW.updated_by, session_user);
  RETURN NULL;
END
$fn$;
CREATE FUNCTION aion_auth.label_earnings_before_write() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE who text := coalesce(public.aion_label_principal(), session_user);
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.imported_by := who; NEW.imported_at := clock_timestamp();
    NEW.removed := false; NEW.removed_by := NULL; NEW.removed_at := NULL;
    RETURN NEW;
  END IF;
  IF OLD.removed OR NOT NEW.removed THEN
    RAISE EXCEPTION 'earnings can only be marked removed, once' USING ERRCODE = 'check_violation';
  END IF;
  NEW := OLD; -- nothing else about the row may change
  NEW.removed := true; NEW.removed_by := who; NEW.removed_at := clock_timestamp();
  RETURN NEW;
END
$fn$;
CREATE FUNCTION aion_auth.label_history_locked() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION 'label history is append-only' USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER label_before_write BEFORE INSERT OR UPDATE ON label_artists FOR EACH ROW EXECUTE FUNCTION aion_auth.label_before_write();
CREATE TRIGGER label_before_write BEFORE INSERT OR UPDATE ON label_releases FOR EACH ROW EXECUTE FUNCTION aion_auth.label_before_write();
CREATE TRIGGER label_before_write BEFORE INSERT OR UPDATE ON label_agreements FOR EACH ROW EXECUTE FUNCTION aion_auth.label_before_write();
CREATE TRIGGER label_record_history AFTER INSERT OR UPDATE ON label_artists FOR EACH ROW EXECUTE FUNCTION aion_auth.label_record_history('artist');
CREATE TRIGGER label_record_history AFTER INSERT OR UPDATE ON label_releases FOR EACH ROW EXECUTE FUNCTION aion_auth.label_record_history('release');
CREATE TRIGGER label_record_history AFTER INSERT OR UPDATE ON label_agreements FOR EACH ROW EXECUTE FUNCTION aion_auth.label_record_history('agreement');
CREATE TRIGGER label_earnings_before_write BEFORE INSERT OR UPDATE ON label_earnings FOR EACH ROW EXECUTE FUNCTION aion_auth.label_earnings_before_write();
CREATE TRIGGER label_history_locked BEFORE UPDATE OR DELETE OR TRUNCATE ON aion_auth.label_history FOR EACH STATEMENT EXECUTE FUNCTION aion_auth.label_history_locked();

-- `(SELECT ...)` makes PostgreSQL ask once per statement, not once per row.
DO $do$
DECLARE t text; see text; change text;
BEGIN
  FOR t, see, change IN VALUES
    ('label_state', 'read', 'edit'), ('label_artists', 'read', 'edit'), ('label_releases', 'read', 'edit'),
    ('label_agreements', 'restricted', 'edit-restricted'), ('label_earnings', 'restricted', 'edit-restricted')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT USING (tenant_id = (SELECT public.aion_request_tenant_id()) AND (SELECT public.aion_label_can(%L)))', t || '_read', t, see);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT WITH CHECK (tenant_id = (SELECT public.aion_request_tenant_id()) AND (SELECT public.aion_label_can(%L)))', t || '_insert', t, change);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE USING (tenant_id = (SELECT public.aion_request_tenant_id()) AND (SELECT public.aion_label_can(%L))) WITH CHECK (tenant_id = (SELECT public.aion_request_tenant_id()) AND (SELECT public.aion_label_can(%L)))', t || '_update', t, change, change);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM aion_app', t);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO aion_app', t);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aion_app') THEN
    REVOKE ALL ON TABLE aion_auth.label_members, aion_auth.label_history FROM aion_app;
  END IF;
END
$do$;

COMMENT ON TABLE aion_auth.label_members IS 'Admin-managed: who may see and change a label. restricted covers agreements and earnings.';
COMMENT ON TABLE aion_auth.label_history IS 'Append-only record of every artist, release and agreement revision; admin evidence only.';
