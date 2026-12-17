-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Keep one slow history period from blocking every later one (#257).
-- A finalization that runs into its statement or lock timeout is recorded and
-- retried with bounded backoff, while maintenance moves on to the next period. Private
-- and public candidates are computed in separate maintenance pages, so each
-- page holds the history lock for one candidate computation only.

-- No identifiers or counts: only which period failed, how often, and when it
-- may be tried again. At most two rows per retained period.
CREATE TABLE app_tracking.history_finalization_failures_v1(
  scope text NOT NULL CHECK(scope IN ('private','public')),
  month date NOT NULL CHECK(month=date_trunc('month',month)::date),
  tool_id text NOT NULL,
  stream text NOT NULL,
  metric text NOT NULL,
  mode text NOT NULL,
  attempts integer NOT NULL CHECK(attempts BETWEEN 1 AND 1000),
  -- The saved period's finalized_at as the failed attempt saw it; NULL when no
  -- period row existed. A failure applies only while the period is unchanged.
  state_at timestamptz,
  failed_at timestamptz NOT NULL,
  retry_after timestamptz NOT NULL,
  PRIMARY KEY(scope,month,tool_id,stream,metric,mode)
);
REVOKE ALL ON app_tracking.history_finalization_failures_v1 FROM PUBLIC;

-- Backoff doubles from one hour up to 16 hours. After six failures the period
-- waits until its source data has expired; finalization then records it as
-- incomplete without computing a candidate, which ends the retries. A failure
-- of a different period state (for example after a newer deletion
-- invalidation) starts a new count instead of continuing the old one.
CREATE FUNCTION app_tracking.history_finalization_failed_v1(
  p_scope text,p_month date,p_tool text,p_stream text,p_metric text,p_mode text,p_state_at timestamptz
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE now_at timestamptz:=clock_timestamp();
BEGIN
  INSERT INTO app_tracking.history_finalization_failures_v1 AS f
    VALUES(p_scope,p_month,p_tool,p_stream,p_metric,p_mode,1,p_state_at,now_at,now_at+interval '1 hour')
  ON CONFLICT(scope,month,tool_id,stream,metric,mode) DO UPDATE
    SET attempts=CASE WHEN f.state_at IS DISTINCT FROM p_state_at THEN 1
        ELSE least(f.attempts+1,1000) END,
      state_at=p_state_at,failed_at=now_at,
      retry_after=CASE WHEN f.state_at IS DISTINCT FROM p_state_at
        THEN now_at+interval '1 hour'
        WHEN f.attempts+1>=6 THEN greatest(now_at+interval '24 hours',(f.month+90)::timestamptz)
        ELSE now_at+interval '1 hour'*power(2,f.attempts) END;
END $$;

CREATE OR REPLACE FUNCTION app_tracking.maintain_private_history_v1()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE policy app_tracking.history_policy_v1%ROWTYPE; item record;
  today date:=(statement_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
  PERFORM pg_advisory_xact_lock(741391606);
  DELETE FROM app_tracking.history_periods_v1 WHERE expires_at<=statement_timestamp();
  DELETE FROM app_tracking.history_finalization_failures_v1
    WHERE month+interval '25 months'<=statement_timestamp();
  -- Once its source data has expired, a period that already has a saved state
  -- is never recomputed, so its failure record has no further use.
  DELETE FROM app_tracking.history_finalization_failures_v1 f WHERE f.month<today-89 AND (
    (f.scope='private' AND EXISTS(SELECT FROM app_tracking.history_periods_v1 h WHERE h.month=f.month
      AND h.tool_id=f.tool_id AND h.stream=f.stream AND h.metric=f.metric AND h.mode=f.mode))
    OR (f.scope='public' AND EXISTS(SELECT FROM app_tracking.public_periods_v1 p WHERE p.month=f.month
      AND p.tool_id=f.tool_id AND p.stream=f.stream AND p.metric=f.metric AND p.mode=f.mode)));
  SELECT * INTO STRICT policy FROM app_tracking.history_policy_v1 WHERE singleton;
  IF NOT policy.enabled THEN RETURN false; END IF;
  SELECT m.month::date AS month,s.tool,s.stream,s.metric,c.mode,h.finalized_at INTO item
  FROM generate_series(greatest(policy.coverage_from,(date_trunc('month',today)-interval '24 months')::date)::timestamp,
    (date_trunc('month',today)-interval '1 month')::timestamp,interval '1 month') m(month)
  CROSS JOIN (VALUES ('dalo','legacy','cli.invocation'),('palamedes','legacy','cli.invocation'),
    ('ardo','events','cli.invocation'),('dalo','events','cli.invocation'),('palamedes','events','cli.invocation'),
    ('ferriki','events','resource.download'),('ferriki','events','language.use')) s(tool,stream,metric)
  CROSS JOIN (VALUES ('local'),('ci')) c(mode)
  LEFT JOIN app_tracking.history_periods_v1 h ON h.month=m.month AND h.tool_id=s.tool AND h.stream=s.stream AND h.metric=s.metric AND h.mode=c.mode
  WHERE m.month+interval '1 month 7 days'<=today
    AND (h.month IS NULL OR (h.state='incomplete' AND h.reason='deletion' AND h.month>=today-89))
    -- A failure only defers the period state it was recorded for.
    AND NOT EXISTS(SELECT FROM app_tracking.history_finalization_failures_v1 f
      WHERE f.scope='private' AND f.month=m.month::date AND f.tool_id=s.tool AND f.stream=s.stream
        AND f.metric=s.metric AND f.mode=c.mode AND f.retry_after>statement_timestamp()
        AND f.state_at IS NOT DISTINCT FROM h.finalized_at)
  ORDER BY m.month,s.tool,s.stream,s.metric,c.mode LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;
  BEGIN
    PERFORM app_tracking.finalize_private_history_v1(item.month,item.tool,item.stream,item.metric,item.mode);
    DELETE FROM app_tracking.history_finalization_failures_v1 WHERE scope='private' AND month=item.month
      AND tool_id=item.tool AND stream=item.stream AND metric=item.metric AND mode=item.mode;
  EXCEPTION WHEN query_canceled OR lock_not_available THEN
    PERFORM app_tracking.history_finalization_failed_v1('private',item.month,item.tool,item.stream,item.metric,item.mode,item.finalized_at);
  END;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION app_tracking.maintain_history_v1()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE item record;
BEGIN
 PERFORM pg_advisory_xact_lock(741391606);
 DELETE FROM app_tracking.public_periods_v1 WHERE expires_at<=statement_timestamp();
 IF EXISTS(SELECT FROM app_tracking.history_policy_v1 WHERE singleton AND enabled AND public_enabled) THEN
  -- Every retained private period inside public coverage gets its own public
  -- page, including periods whose source data has since expired.
  SELECT h.month,h.tool_id,h.stream,h.metric,h.mode,p.finalized_at INTO item FROM app_tracking.history_periods_v1 h
  LEFT JOIN app_tracking.public_periods_v1 p USING(month,tool_id,stream,metric,mode)
  WHERE h.month>=(SELECT greatest(coverage_from,public_coverage_from) FROM app_tracking.history_policy_v1 WHERE singleton)
   AND h.expires_at>statement_timestamp() AND h.month+interval '25 months'>statement_timestamp()
   AND h.month+interval '1 month 7 days'<=CURRENT_DATE
   AND (p.month IS NULL OR (p.state='incomplete' AND p.reason='deletion' AND h.month>=CURRENT_DATE-89))
   AND NOT EXISTS(SELECT FROM app_tracking.history_finalization_failures_v1 f
     WHERE f.scope='public' AND f.month=h.month AND f.tool_id=h.tool_id AND f.stream=h.stream
       AND f.metric=h.metric AND f.mode=h.mode AND f.retry_after>statement_timestamp()
       AND f.state_at IS NOT DISTINCT FROM p.finalized_at)
  ORDER BY h.month,h.tool_id,h.stream,h.metric,h.mode LIMIT 1;
  IF FOUND THEN
   BEGIN
    PERFORM app_tracking.finalize_public_history_v1(item.month,item.tool_id,item.stream,item.metric,item.mode);
    DELETE FROM app_tracking.history_finalization_failures_v1 WHERE scope='public' AND month=item.month
      AND tool_id=item.tool_id AND stream=item.stream AND metric=item.metric AND mode=item.mode;
   EXCEPTION WHEN query_canceled OR lock_not_available THEN
    PERFORM app_tracking.history_finalization_failed_v1('public',item.month,item.tool_id,item.stream,item.metric,item.mode,item.finalized_at);
   END;
   RETURN true;
  END IF;
 END IF;
 RETURN app_tracking.maintain_private_history_v1();
END $$;

REVOKE ALL ON FUNCTION app_tracking.history_finalization_failed_v1(text,date,text,text,text,text,timestamptz),
  app_tracking.maintain_private_history_v1(),app_tracking.maintain_history_v1() FROM PUBLIC;
