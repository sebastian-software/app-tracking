-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Prevent a delayed first upload from registering an installation after
-- deletion (#241): serialize accept_events_v1 and delete_events_v1 on the
-- same per-installation advisory lock and record bounded, token-scoped
-- pre-registration tombstones with a 14-day TTL.

CREATE TABLE app_tracking.event_deleted_installations_v1 (
  tool_id text NOT NULL REFERENCES app_tracking.event_catalog_v1 ON DELETE CASCADE,
  installation_id text NOT NULL CHECK (installation_id ~ '^[0-9a-f]{64}$'),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tool_id, installation_id, token_hash),
  CHECK (expires_at > deleted_at)
);
CREATE INDEX event_deleted_installations_expiry
  ON app_tracking.event_deleted_installations_v1 (expires_at);

-- Bound daily pre-registration tombstone writes per tool so unauthenticated
-- floods cannot grow event_deleted_installations_v1 unboundedly.
CREATE TABLE app_tracking.event_tombstone_quotas_v1 (
  tool_id text NOT NULL REFERENCES app_tracking.event_catalog_v1 ON DELETE CASCADE,
  day integer NOT NULL,
  count integer NOT NULL CHECK (count BETWEEN 1 AND 10000),
  PRIMARY KEY (tool_id, day)
);
CREATE INDEX event_tombstone_quotas_retention
  ON app_tracking.event_tombstone_quotas_v1 (day);

-- Reject delayed first uploads whose (tool_id, installation_id, token_hash)
-- was already tombstoned before registration (#241).
CREATE OR REPLACE FUNCTION app_tracking.accept_events_v1(
  p_tool text, p_collection text, p_id text, p_token_hash text, p_consented bigint,
  p_mode text, p_batch text, p_hash text, p_rows jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE
  defs jsonb;
  item app_tracking.event_installations_v1%ROWTYPE;
  receipt app_tracking.event_batches_v1%ROWTYPE;
  r jsonb;
  def jsonb;
  d record;
  now_at timestamptz;
  today integer;
  now_ms bigint;
  quota_principal text;
  attempts timestamptz[];
  existing_installation boolean := false;
BEGIN
  now_at := clock_timestamp();
  today := floor(extract(epoch FROM now_at)/86400)::integer;
  now_ms := floor(extract(epoch FROM now_at)*1000)::bigint;

  SELECT metrics INTO defs FROM app_tracking.event_catalog_v1 WHERE tool_id=p_tool;
  IF defs IS NULL THEN RETURN jsonb_build_object('error','unsupported_tool'); END IF;
  IF p_collection IS NULL OR p_collection NOT IN ('opt_in','opt_out') OR p_mode IS NULL OR p_mode NOT IN ('local','ci')
    OR p_batch IS NULL OR p_batch !~ '^[0-9a-f]{64}$' OR p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$'
    OR p_rows IS NULL OR jsonb_typeof(p_rows)<>'array' OR octet_length(p_rows::text)>131072
    OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 64 THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;

  IF p_collection='opt_in' THEN
    IF p_id IS NULL OR p_id !~ '^[0-9a-f]{64}$' OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
      OR p_consented IS NULL OR p_consented>now_ms+300000 THEN
      RETURN jsonb_build_object('error','consent_required');
    END IF;
    -- Lock per installation so concurrent uploads and deletions serialize per identity.
    PERFORM pg_advisory_xact_lock(hashtextextended('app-tracking-events-v1:'||p_tool||':'||p_id,0));
    SELECT * INTO item FROM app_tracking.event_installations_v1
      WHERE tool_id=p_tool AND installation_id=p_id FOR UPDATE;
    IF FOUND THEN
      existing_installation := true;
      IF item.token_hash<>p_token_hash THEN RETURN jsonb_build_object('error','unauthorized'); END IF;
      IF NOT item.active THEN RETURN jsonb_build_object('error','installation_revoked'); END IF;
      IF item.last_activity_at<=now_at-interval '90 days' THEN
        RETURN jsonb_build_object('error','installation_expired');
      END IF;
      SELECT coalesce(array_agg(t),'{}'::timestamptz[]) INTO attempts
        FROM unnest(item.upload_attempts) t WHERE t>now_at-interval '60 seconds';
      IF cardinality(attempts)>=10 THEN
        UPDATE app_tracking.event_installations_v1 SET upload_attempts=attempts
          WHERE tool_id=p_tool AND installation_id=p_id;
        RETURN jsonb_build_object('error','rate_limited');
      END IF;
      UPDATE app_tracking.event_installations_v1 SET upload_attempts=array_append(attempts,now_at)
        WHERE tool_id=p_tool AND installation_id=p_id;
    ELSE
      IF EXISTS (
        SELECT 1 FROM app_tracking.event_deleted_installations_v1
        WHERE tool_id=p_tool AND installation_id=p_id AND token_hash=p_token_hash AND expires_at>now_at
      ) THEN
        RETURN jsonb_build_object('error','installation_revoked');
      END IF;
      IF p_consented<now_ms-7776000000 THEN
        RETURN jsonb_build_object('error','consent_required');
      END IF;
    END IF;
    quota_principal := p_id;
  ELSE
    IF p_id IS NOT NULL OR p_token_hash IS NOT NULL OR p_consented IS NOT NULL THEN
      RETURN jsonb_build_object('error','invalid_request');
    END IF;
    -- Only the shared baseline principal requires tool-wide serialization.
    PERFORM pg_advisory_xact_lock(hashtextextended('app-tracking-events-v1:'||p_tool||':baseline:'||p_mode,0));
    quota_principal := 'baseline:'||p_mode;
  END IF;

  -- Rejected authenticated attempts spend the rate budget, never usage quota or receipts.
  BEGIN
    IF existing_installation AND (item.consented_at<>p_consented OR item.mode<>p_mode) THEN
      RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='registration_conflict';
    END IF;
    SELECT * INTO receipt FROM app_tracking.event_batches_v1 WHERE tool_id=p_tool AND batch_id=p_batch;
    IF FOUND THEN
      IF receipt.content_hash<>p_hash OR receipt.installation_id IS DISTINCT FROM p_id THEN
        RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='batch_conflict';
      END IF;
      RETURN jsonb_build_object('status','duplicate');
    END IF;

    FOR r IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
      def:=defs->(r->>'metric');
      IF def IS NULL OR def->>'collection'<>p_collection OR r->>'collection'<>p_collection
        OR jsonb_typeof(r)<>'object' OR NOT r ?& ARRAY['day','metric','collection','tool_version','dimensions','count']
        OR (r-ARRAY['day','metric','collection','tool_version','dimensions','count','system','project_id','project_id_version'])<>'{}'::jsonb
        OR jsonb_typeof(r->'day')<>'number' OR r->>'day' !~ '^[0-9]{1,7}$'
        OR (r->>'day')::integer NOT BETWEEN today-6 AND today
        OR jsonb_typeof(r->'count')<>'number' OR r->>'count' !~ '^[1-9][0-9]{0,6}$'
        OR (r->>'count')::integer NOT BETWEEN 1 AND 1000000
        OR jsonb_typeof(r->'tool_version')<>'string' OR length(r->>'tool_version')>128
        OR r->>'tool_version' !~ '^(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})(?:-(?:(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$'
        OR jsonb_typeof(r->'dimensions')<>'object' THEN
        RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='invalid_request';
      END IF;
      IF (SELECT count(*) FROM jsonb_object_keys(r->'dimensions'))<>(SELECT count(*) FROM jsonb_object_keys(def->'dimensions')) THEN
        RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='invalid_request';
      END IF;
      FOR d IN SELECT key,value FROM jsonb_each(def->'dimensions') LOOP
        IF NOT (d.value @> jsonb_build_array(r->'dimensions'->d.key)) THEN
          RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='invalid_request';
        END IF;
      END LOOP;
      IF (r ? 'project_id') IS DISTINCT FROM (r ? 'project_id_version')
        OR ((r ? 'project_id') AND (p_collection<>'opt_in' OR def->'project' IS DISTINCT FROM 'true'::jsonb
          OR jsonb_typeof(r->'project_id') IS DISTINCT FROM 'string' OR r->>'project_id' !~ '^[0-9a-f]{64}$'
          OR r->'project_id_version' IS DISTINCT FROM '1'::jsonb)) THEN
        RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='invalid_request';
      END IF;
      IF def->>'system'='none' THEN
        IF r ? 'system' THEN RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='invalid_request'; END IF;
      ELSE
        IF jsonb_typeof(r->'system') IS DISTINCT FROM 'object'
          OR NOT (r->'system') ?& ARRAY['os','os_version','arch','cpu_family']
          OR ((r->'system')-ARRAY['os','os_version','arch','cpu_family','linux'])<>'{}'::jsonb
          OR jsonb_typeof(r->'system'->'os') IS DISTINCT FROM 'string'
          OR jsonb_typeof(r->'system'->'arch') IS DISTINCT FROM 'string'
          OR jsonb_typeof(r->'system'->'os_version') IS DISTINCT FROM 'string'
          OR jsonb_typeof(r->'system'->'cpu_family') IS DISTINCT FROM 'string'
          OR r->'system'->>'os' NOT IN ('macos','linux','windows','other')
          OR r->'system'->>'arch' NOT IN ('aarch64','x86_64','x86','arm','other')
          OR r->'system'->>'os_version' !~ '^(unknown|[0-9]{1,5}(\.[0-9]{1,5}){0,3})$'
          OR r->'system'->>'cpu_family' !~ '^(unknown|other|intel|amd|apple_m[1-9])$'
          OR (def->>'system'='platform' AND (r->'system'->>'os_version'<>'unknown' OR r->'system'->>'cpu_family'<>'unknown')) THEN
          RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='invalid_request';
        END IF;
      END IF;
      IF (r->'system') ? 'linux' THEN
        IF def->>'system'<>'full' OR r->'system'->>'os'<>'linux'
          OR jsonb_typeof(r->'system'->'linux') IS DISTINCT FROM 'object'
          OR NOT (r->'system'->'linux') ?& ARRAY['distribution','distribution_version','kernel_version']
          OR ((r->'system'->'linux')-ARRAY['distribution','distribution_version','kernel_version'])<>'{}'::jsonb
          OR jsonb_typeof(r->'system'->'linux'->'distribution') IS DISTINCT FROM 'string'
          OR jsonb_typeof(r->'system'->'linux'->'distribution_version') IS DISTINCT FROM 'string'
          OR jsonb_typeof(r->'system'->'linux'->'kernel_version') IS DISTINCT FROM 'string'
          OR r->'system'->'linux'->>'distribution' NOT IN ('ubuntu','debian','fedora','arch','alpine','nixos','rhel','centos','rocky','opensuse','linuxmint','pop','other','unknown')
          OR r->'system'->'linux'->>'distribution_version' !~ '^(unknown|[0-9]{1,5}(\.[0-9]{1,5}){0,3})$'
          OR r->'system'->'linux'->>'kernel_version' !~ '^(unknown|[0-9]{1,5}(\.[0-9]{1,5}){0,3})$' THEN
          RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='invalid_request';
        END IF;
      END IF;
    END LOOP;

    IF EXISTS(SELECT FROM jsonb_array_elements(p_rows) AS entries(entry) GROUP BY entry-'count' HAVING count(*)>1)
      OR (SELECT sum((entry->>'count')::bigint) FROM jsonb_array_elements(p_rows) AS entries(entry))>10000000 THEN
      RAISE EXCEPTION USING ERRCODE='PT001',MESSAGE='count_limit';
    END IF;

    IF p_collection='opt_out' THEN
      -- Shared opt-out baseline quotas drop silently once exhausted so legitimate
      -- clients do not receive count_limit errors.
      IF EXISTS (
        SELECT FROM (
          SELECT (entry->>'day')::integer AS event_day,
            sum((entry->>'count')::bigint) AS event_total,
            count(*)::integer AS event_rows
          FROM jsonb_array_elements(p_rows) AS entries(entry)
          GROUP BY 1
        ) s
        LEFT JOIN app_tracking.event_quotas_v1 q
          ON q.tool_id=p_tool AND q.principal=quota_principal AND q.day=s.event_day
        WHERE coalesce(q.count,0)+s.event_total>10000000
          OR coalesce(q.row_count,0)+s.event_rows>100000
      ) THEN
        RETURN jsonb_build_object('status','accepted','dropped',true);
      END IF;
    END IF;

    IF p_collection='opt_in' AND NOT existing_installation THEN
      INSERT INTO app_tracking.event_installations_v1
        (tool_id,installation_id,token_hash,consented_at,mode,last_activity_at,upload_attempts)
        VALUES(p_tool,p_id,p_token_hash,p_consented,p_mode,now_at,ARRAY[now_at]);
    END IF;

    FOR d IN
      SELECT (entry->>'day')::integer AS event_day,
        sum((entry->>'count')::bigint) AS event_total,
        count(*)::integer AS event_rows
      FROM jsonb_array_elements(p_rows) AS entries(entry)
      GROUP BY 1
      ORDER BY 1
    LOOP
      INSERT INTO app_tracking.event_quotas_v1 AS q (tool_id,principal,day,count,row_count)
        VALUES(p_tool,quota_principal,d.event_day,d.event_total,d.event_rows)
        ON CONFLICT(tool_id,principal,day) DO UPDATE
          SET count=q.count+excluded.count,
              row_count=q.row_count+excluded.row_count;
    END LOOP;

    INSERT INTO app_tracking.event_batches_v1(tool_id,batch_id,content_hash,collection,installation_id,mode)
      VALUES(p_tool,p_batch,p_hash,p_collection,p_id,p_mode);
    INSERT INTO app_tracking.event_counts_v1
      SELECT p_tool,p_batch,entries.n::smallint,(entry->>'day')::integer,entry->>'metric',entry->>'tool_version',entry->'dimensions',entry->'system',(entry->>'count')::integer,entry->>'project_id',(entry->>'project_id_version')::smallint
      FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS entries(entry,n);

    IF existing_installation THEN
      UPDATE app_tracking.event_installations_v1 SET last_activity_at=now_at
        WHERE tool_id=p_tool AND installation_id=p_id;
    END IF;
    RETURN jsonb_build_object('status','accepted');
  EXCEPTION
    WHEN SQLSTATE 'PT001' THEN RETURN jsonb_build_object('error',SQLERRM);
    WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN jsonb_build_object('error','invalid_request');
    WHEN check_violation THEN RETURN jsonb_build_object('error','count_limit');
    WHEN unique_violation THEN RETURN jsonb_build_object('error','batch_conflict');
  END;
END $$;

-- Serialize deletion with concurrent first registration and record a bounded
-- pre-registration tombstone before acknowledging installation_not_found (#241).
CREATE OR REPLACE FUNCTION app_tracking.delete_events_v1(p_tool text, p_id text, p_token_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE
  item app_tracking.event_installations_v1%ROWTYPE;
  now_at timestamptz := clock_timestamp();
  today integer := floor(extract(epoch FROM now_at)/86400)::integer;
  tombstone_count integer;
BEGIN
  IF p_tool IS NULL OR NOT EXISTS(SELECT FROM app_tracking.event_catalog_v1 WHERE tool_id=p_tool) THEN
    RETURN jsonb_build_object('error','unsupported_tool');
  END IF;
  IF p_id IS NULL OR p_id !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('error','unauthorized');
  END IF;

  -- Share the per-installation lock with accept_events_v1 so an uncommitted
  -- first upload commits or rolls back before deletion inspects state.
  PERFORM pg_advisory_xact_lock(hashtextextended('app-tracking-events-v1:'||p_tool||':'||p_id,0));

  SELECT * INTO item FROM app_tracking.event_installations_v1
    WHERE tool_id=p_tool AND installation_id=p_id FOR UPDATE;
  IF NOT FOUND THEN
    IF EXISTS (
      SELECT 1 FROM app_tracking.event_deleted_installations_v1
      WHERE tool_id=p_tool AND installation_id=p_id AND token_hash=p_token_hash AND expires_at>now_at
    ) THEN
      RETURN jsonb_build_object('error','installation_not_found');
    END IF;

    INSERT INTO app_tracking.event_tombstone_quotas_v1 AS q (tool_id, day, count)
      VALUES (p_tool, today, 1)
      ON CONFLICT (tool_id, day) DO UPDATE
        SET count = q.count + 1
        WHERE q.count < 10000
      RETURNING count INTO tombstone_count;
    IF NOT FOUND THEN
      -- Never confirm deletion when the tombstone cannot be recorded; clients keep
      -- their credentials and retry on 503 service_unavailable.
      RETURN jsonb_build_object('error','service_unavailable');
    END IF;

    INSERT INTO app_tracking.event_deleted_installations_v1
      (tool_id, installation_id, token_hash, deleted_at, expires_at)
      VALUES (p_tool, p_id, p_token_hash, now_at, now_at + interval '14 days')
      ON CONFLICT (tool_id, installation_id, token_hash) DO UPDATE
        SET deleted_at = excluded.deleted_at,
            expires_at = excluded.expires_at
        WHERE app_tracking.event_deleted_installations_v1.expires_at <= now_at;
    RETURN jsonb_build_object('error','installation_not_found');
  END IF;

  IF item.token_hash<>p_token_hash THEN RETURN jsonb_build_object('error','unauthorized'); END IF;
  -- Repeating deletion does not renew the tombstone.
  UPDATE app_tracking.event_installations_v1 SET active=false,consented_at=NULL,mode=NULL,upload_attempts='{}',
    last_activity_at=CASE WHEN active THEN now_at ELSE last_activity_at END
    WHERE tool_id=p_tool AND installation_id=p_id;
  -- At most eight day rows remain after maintenance, so this is one bounded step.
  DELETE FROM app_tracking.event_quotas_v1 WHERE tool_id=p_tool AND principal=p_id;
  DELETE FROM app_tracking.event_batches_v1 WHERE (tool_id,batch_id) IN
    (SELECT tool_id,batch_id FROM app_tracking.event_batches_v1 WHERE tool_id=p_tool AND installation_id=p_id LIMIT 100);
  IF EXISTS(SELECT FROM app_tracking.event_batches_v1 WHERE tool_id=p_tool AND installation_id=p_id) THEN
    RETURN jsonb_build_object('status','pending'); END IF;
  RETURN jsonb_build_object('status','deleted');
END $$;

-- Each step stays bounded: at most p_limit*64 counts plus p_limit each of batches,
-- tombstones, quota rows, expired upload-attempt arrays, pre-registration tombstones,
-- and pre-registration tombstone quota rows (max 7000 at p_limit=100).
CREATE OR REPLACE FUNCTION app_tracking.maintain_events_v1(p_limit integer DEFAULT 100)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE removed integer; next_removed integer;
  now_at timestamptz:=clock_timestamp();
  today integer:=floor(extract(epoch FROM now_at)/86400)::integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid_maintenance_limit'; END IF;
  DELETE FROM app_tracking.event_counts_v1 WHERE ctid IN
    (SELECT ctid FROM app_tracking.event_counts_v1 WHERE day<=today-90 LIMIT p_limit*64);
  GET DIAGNOSTICS removed=ROW_COUNT;
  -- Pending deletions go first so they finish without another client request.
  DELETE FROM app_tracking.event_batches_v1 WHERE (tool_id,batch_id) IN
    (SELECT tool_id,batch_id FROM (
      (SELECT b.tool_id,b.batch_id,0 AS priority FROM app_tracking.event_installations_v1 i
        JOIN app_tracking.event_batches_v1 b USING(tool_id,installation_id)
        WHERE NOT i.active LIMIT p_limit)
      UNION ALL
      (SELECT tool_id,batch_id,1 FROM app_tracking.event_batches_v1
        WHERE received_at<=now_at-interval '90 days' LIMIT p_limit)
    ) due ORDER BY priority LIMIT p_limit);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  removed:=removed+next_removed;
  DELETE FROM app_tracking.event_installations_v1 i WHERE (tool_id,installation_id) IN
    (SELECT tool_id,installation_id FROM app_tracking.event_installations_v1 e WHERE e.last_activity_at<=now_at-interval '90 days'
      AND NOT EXISTS(SELECT FROM app_tracking.event_batches_v1 b WHERE b.tool_id=e.tool_id AND b.installation_id=e.installation_id) LIMIT p_limit);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  removed:=removed+next_removed;
  -- Ingestion accepts days today-6 through today; one extra day covers the
  -- UTC rollover. Older quota rows are never read again.
  DELETE FROM app_tracking.event_quotas_v1 WHERE ctid IN
    (SELECT ctid FROM app_tracking.event_quotas_v1 WHERE day<today-7 LIMIT p_limit);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  removed:=removed+next_removed;
  WITH due AS (
    SELECT ctid FROM app_tracking.event_installations_v1
    WHERE cardinality(upload_attempts)>0 AND upload_attempts[1]<=now_at-interval '60 seconds'
    ORDER BY upload_attempts[1]
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE app_tracking.event_installations_v1
  SET upload_attempts=ARRAY(
    SELECT t FROM unnest(upload_attempts) t WHERE t>now_at-interval '60 seconds'
  )
  WHERE ctid IN (SELECT ctid FROM due);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  removed:=removed+next_removed;
  -- Clean expired pre-registration deletion tombstones in bounded pages (#241).
  WITH due AS (
    SELECT ctid FROM app_tracking.event_deleted_installations_v1
    WHERE expires_at<=now_at
    ORDER BY expires_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM app_tracking.event_deleted_installations_v1 WHERE ctid IN (SELECT ctid FROM due);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  removed:=removed+next_removed;
  -- Prune daily pre-registration tombstone counters older than yesterday.
  DELETE FROM app_tracking.event_tombstone_quotas_v1 WHERE ctid IN
    (SELECT ctid FROM app_tracking.event_tombstone_quotas_v1 WHERE day<today-1 LIMIT p_limit);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  RETURN removed+next_removed;
END $$;

REVOKE ALL ON FUNCTION
  app_tracking.accept_events_v1(text,text,text,text,bigint,text,text,text,jsonb),
  app_tracking.delete_events_v1(text,text,text),
  app_tracking.maintain_events_v1(integer) FROM PUBLIC;
