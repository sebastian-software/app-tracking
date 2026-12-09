-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Generalize extended update-request service statistics to all catalog tools.
CREATE TABLE app_tracking.tool_version_requests_v1 (
  tool_id text NOT NULL CHECK(tool_id IN ('ardo','dalo','palamedes')),
  day date NOT NULL,
  version text NOT NULL CHECK(version ~ '^(0|[1-9][0-9]{0,3})([.](0|[1-9][0-9]{0,3})){2}$'),
  count bigint NOT NULL CHECK(count BETWEEN 1 AND 1000000000000),
  PRIMARY KEY(tool_id,day,version)
);
REVOKE ALL ON app_tracking.tool_version_requests_v1 FROM PUBLIC;

CREATE TABLE app_tracking.tool_platform_requests_v1 (
  tool_id text NOT NULL CHECK(tool_id IN ('ardo','dalo','palamedes')),
  day date NOT NULL,
  platform text NOT NULL CHECK(platform ~ '^((macos|windows|linux-(ubuntu|debian|fedora|arch|alpine|nixos|rhel|centos|rocky|opensuse|linuxmint|pop))/(unknown|(0|[1-9][0-9]{0,4})([.](0|[1-9][0-9]{0,4})){0,2})|(linux|other)/unknown)$'),
  count bigint NOT NULL CHECK(count BETWEEN 1 AND 1000000000000),
  PRIMARY KEY(tool_id,day,platform)
);
REVOKE ALL ON app_tracking.tool_platform_requests_v1 FROM PUBLIC;

CREATE TABLE app_tracking.tool_context_requests_v1 (
  tool_id text NOT NULL CHECK(tool_id IN ('ardo','dalo','palamedes')),
  day date NOT NULL,
  context text NOT NULL CHECK(context ~ '^(ci/(yes|no)|nodejs/[1-9][0-9]{0,2})$'),
  count bigint NOT NULL CHECK(count BETWEEN 1 AND 1000000000000),
  PRIMARY KEY(tool_id,day,context)
);
REVOKE ALL ON app_tracking.tool_context_requests_v1 FROM PUBLIC;

CREATE TABLE app_tracking.tool_repository_devices_v1 (
  tool_id text NOT NULL CHECK(tool_id IN ('ardo','dalo','palamedes')),
  day date NOT NULL,
  pair_hash bytea NOT NULL CHECK(octet_length(pair_hash)=32),
  PRIMARY KEY(tool_id,day,pair_hash)
);
CREATE INDEX tool_repository_devices_v1_day_idx ON app_tracking.tool_repository_devices_v1 (day);
REVOKE ALL ON app_tracking.tool_repository_devices_v1 FROM PUBLIC;

-- Migrate existing historical Palamedes statistics into the generic tables.
INSERT INTO app_tracking.tool_version_requests_v1 (tool_id,day,version,count)
SELECT 'palamedes',day,version,count FROM app_tracking.palamedes_version_requests_v1
ON CONFLICT(tool_id,day,version)
  DO UPDATE SET count=least(app_tracking.tool_version_requests_v1.count+EXCLUDED.count,1000000000000);

INSERT INTO app_tracking.tool_platform_requests_v1 (tool_id,day,platform,count)
SELECT 'palamedes',day,platform,count FROM app_tracking.palamedes_platform_requests_v1
ON CONFLICT(tool_id,day,platform)
  DO UPDATE SET count=least(app_tracking.tool_platform_requests_v1.count+EXCLUDED.count,1000000000000);

INSERT INTO app_tracking.tool_context_requests_v1 (tool_id,day,context,count)
SELECT 'palamedes',day,context,count FROM app_tracking.palamedes_context_requests_v1
ON CONFLICT(tool_id,day,context)
  DO UPDATE SET count=least(app_tracking.tool_context_requests_v1.count+EXCLUDED.count,1000000000000);

INSERT INTO app_tracking.tool_repository_devices_v1 (tool_id,day,pair_hash)
SELECT 'palamedes',day,pair_hash FROM app_tracking.palamedes_repository_devices_v1
ON CONFLICT DO NOTHING;

-- Add the `mcp` command category to Dalo's opt-in CLI invocation catalog.
UPDATE app_tracking.event_catalog_v1
SET metrics='{"cli.invocation":{"collection":"opt_in","dimensions":{"command":["init","install","migrate","project","promote","target","source","agent","plugin","tool","hook","binary","plan","team","status","next","sync","autosync","adopt","resolve","doctor","audit","approve","instructions","mcp","other"]},"system":"full","project":true}}'::jsonb
WHERE tool_id='dalo';

CREATE FUNCTION app_tracking.count_tool_service_request_v1(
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
  IF p_version IS NOT NULL AND p_version !~ '^(0|[1-9][0-9]{0,3})([.](0|[1-9][0-9]{0,3})){2}$' THEN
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

  IF p_version IS NOT NULL THEN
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
  END IF;

  IF p_platform IS NOT NULL THEN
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
  END IF;

  IF p_ci IS NOT NULL THEN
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
  END IF;

  IF p_ci IS NOT NULL AND p_pair IS NOT NULL AND length(p_pair)=64 AND p_pair ~ '^[0-9a-f]+$' THEN
    pair:=decode(p_pair,'hex');
    PERFORM pg_advisory_xact_lock(741391623,lock_key);
    IF (SELECT count(*) FROM app_tracking.tool_repository_devices_v1 WHERE tool_id=p_tool AND day=today)<4096 THEN
      INSERT INTO app_tracking.tool_repository_devices_v1 VALUES(p_tool,today,pair) ON CONFLICT DO NOTHING;
    END IF;
  END IF;

  RETURN result;
END $$;
REVOKE ALL ON FUNCTION app_tracking.count_tool_service_request_v1(text,text,text,integer,text,text,boolean,integer,text) FROM PUBLIC;

-- Keep legacy Palamedes write entry points working seamlessly during rollout/rollback.
CREATE OR REPLACE FUNCTION app_tracking.count_palamedes_version_request_v1(
  p_distribution text,p_channel text,p_status integer,p_version text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
BEGIN
  IF p_version IS NULL THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  RETURN app_tracking.count_tool_service_request_v1('palamedes',p_distribution,p_channel,p_status,p_version,NULL,NULL,NULL,NULL);
END $$;

CREATE OR REPLACE FUNCTION app_tracking.count_palamedes_platform_request_v1(
  p_distribution text,p_channel text,p_status integer,p_version text,p_platform text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
BEGIN
  IF p_version IS NULL OR p_platform IS NULL THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  RETURN app_tracking.count_tool_service_request_v1('palamedes',p_distribution,p_channel,p_status,p_version,p_platform,NULL,NULL,NULL);
END $$;

CREATE OR REPLACE FUNCTION app_tracking.count_palamedes_context_request_v1(
  p_distribution text,p_channel text,p_status integer,p_version text,p_platform text,
  p_ci boolean,p_nodejs integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
BEGIN
  IF p_version IS NULL OR p_platform IS NULL OR p_ci IS NULL THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  RETURN app_tracking.count_tool_service_request_v1('palamedes',p_distribution,p_channel,p_status,p_version,p_platform,p_ci,p_nodejs,NULL);
END $$;

CREATE OR REPLACE FUNCTION app_tracking.count_palamedes_repository_device_request_v1(
  p_distribution text,p_channel text,p_status integer,p_version text,p_platform text,
  p_ci boolean,p_nodejs integer,p_pair text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
BEGIN
  IF p_version IS NULL OR p_platform IS NULL OR p_ci IS NULL THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  RETURN app_tracking.count_tool_service_request_v1('palamedes',p_distribution,p_channel,p_status,p_version,p_platform,p_ci,p_nodejs,p_pair);
END $$;

CREATE OR REPLACE FUNCTION app_tracking.admin_service_requests_v1(p_from date,p_until date,p_tool text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE today date:=(statement_timestamp() AT TIME ZONE 'UTC')::date;
  retained date:=(today-interval '24 months')::date; first_day date; result jsonb;
BEGIN
  IF p_from IS NULL OR p_until IS NULL OR p_until<=p_from OR p_until-p_from>90
    OR p_until>today+1 OR p_tool IS NULL OR p_tool NOT IN ('all','ardo','dalo','palamedes') THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;
  first_day:=greatest(p_from,retained);
  IF p_until<=first_day THEN
    RETURN jsonb_build_object('error','outside_retention','retained_from',retained);
  END IF;
  SELECT jsonb_build_object('schema_version',1,
    'period',jsonb_build_object('from',p_from,'until',p_until,'covered_from',first_day),
    'scope',jsonb_build_object('tool',p_tool),
    'coverage',jsonb_build_object('unit','origin_version_requests','retained_from',retained,
      'clipped',first_day<>p_from),
    'rows',coalesce(jsonb_agg(jsonb_build_object('day',day,'tool_id',tool_id,
      'distribution',distribution,'channel',channel,'status',status,'count',count::text)
      ORDER BY day,tool_id,distribution,status),'[]'::jsonb)) INTO result
  FROM app_tracking.service_requests_v1
  WHERE day>=first_day AND day<p_until AND (p_tool='all' OR tool_id=p_tool);
  RETURN result || jsonb_build_object(
    'versions',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('tool_id',tool_id,'version',version,'count',request_count::text)
      ORDER BY tool_id,string_to_array(version,'.')::integer[] DESC),'[]'::jsonb)
     FROM (
       SELECT tool_id,version,sum(count) AS request_count
       FROM app_tracking.tool_version_requests_v1
       WHERE (p_tool='all' OR tool_id=p_tool) AND day>=first_day AND day<p_until
       GROUP BY tool_id,version
     ) AS totals),
    'platforms',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('platform',platform,'count',request_count::text)
      ORDER BY request_count DESC,platform),'[]'::jsonb)
     FROM (
       SELECT platform,sum(count) AS request_count
       FROM app_tracking.tool_platform_requests_v1
       WHERE (p_tool='all' OR tool_id=p_tool) AND day>=first_day AND day<p_until
       GROUP BY platform
     ) AS platform_totals),
    'context',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('context',context,'count',request_count::text)
      ORDER BY context),'[]'::jsonb)
     FROM (
       SELECT context,sum(count) AS request_count
       FROM app_tracking.tool_context_requests_v1
       WHERE (p_tool='all' OR tool_id=p_tool) AND day>=first_day AND day<p_until
       GROUP BY context
     ) AS context_totals),
    'repository_devices',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('tool_id',tool_id,'count',pair_count::text)
      ORDER BY tool_id),'[]'::jsonb)
     FROM (
       SELECT tool_id,count(DISTINCT pair_hash) AS pair_count
       FROM app_tracking.tool_repository_devices_v1
       WHERE (p_tool='all' OR tool_id=p_tool) AND day>=greatest(first_day,today-29) AND day<p_until
       GROUP BY tool_id
     ) AS pair_totals));
END $$;

CREATE OR REPLACE FUNCTION app_tracking.maintain_service_requests_v1(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE remaining integer; n integer;
  retained date:=((statement_timestamp() AT TIME ZONE 'UTC')::date-interval '24 months')::date;
  pair_retained date:=(statement_timestamp() AT TIME ZONE 'UTC')::date-29;
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid_limit'; END IF;
  remaining:=p_limit;

  WITH expired AS (
    SELECT ctid FROM app_tracking.service_requests_v1 WHERE day<retained
    ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
  ) DELETE FROM app_tracking.service_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
  GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;

  IF remaining>0 THEN
    WITH expired AS (
      SELECT ctid FROM app_tracking.tool_version_requests_v1 WHERE day<retained
      ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
    ) DELETE FROM app_tracking.tool_version_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
    GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;
  END IF;

  IF remaining>0 THEN
    WITH expired AS (
      SELECT ctid FROM app_tracking.tool_platform_requests_v1 WHERE day<retained
      ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
    ) DELETE FROM app_tracking.tool_platform_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
    GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;
  END IF;

  IF remaining>0 THEN
    WITH expired AS (
      SELECT ctid FROM app_tracking.tool_context_requests_v1 WHERE day<retained
      ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
    ) DELETE FROM app_tracking.tool_context_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
    GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;
  END IF;

  IF remaining>0 THEN
    WITH expired AS (
      SELECT ctid FROM app_tracking.tool_repository_devices_v1 WHERE day<pair_retained
      ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
    ) DELETE FROM app_tracking.tool_repository_devices_v1 WHERE ctid IN (SELECT ctid FROM expired);
    GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;
  END IF;

  -- Prune any remaining expired rows in legacy Palamedes tables.
  IF remaining>0 THEN
    WITH expired AS (
      SELECT ctid FROM app_tracking.palamedes_version_requests_v1 WHERE day<retained
      ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
    ) DELETE FROM app_tracking.palamedes_version_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
    GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;
  END IF;

  IF remaining>0 THEN
    WITH expired AS (
      SELECT ctid FROM app_tracking.palamedes_platform_requests_v1 WHERE day<retained
      ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
    ) DELETE FROM app_tracking.palamedes_platform_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
    GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;
  END IF;

  IF remaining>0 THEN
    WITH expired AS (
      SELECT ctid FROM app_tracking.palamedes_context_requests_v1 WHERE day<retained
      ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
    ) DELETE FROM app_tracking.palamedes_context_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
    GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;
  END IF;

  IF remaining>0 THEN
    WITH expired AS (
      SELECT ctid FROM app_tracking.palamedes_repository_devices_v1 WHERE day<pair_retained
      ORDER BY day LIMIT remaining FOR UPDATE SKIP LOCKED
    ) DELETE FROM app_tracking.palamedes_repository_devices_v1 WHERE ctid IN (SELECT ctid FROM expired);
    GET DIAGNOSTICS n=ROW_COUNT; remaining:=remaining-n;
  END IF;

  RETURN p_limit-remaining;
END $$;
