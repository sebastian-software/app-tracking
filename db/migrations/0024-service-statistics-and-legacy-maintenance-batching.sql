-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Shorten the base service-statistics row lock and age legacy usage of active
-- installations set-wise (#256). Function replacements only: no table rewrite,
-- no new constraint, and no long-held table lock.

-- Count optional breakdowns first and the shared base row last (#181).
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

  -- Same route rules as count_version_request_v1, checked before any write so
  -- the base row can be counted last.
  IF p_tool IS NULL OR p_distribution IS NULL OR p_channel IS DISTINCT FROM 'stable'
    OR p_status IS NULL OR p_status NOT IN (200,304,503)
    OR NOT ((p_tool='dalo' AND p_distribution IN ('github','npm','standalone'))
      OR (p_tool IN ('ardo','palamedes') AND p_distribution IN ('github','npm'))) THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;

  lock_key:=hashtext(p_tool||':'||(today-date '2000-01-01')::text);

  -- Isolate optional breakdowns so lock contention or timeouts never prevent the base route count.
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

  -- The shared base row is the hottest row. Updating it last holds its row lock
  -- only from here to commit instead of across every optional breakdown.
  SELECT app_tracking.count_version_request_v1(p_tool,p_distribution,p_channel,p_status) INTO result;
  -- Never keep breakdowns for a request whose base count was refused.
  IF result->>'status' IS DISTINCT FROM 'counted' THEN RAISE EXCEPTION 'service_count_refused'; END IF;
  RETURN result;
END $$;

-- Age usage rows and receipts of many active installations per page (#178).
-- Lifecycle work (purge, expiry, tombstone removal) still takes one
-- installation per page because purge_step_v1 is per installation.
CREATE OR REPLACE FUNCTION app_tracking.maintain_v1(p_limit integer DEFAULT 1000)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE item app_tracking.reporting_installations%ROWTYPE; now_at timestamptz:=clock_timestamp();
  progress jsonb; more boolean; progressed boolean:=false; transitioned integer:=0;
  n_usage integer:=0; n_receipts integer:=0; n_quotas integer:=0; n_set_quotas integer:=0;
  n_attempts integer:=0; n_tombstones integer:=0; n_aged integer:=0;
  aged_tools text[]; aged_ids uuid[];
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
    END IF;
  END IF;
  IF n_usage<p_limit OR n_receipts<p_limit THEN
    -- Lock up to 100 active installations that own the oldest aged rows. Busy
    -- installations are skipped, as concurrent ingestion holds the same row lock.
    SELECT coalesce(array_agg(l.tool_id),'{}'),coalesce(array_agg(l.installation_id),'{}')
      INTO aged_tools,aged_ids
    FROM (
      SELECT i.tool_id,i.installation_id FROM app_tracking.reporting_installations i
      WHERE i.state='active' AND (i.tool_id,i.installation_id) IN (
        (SELECT tool_id,installation_id FROM app_tracking.usage_counts
          WHERE day<=now_at::date-90 ORDER BY day LIMIT p_limit)
        UNION
        (SELECT tool_id,installation_id FROM app_tracking.telemetry_batches
          WHERE received_at<=now_at-interval '90 days' ORDER BY received_at LIMIT p_limit))
      ORDER BY i.tool_id,i.installation_id
      LIMIT least(p_limit,100)
      FOR UPDATE OF i SKIP LOCKED
    ) l;
    IF cardinality(aged_ids)>0 THEN
      progressed:=true;
      IF n_usage<p_limit THEN
        DELETE FROM app_tracking.usage_counts WHERE ctid IN (
          SELECT u.ctid FROM app_tracking.usage_counts u
          WHERE u.day<=now_at::date-90
            AND (u.tool_id,u.installation_id) IN (SELECT * FROM unnest(aged_tools,aged_ids))
          ORDER BY u.day LIMIT p_limit-n_usage);
        GET DIAGNOSTICS n_aged=ROW_COUNT;
        n_usage:=n_usage+n_aged;
      END IF;
      IF n_usage<p_limit THEN
        -- Contributions whose receipt aged out before their usage day did.
        DELETE FROM app_tracking.usage_counts WHERE ctid IN (
          SELECT u.ctid FROM app_tracking.telemetry_batches b
          JOIN app_tracking.usage_counts u ON u.tool_id=b.tool_id
            AND u.installation_id=b.installation_id AND u.batch_id=b.batch_id
          WHERE b.received_at<=now_at-interval '90 days'
            AND (b.tool_id,b.installation_id) IN (SELECT * FROM unnest(aged_tools,aged_ids))
          ORDER BY b.received_at LIMIT p_limit-n_usage);
        GET DIAGNOSTICS n_aged=ROW_COUNT;
        n_usage:=n_usage+n_aged;
      END IF;
      IF n_receipts<p_limit THEN
        DELETE FROM app_tracking.telemetry_batches WHERE ctid IN (
          SELECT t.ctid FROM app_tracking.telemetry_batches t
          WHERE t.received_at<=now_at-interval '90 days'
            AND (t.tool_id,t.installation_id) IN (SELECT * FROM unnest(aged_tools,aged_ids))
            AND NOT EXISTS(SELECT FROM app_tracking.usage_counts u WHERE u.tool_id=t.tool_id
              AND u.installation_id=t.installation_id AND u.batch_id=t.batch_id)
          ORDER BY t.received_at LIMIT p_limit-n_receipts);
        GET DIAGNOSTICS n_aged=ROW_COUNT;
        n_receipts:=n_receipts+n_aged;
      END IF;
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
