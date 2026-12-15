-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Harden storage ingestion, service statistics, legacy permission lookups,
-- set-wise legacy maintenance, and least-privilege operations health checks.

-- Track per-installation upload attempts for generic events (#176).
ALTER TABLE app_tracking.event_installations_v1
  ADD COLUMN upload_attempts timestamptz[] NOT NULL DEFAULT '{}'::timestamptz[];
CREATE INDEX event_installations_rate_expiry
  ON app_tracking.event_installations_v1 ((upload_attempts[1]))
  WHERE cardinality(upload_attempts) > 0;

-- Bound daily event_counts_v1 rows per principal without blocking writes (#176, #185).
ALTER TABLE app_tracking.event_quotas_v1
  ADD COLUMN row_count integer NOT NULL DEFAULT 0;
ALTER TABLE app_tracking.event_quotas_v1
  ADD CONSTRAINT event_quotas_v1_row_count_check
  CHECK (
    row_count >= 0
    AND (
      (principal LIKE 'baseline:%' AND row_count <= 100000)
      OR (principal NOT LIKE 'baseline:%' AND row_count <= 1024)
    )
  ) NOT VALID;
ALTER TABLE app_tracking.event_quotas_v1
  VALIDATE CONSTRAINT event_quotas_v1_row_count_check;

-- Use primary-key UUID lookups instead of text casts for legacy permissions (#183).
CREATE OR REPLACE FUNCTION app_tracking.set_history_permission_v1(
  p_tool text, p_stream text, p_id text, p_token_hash text, p_enabled boolean, p_changed_at bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE previous app_tracking.history_permissions_v1%ROWTYPE; identity_active boolean;
  now_ms bigint:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
BEGIN
  IF p_tool IS NULL OR p_tool NOT IN ('ardo','dalo','palamedes','ferriki') OR p_stream IS NULL OR p_stream NOT IN ('legacy','events') OR (p_tool='ardo' AND p_stream='legacy')
    OR p_id IS NULL OR p_token_hash IS NULL OR p_enabled IS NULL OR p_changed_at IS NULL
    OR p_changed_at<0 OR p_changed_at>now_ms+300000 THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  IF p_stream='events' THEN
    IF p_id !~ '^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
    SELECT active AND last_activity_at>clock_timestamp()-interval '90 days' INTO identity_active
      FROM app_tracking.event_installations_v1 WHERE tool_id=p_tool AND installation_id=p_id AND token_hash=p_token_hash FOR UPDATE;
  ELSE
    IF p_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN jsonb_build_object('error','invalid_request');
    END IF;
    SELECT state='active' AND last_activity_at>clock_timestamp()-interval '90 days' INTO identity_active
      FROM app_tracking.reporting_installations WHERE tool_id=p_tool AND installation_id=p_id::uuid AND token_hash=p_token_hash FOR UPDATE;
  END IF;
  IF identity_active IS NULL THEN RETURN jsonb_build_object('error','unauthorized'); END IF;
  IF p_enabled AND NOT EXISTS(SELECT FROM app_tracking.history_policy_v1 WHERE singleton AND enabled) THEN RETURN jsonb_build_object('error','not_found'); END IF;
  IF NOT identity_active THEN RETURN jsonb_build_object('error','installation_revoked'); END IF;
  SELECT * INTO previous FROM app_tracking.history_permissions_v1 WHERE tool_id=p_tool AND stream=p_stream AND installation_id=p_id FOR UPDATE;
  IF FOUND AND (previous.changed_at>p_changed_at OR (previous.changed_at=p_changed_at AND previous.enabled<>p_enabled)) THEN
    RETURN jsonb_build_object('error','registration_conflict'); END IF;
  IF p_enabled AND p_changed_at<now_ms-7776000000
    AND NOT coalesce(previous.enabled AND previous.changed_at=p_changed_at,false) THEN
    RETURN jsonb_build_object('error','invalid_request'); END IF;
  IF previous.enabled AND NOT p_enabled THEN
    PERFORM app_tracking.invalidate_history_v1(p_tool,p_stream,previous.eligible_from,CURRENT_DATE);
  END IF;
  -- Eligibility starts after server acknowledgement, never at a client-backdated choice.
  INSERT INTO app_tracking.history_permissions_v1 VALUES(p_tool,p_stream,p_id,p_enabled,p_changed_at,CURRENT_DATE+1)
    ON CONFLICT(tool_id,stream,installation_id) DO UPDATE SET enabled=excluded.enabled,changed_at=excluded.changed_at,
      eligible_from=CASE WHEN app_tracking.history_permissions_v1.enabled AND excluded.enabled
        THEN app_tracking.history_permissions_v1.eligible_from ELSE excluded.eligible_from END;
  RETURN jsonb_build_object('status','updated','changed_at',p_changed_at,'enabled',p_enabled);
END $$;

CREATE OR REPLACE FUNCTION app_tracking.set_public_permission_v1(
  p_tool text, p_stream text, p_id text, p_token_hash text, p_enabled boolean, p_changed_at bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE previous app_tracking.public_permissions_v1%ROWTYPE; identity_active boolean;
  now_ms bigint:=floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
BEGIN
  IF p_tool IS NULL OR p_tool NOT IN ('ardo','dalo','palamedes','ferriki') OR p_stream IS NULL OR p_stream NOT IN ('legacy','events') OR (p_tool='ardo' AND p_stream='legacy')
    OR p_id IS NULL OR p_token_hash IS NULL OR p_enabled IS NULL OR p_changed_at IS NULL
    OR p_changed_at<0 OR p_changed_at>now_ms+300000 THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  IF p_stream='events' THEN
    IF p_id !~ '^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
    SELECT active AND last_activity_at>clock_timestamp()-interval '90 days' INTO identity_active
      FROM app_tracking.event_installations_v1 WHERE tool_id=p_tool AND installation_id=p_id AND token_hash=p_token_hash FOR UPDATE;
  ELSE
    IF p_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN jsonb_build_object('error','invalid_request');
    END IF;
    SELECT state='active' AND last_activity_at>clock_timestamp()-interval '90 days' INTO identity_active
      FROM app_tracking.reporting_installations WHERE tool_id=p_tool AND installation_id=p_id::uuid AND token_hash=p_token_hash FOR UPDATE;
  END IF;
  IF identity_active IS NULL THEN RETURN jsonb_build_object('error','unauthorized'); END IF;
  IF p_enabled AND NOT EXISTS(SELECT FROM app_tracking.history_policy_v1 WHERE singleton AND enabled AND public_enabled) THEN RETURN jsonb_build_object('error','not_found'); END IF;
  IF NOT identity_active THEN RETURN jsonb_build_object('error','installation_revoked'); END IF;
  IF p_enabled AND NOT EXISTS(SELECT FROM app_tracking.history_permissions_v1 WHERE tool_id=p_tool AND stream=p_stream AND installation_id=p_id AND enabled) THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  IF NOT p_enabled AND NOT EXISTS(SELECT FROM app_tracking.history_permissions_v1 WHERE tool_id=p_tool AND stream=p_stream AND installation_id=p_id) THEN RETURN jsonb_build_object('status','updated','changed_at',p_changed_at,'enabled',false); END IF;
  PERFORM pg_advisory_xact_lock(741391606);
  SELECT * INTO previous FROM app_tracking.public_permissions_v1 WHERE tool_id=p_tool AND stream=p_stream AND installation_id=p_id FOR UPDATE;
  IF FOUND AND (previous.changed_at>p_changed_at OR (previous.changed_at=p_changed_at AND previous.enabled<>p_enabled)) THEN
    RETURN jsonb_build_object('error','registration_conflict'); END IF;
  IF p_enabled AND p_changed_at<now_ms-7776000000
    AND NOT coalesce(previous.enabled AND previous.changed_at=p_changed_at,false) THEN
    RETURN jsonb_build_object('error','invalid_request'); END IF;
  IF previous.enabled AND NOT p_enabled THEN
    UPDATE app_tracking.public_periods_v1 SET state='incomplete',reason='deletion',data=NULL,finalized_at=statement_timestamp() WHERE tool_id=p_tool AND stream=p_stream AND month>=date_trunc('month',previous.eligible_from)::date AND month<=date_trunc('month',CURRENT_DATE)::date;
  END IF;
  -- Eligibility starts after server acknowledgement, never at a client-backdated choice.
  INSERT INTO app_tracking.public_permissions_v1 VALUES(p_tool,p_stream,p_id,p_enabled,p_changed_at,CURRENT_DATE+1)
    ON CONFLICT(tool_id,stream,installation_id) DO UPDATE SET enabled=excluded.enabled,changed_at=excluded.changed_at,
      eligible_from=CASE WHEN app_tracking.public_permissions_v1.enabled AND excluded.enabled
        THEN app_tracking.public_permissions_v1.eligible_from ELSE excluded.eligible_from END;
  RETURN jsonb_build_object('status','updated','changed_at',p_changed_at,'enabled',p_enabled);
END $$;

-- Per-installation lock, 10/min rate limit, daily row cap, and silent opt-out baseline
-- quota drop (#176, #187).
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
    -- Lock per installation so concurrent uploads across clients do not serialize per tool.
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

CREATE OR REPLACE FUNCTION app_tracking.delete_events_v1(p_tool text, p_id text, p_token_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item app_tracking.event_installations_v1%ROWTYPE;
BEGIN
  SELECT * INTO item FROM app_tracking.event_installations_v1 WHERE tool_id=p_tool AND installation_id=p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','installation_not_found'); END IF;
  IF p_token_hash IS NULL OR item.token_hash<>p_token_hash THEN RETURN jsonb_build_object('error','unauthorized'); END IF;
  -- Repeating deletion does not renew the tombstone.
  UPDATE app_tracking.event_installations_v1 SET active=false,consented_at=NULL,mode=NULL,upload_attempts='{}',
    last_activity_at=CASE WHEN active THEN clock_timestamp() ELSE last_activity_at END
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
-- tombstones, quota rows, and expired upload-attempt arrays (max 6800 at p_limit=100).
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
  RETURN removed+next_removed;
END $$;

-- Fast-path pair EXISTS check, isolated breakdown subtransactions, and tighter
-- plausible-version bounds (#181).
CREATE OR REPLACE FUNCTION app_tracking.count_tool_service_request_v1(
  p_tool text,
  p_distribution text,
  p_channel text,
  p_status integer,
  p_version text,
  p_platform text,
  p_ci boolean,
  p_nodejs integer,
  p_pair text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE today date:=(statement_timestamp() AT TIME ZONE 'UTC')::date;
  result jsonb;
  lock_key integer;
  ctx text;
  pair bytea;
BEGIN
  IF p_version IS NULL AND (p_platform IS NOT NULL OR p_ci IS NOT NULL OR p_nodejs IS NOT NULL OR p_pair IS NOT NULL) THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;
  IF p_version IS NOT NULL AND (
    p_version='0.0.0'
    OR p_version !~ '^(0|[1-9][0-9]?)[.](0|[1-9][0-9]?)[.](0|[1-9][0-9]{0,2})$'
  ) THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;
  IF p_platform IS NOT NULL AND p_platform !~ '^((macos|windows|linux-(ubuntu|debian|fedora|arch|alpine|nixos|rhel|centos|rocky|opensuse|linuxmint|pop))/(unknown|(0|[1-9][0-9]{0,4})([.](0|[1-9][0-9]{0,4})){0,2})|(linux|other)/unknown)$' THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;
  IF p_ci IS NOT NULL AND p_platform IS NULL THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;
  IF p_nodejs IS NOT NULL AND (p_ci IS NULL OR p_nodejs NOT BETWEEN 1 AND 999) THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;

  SELECT app_tracking.count_version_request_v1(p_tool,p_distribution,p_channel,p_status) INTO result;
  IF result->>'status' IS DISTINCT FROM 'counted' THEN RETURN result; END IF;

  lock_key:=hashtext(p_tool||':'||(today-date '2000-01-01')::text);

  -- Isolate optional breakdowns so lock contention or timeouts never roll back the base route count.
  BEGIN
    IF p_version IS NOT NULL THEN
      BEGIN
        UPDATE app_tracking.tool_version_requests_v1
        SET count=least(count+1,1000000000000) WHERE tool_id=p_tool AND day=today AND version=p_version;
        IF NOT FOUND THEN
          PERFORM pg_advisory_xact_lock(741391620,lock_key);
          INSERT INTO app_tracking.tool_version_requests_v1 AS c
          SELECT p_tool,today,p_version,1
          WHERE EXISTS(SELECT FROM app_tracking.tool_version_requests_v1 WHERE tool_id=p_tool AND day=today AND version=p_version)
            OR (SELECT count(*) FROM app_tracking.tool_version_requests_v1 WHERE tool_id=p_tool AND day=today)<128
          ON CONFLICT(tool_id,day,version) DO UPDATE SET count=least(c.count+1,1000000000000);
        END IF;
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
    END IF;

    IF p_platform IS NOT NULL THEN
      BEGIN
        UPDATE app_tracking.tool_platform_requests_v1
        SET count=least(count+1,1000000000000) WHERE tool_id=p_tool AND day=today AND platform=p_platform;
        IF NOT FOUND THEN
          PERFORM pg_advisory_xact_lock(741391621,lock_key);
          INSERT INTO app_tracking.tool_platform_requests_v1 AS c
          SELECT p_tool,today,p_platform,1
          WHERE EXISTS(SELECT FROM app_tracking.tool_platform_requests_v1 WHERE tool_id=p_tool AND day=today AND platform=p_platform)
            OR (SELECT count(*) FROM app_tracking.tool_platform_requests_v1 WHERE tool_id=p_tool AND day=today)<128
          ON CONFLICT(tool_id,day,platform) DO UPDATE SET count=least(c.count+1,1000000000000);
        END IF;
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
    END IF;

    IF p_ci IS NOT NULL THEN
      BEGIN
        FOR ctx IN
          SELECT label FROM (VALUES
            (CASE WHEN p_ci THEN 'ci/yes' ELSE 'ci/no' END),
            ('nodejs/'||p_nodejs)
          ) AS signal(label)
          WHERE label IS NOT NULL
          ORDER BY label
        LOOP
          UPDATE app_tracking.tool_context_requests_v1
          SET count=least(count+1,1000000000000) WHERE tool_id=p_tool AND day=today AND context=ctx;
          IF NOT FOUND THEN
            PERFORM pg_advisory_xact_lock(741391622,lock_key);
            INSERT INTO app_tracking.tool_context_requests_v1 AS c
            SELECT p_tool,today,ctx,1
            WHERE EXISTS(SELECT FROM app_tracking.tool_context_requests_v1 WHERE tool_id=p_tool AND day=today AND context=ctx)
              OR (SELECT count(*) FROM app_tracking.tool_context_requests_v1 WHERE tool_id=p_tool AND day=today)<128
            ON CONFLICT(tool_id,day,context) DO UPDATE SET count=least(c.count+1,1000000000000);
          END IF;
        END LOOP;
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
    END IF;

    IF p_ci IS NOT NULL AND p_pair IS NOT NULL AND length(p_pair)=64 AND p_pair ~ '^[0-9a-f]+$' THEN
      BEGIN
        pair:=decode(p_pair,'hex');
        IF NOT EXISTS(
          SELECT FROM app_tracking.tool_repository_devices_v1
          WHERE tool_id=p_tool AND day=today AND pair_hash=pair
        ) THEN
          PERFORM pg_advisory_xact_lock(741391623,lock_key);
          IF NOT EXISTS(
            SELECT FROM app_tracking.tool_repository_devices_v1
            WHERE tool_id=p_tool AND day=today AND pair_hash=pair
          ) AND (
            SELECT count(*) FROM app_tracking.tool_repository_devices_v1
            WHERE tool_id=p_tool AND day=today
          )<4096 THEN
            INSERT INTO app_tracking.tool_repository_devices_v1 VALUES(p_tool,today,pair) ON CONFLICT DO NOTHING;
          END IF;
        END IF;
      EXCEPTION WHEN OTHERS THEN NULL;
      END;
    END IF;
  EXCEPTION WHEN query_canceled THEN NULL;
  END;

  RETURN result;
END $$;

-- Clean expired daily quotas and upload attempts set-wise across installations (#178).
CREATE OR REPLACE FUNCTION app_tracking.maintain_v1(p_limit integer DEFAULT 1000)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE item app_tracking.reporting_installations%ROWTYPE; now_at timestamptz:=clock_timestamp();
  progress jsonb; more boolean; progressed boolean:=false; transitioned integer:=0;
  n_usage integer:=0; n_receipts integer:=0; n_quotas integer:=0; n_set_quotas integer:=0;
  n_attempts integer:=0; n_tombstones integer:=0;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN RAISE EXCEPTION 'invalid_maintenance_limit'; END IF;
  IF NOT pg_try_advisory_xact_lock(741391606) THEN RETURN jsonb_build_object('busy',true,'more',true); END IF;
  UPDATE app_tracking.maintenance_state SET last_attempt_at=now_at;
  WITH candidates AS (
    (SELECT tool_id,installation_id,0 priority FROM app_tracking.reporting_installations WHERE purge_pending ORDER BY transitioned_at LIMIT 1)
    UNION ALL
    (SELECT tool_id,installation_id,1 FROM app_tracking.reporting_installations WHERE state='active' AND last_activity_at<=now_at-interval '90 days' ORDER BY last_activity_at LIMIT 1)
    UNION ALL
    (SELECT tool_id,installation_id,2 FROM app_tracking.reporting_installations WHERE state<>'active' AND transitioned_at<=now_at-interval '90 days' ORDER BY transitioned_at LIMIT 1)
    UNION ALL
    (SELECT tool_id,installation_id,3 FROM app_tracking.usage_counts WHERE day<=now_at::date-90 ORDER BY day LIMIT 1)
    UNION ALL
    (SELECT tool_id,installation_id,4 FROM app_tracking.telemetry_batches WHERE received_at<=now_at-interval '90 days' ORDER BY received_at LIMIT 1)
  ) SELECT i.* INTO item FROM app_tracking.reporting_installations i
    JOIN (SELECT tool_id,installation_id,min(priority) priority FROM candidates GROUP BY tool_id,installation_id) c
      USING(tool_id,installation_id) ORDER BY c.priority LIMIT 1 FOR UPDATE OF i SKIP LOCKED;
  IF FOUND THEN
    progressed:=true;
    IF item.state='active' AND item.last_activity_at<=now_at-interval '90 days' THEN
      UPDATE app_tracking.reporting_installations SET state='expired',
        transitioned_at=item.last_activity_at+interval '90 days',consent_revision=NULL,
        consented_at=NULL,mode=NULL,last_activity_at=NULL,upload_attempts='{}',purge_pending=true
        WHERE tool_id=item.tool_id AND installation_id=item.installation_id;
      item.state:='expired'; transitioned:=1;
    END IF;
    IF item.state<>'active' THEN
      progress:=app_tracking.purge_step_v1(item.tool_id,item.installation_id,p_limit);
      n_usage:=(progress->>'usage_deleted')::integer;
      n_receipts:=(progress->>'receipts_deleted')::integer;
      n_quotas:=(progress->>'quotas_deleted')::integer;
      IF NOT (progress->>'pending')::boolean THEN
        DELETE FROM app_tracking.reporting_installations WHERE tool_id=item.tool_id
          AND installation_id=item.installation_id AND transitioned_at<=now_at-interval '90 days';
        GET DIAGNOSTICS n_tombstones=ROW_COUNT;
      END IF;
    ELSE
      DELETE FROM app_tracking.usage_counts WHERE ctid IN (SELECT ctid FROM app_tracking.usage_counts
        WHERE tool_id=item.tool_id AND installation_id=item.installation_id AND (day<=now_at::date-90
          OR EXISTS(SELECT FROM app_tracking.telemetry_batches b WHERE b.tool_id=usage_counts.tool_id
            AND b.installation_id=usage_counts.installation_id AND b.batch_id=usage_counts.batch_id
            AND b.received_at<=now_at-interval '90 days')) LIMIT p_limit);
      GET DIAGNOSTICS n_usage=ROW_COUNT;
      DELETE FROM app_tracking.telemetry_batches b WHERE b.ctid IN (
        SELECT t.ctid FROM app_tracking.telemetry_batches t WHERE t.tool_id=item.tool_id
          AND t.installation_id=item.installation_id AND t.received_at<=now_at-interval '90 days'
          AND NOT EXISTS(SELECT FROM app_tracking.usage_counts u WHERE u.tool_id=t.tool_id
            AND u.installation_id=t.installation_id AND u.batch_id=t.batch_id) LIMIT p_limit);
      GET DIAGNOSTICS n_receipts=ROW_COUNT;
    END IF;
  END IF;
  IF n_quotas < p_limit THEN
    WITH due AS (
      SELECT ctid FROM app_tracking.daily_quotas
      WHERE day<(now_at-interval '300 seconds')::date-6
      ORDER BY day
      LIMIT p_limit-n_quotas
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM app_tracking.daily_quotas WHERE ctid IN (SELECT ctid FROM due);
    GET DIAGNOSTICS n_set_quotas=ROW_COUNT;
    n_quotas:=n_quotas+n_set_quotas;
    IF n_set_quotas>0 THEN progressed:=true; END IF;
  END IF;
  WITH due AS (
    SELECT ctid FROM app_tracking.reporting_installations
    WHERE cardinality(upload_attempts)>0 AND upload_attempts[1]<=now_at-interval '60 seconds'
    ORDER BY upload_attempts[1]
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE app_tracking.reporting_installations
  SET upload_attempts=ARRAY(
    SELECT t FROM unnest(upload_attempts) t WHERE t>now_at-interval '60 seconds'
  )
  WHERE ctid IN (SELECT ctid FROM due);
  GET DIAGNOSTICS n_attempts=ROW_COUNT;
  IF n_attempts>0 THEN progressed:=true; END IF;
  IF progressed THEN
    UPDATE app_tracking.maintenance_state SET last_progress_at=now_at;
  END IF;
  more:=app_tracking.retention_due_v1(clock_timestamp());
  IF NOT more THEN UPDATE app_tracking.maintenance_state SET last_completed_at=clock_timestamp(); END IF;
  RETURN jsonb_build_object('usage_deleted',n_usage,'receipts_deleted',n_receipts,
    'quotas_deleted',n_quotas,'installations_expired',transitioned,'tombstones_deleted',n_tombstones,
    'more',more,'busy',more AND NOT progressed);
END $$;

-- Encapsulate the operations health check for the least-privilege maintenance role (#182).
CREATE OR REPLACE FUNCTION app_tracking.operations_health_v1()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
  SELECT COALESCE(
    (SELECT
      COALESCE(last_completed_at > clock_timestamp() - interval '3 hours', false)
      AND NOT EXISTS(SELECT FROM app_tracking.reporting_installations
        WHERE purge_pending AND transitioned_at < clock_timestamp() - interval '1 hour')
      AND NOT EXISTS(SELECT FROM app_tracking.event_installations_v1 i
        JOIN app_tracking.event_batches_v1 b USING(tool_id, installation_id)
        WHERE NOT i.active AND i.last_activity_at < clock_timestamp() - interval '1 hour')
    FROM app_tracking.maintenance_state WHERE singleton),
    false
  )
$$;

REVOKE ALL ON FUNCTION
  app_tracking.set_history_permission_v1(text,text,text,text,boolean,bigint),
  app_tracking.set_public_permission_v1(text,text,text,text,boolean,bigint),
  app_tracking.accept_events_v1(text,text,text,text,bigint,text,text,text,jsonb),
  app_tracking.delete_events_v1(text,text,text),
  app_tracking.maintain_events_v1(integer),
  app_tracking.count_tool_service_request_v1(text,text,text,integer,text,text,boolean,integer,text),
  app_tracking.maintain_v1(integer),
  app_tracking.operations_health_v1() FROM PUBLIC;
