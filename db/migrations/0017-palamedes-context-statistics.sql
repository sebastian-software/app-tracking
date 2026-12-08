-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Keep CI and Node.js major counts independent of platform and tool versions.
CREATE TABLE app_tracking.palamedes_context_requests_v1 (
  day date NOT NULL,
  context text NOT NULL CHECK(context ~ '^(ci/(yes|no)|nodejs/[1-9][0-9]{0,2})$'),
  count bigint NOT NULL CHECK(count BETWEEN 1 AND 1000000000000),
  PRIMARY KEY(day,context)
);
REVOKE ALL ON app_tracking.palamedes_context_requests_v1 FROM PUBLIC;

CREATE FUNCTION app_tracking.count_palamedes_context_request_v1(
  p_distribution text,p_channel text,p_status integer,p_version text,p_platform text,
  p_ci boolean,p_nodejs integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE today date:=(statement_timestamp() AT TIME ZONE 'UTC')::date; result jsonb;
BEGIN
  IF p_ci IS NULL OR (p_nodejs IS NOT NULL AND p_nodejs NOT BETWEEN 1 AND 999) THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;
  SELECT app_tracking.count_palamedes_platform_request_v1(
    p_distribution,p_channel,p_status,p_version,p_platform
  ) INTO result;
  IF result->>'status' IS DISTINCT FROM 'counted' THEN RETURN result; END IF;

  INSERT INTO app_tracking.palamedes_context_requests_v1 AS c
  SELECT today,context,1 FROM (VALUES
    (CASE WHEN p_ci THEN 'ci/yes' ELSE 'ci/no' END),
    ('nodejs/'||p_nodejs)
  ) AS signal(context)
  WHERE context IS NOT NULL
  ORDER BY context
  ON CONFLICT(day,context) DO UPDATE SET count=least(c.count+1,1000000000000);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION app_tracking.count_palamedes_context_request_v1(text,text,integer,text,text,boolean,integer) FROM PUBLIC;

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
  RETURN result || jsonb_build_object('palamedes_versions',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('version',version,'count',request_count::text)
      ORDER BY string_to_array(version,'.')::integer[] DESC),'[]'::jsonb)
     FROM (
       SELECT version,sum(count) AS request_count
       FROM app_tracking.palamedes_version_requests_v1
       WHERE p_tool IN ('all','palamedes') AND day>=first_day AND day<p_until
       GROUP BY version
     ) AS totals),
    'palamedes_platforms',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('platform',platform,'count',request_count::text)
      ORDER BY request_count DESC,platform),'[]'::jsonb)
     FROM (
       SELECT platform,sum(count) AS request_count
       FROM app_tracking.palamedes_platform_requests_v1
       WHERE p_tool IN ('all','palamedes') AND day>=first_day AND day<p_until
       GROUP BY platform
     ) AS platform_totals),
    'palamedes_context',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('context',context,'count',request_count::text)
      ORDER BY context),'[]'::jsonb)
     FROM (
       SELECT context,sum(count) AS request_count
       FROM app_tracking.palamedes_context_requests_v1
       WHERE p_tool IN ('all','palamedes') AND day>=first_day AND day<p_until
       GROUP BY context
     ) AS context_totals));
END $$;

CREATE OR REPLACE FUNCTION app_tracking.maintain_service_requests_v1(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE removed integer; removed_versions integer; removed_platforms integer; removed_context integer;
  retained date:=((statement_timestamp() AT TIME ZONE 'UTC')::date-interval '24 months')::date;
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid_limit'; END IF;
  WITH expired AS (
    SELECT ctid FROM app_tracking.service_requests_v1 WHERE day<retained
    ORDER BY day LIMIT p_limit FOR UPDATE SKIP LOCKED
  ) DELETE FROM app_tracking.service_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
  GET DIAGNOSTICS removed=ROW_COUNT;
  WITH expired AS (
    SELECT ctid FROM app_tracking.palamedes_version_requests_v1 WHERE day<retained
    ORDER BY day LIMIT p_limit-removed FOR UPDATE SKIP LOCKED
  ) DELETE FROM app_tracking.palamedes_version_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
  GET DIAGNOSTICS removed_versions=ROW_COUNT;
  WITH expired AS (
    SELECT ctid FROM app_tracking.palamedes_platform_requests_v1 WHERE day<retained
    ORDER BY day LIMIT p_limit-removed-removed_versions FOR UPDATE SKIP LOCKED
  ) DELETE FROM app_tracking.palamedes_platform_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
  GET DIAGNOSTICS removed_platforms=ROW_COUNT;
  WITH expired AS (
    SELECT ctid FROM app_tracking.palamedes_context_requests_v1 WHERE day<retained
    ORDER BY day LIMIT p_limit-removed-removed_versions-removed_platforms FOR UPDATE SKIP LOCKED
  ) DELETE FROM app_tracking.palamedes_context_requests_v1 WHERE ctid IN (SELECT ctid FROM expired);
  GET DIAGNOSTICS removed_context=ROW_COUNT;
  RETURN removed+removed_versions+removed_platforms+removed_context;
END $$;
