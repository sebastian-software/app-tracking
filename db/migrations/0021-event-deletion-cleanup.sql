-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Event deletion removes the installation's quota rows and keeps only a minimal
-- tombstone. Scheduled maintenance finishes a pending purge without the client,
-- and day quotas are kept only while ingestion can still read them.

-- A tombstone keeps tool, ID, token hash, active flag, and deactivation time.
-- Active installations still always carry their consent time and mode.
ALTER TABLE app_tracking.event_installations_v1
  ALTER COLUMN consented_at DROP NOT NULL,
  ALTER COLUMN mode DROP NOT NULL;
-- Updating only these columns fires neither the history nor the profile trigger.
UPDATE app_tracking.event_installations_v1 SET consented_at=NULL,mode=NULL WHERE NOT active;
ALTER TABLE app_tracking.event_installations_v1 ADD CONSTRAINT event_installations_active_details
  CHECK(NOT active OR (consented_at IS NOT NULL AND mode IS NOT NULL));
-- Existing tombstones no longer keep per-day quota rows.
DELETE FROM app_tracking.event_quotas_v1 q USING app_tracking.event_installations_v1 i
  WHERE q.tool_id=i.tool_id AND q.principal=i.installation_id AND NOT i.active;
-- Finds pending purges for maintenance and the operations health check.
CREATE INDEX event_installations_inactive ON app_tracking.event_installations_v1(last_activity_at)
  WHERE NOT active;

CREATE OR REPLACE FUNCTION app_tracking.delete_events_v1(p_tool text,p_id text,p_token_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item app_tracking.event_installations_v1%ROWTYPE;
BEGIN
  SELECT * INTO item FROM app_tracking.event_installations_v1 WHERE tool_id=p_tool AND installation_id=p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','installation_not_found'); END IF;
  IF p_token_hash IS NULL OR item.token_hash<>p_token_hash THEN RETURN jsonb_build_object('error','unauthorized'); END IF;
  -- Repeating deletion does not renew the tombstone.
  UPDATE app_tracking.event_installations_v1 SET active=false,consented_at=NULL,mode=NULL,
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

-- Each step stays within its existing page bound, so one call still removes at
-- most p_limit*64 counts plus p_limit batches, tombstones, and quota rows.
CREATE OR REPLACE FUNCTION app_tracking.maintain_events_v1(p_limit integer DEFAULT 100)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE removed integer; next_removed integer;
  today integer:=floor(extract(epoch FROM clock_timestamp())/86400)::integer;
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
        WHERE received_at<=clock_timestamp()-interval '90 days' LIMIT p_limit)
    ) due ORDER BY priority LIMIT p_limit);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  removed:=removed+next_removed;
  DELETE FROM app_tracking.event_installations_v1 i WHERE (tool_id,installation_id) IN
    (SELECT tool_id,installation_id FROM app_tracking.event_installations_v1 e WHERE e.last_activity_at<=clock_timestamp()-interval '90 days'
      AND NOT EXISTS(SELECT FROM app_tracking.event_batches_v1 b WHERE b.tool_id=e.tool_id AND b.installation_id=e.installation_id) LIMIT p_limit);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  removed:=removed+next_removed;
  -- Ingestion accepts days today-6 through today; one extra day covers the
  -- UTC rollover. Older quota rows are never read again.
  DELETE FROM app_tracking.event_quotas_v1 WHERE ctid IN
    (SELECT ctid FROM app_tracking.event_quotas_v1 WHERE day<today-7 LIMIT p_limit);
  GET DIAGNOSTICS next_removed=ROW_COUNT;
  RETURN removed+next_removed;
END $$;

REVOKE ALL ON FUNCTION app_tracking.delete_events_v1(text,text,text),
  app_tracking.maintain_events_v1(integer) FROM PUBLIC;
