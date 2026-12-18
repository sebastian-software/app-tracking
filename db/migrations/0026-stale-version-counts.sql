-- SPDX-License-Identifier: MIT OR Apache-2.0
-- A subset of the existing HTTP total keeps older readers and writers compatible.
ALTER TABLE app_tracking.service_requests_v1
  ADD COLUMN stale_count bigint NOT NULL DEFAULT 0,
  ADD CONSTRAINT service_request_stale_subset
    CHECK (stale_count BETWEEN 0 AND count AND (status IN (200,304) OR stale_count=0));

CREATE FUNCTION app_tracking.count_stale_version_request_v1(
  p_tool text, p_distribution text, p_channel text, p_status integer,
  p_version text, p_platform text, p_ci boolean, p_nodejs integer, p_pair text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE result jsonb;
BEGIN
  IF p_status IS NULL OR p_status NOT IN (200,304) THEN
    RETURN jsonb_build_object('error','invalid_request');
  END IF;
  -- Validate and count the route and optional breakdowns exactly once. The
  -- base row remains locked until the subset has been recorded as well.
  result := app_tracking.count_tool_service_request_v1(
    p_tool,p_distribution,p_channel,p_status,p_version,p_platform,p_ci,p_nodejs,p_pair);
  IF result->>'status' IS DISTINCT FROM 'counted' THEN RETURN result; END IF;
  UPDATE app_tracking.service_requests_v1
    SET stale_count=least(stale_count+1,count)
    WHERE day=(statement_timestamp() AT TIME ZONE 'UTC')::date AND tool_id=p_tool
      AND distribution=p_distribution AND channel=p_channel AND status=p_status;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing_service_count'; END IF;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION app_tracking.count_stale_version_request_v1(text,text,text,integer,text,text,boolean,integer,text) FROM PUBLIC;

-- Include the subset alongside each status total in the existing admin report.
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
      'distribution',distribution,'channel',channel,'status',status,'count',count::text,'stale_count',stale_count::text)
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
