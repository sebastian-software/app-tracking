-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Raise the daily pre-registration deletion tombstone cap from 10,000 to
-- 100,000 per tool and UTC day. This gives legitimate deletions of
-- never-registered installations more headroom on busy days. Tombstones still
-- expire after 14 days, so a 14-day window touches at most 15 UTC days and
-- keeps at most 1,500,000 unexpired tombstones per tool, plus rows waiting for
-- the hourly cleanup.

-- Keep the stored counter range equal to the cap enforced below (100,000).
ALTER TABLE app_tracking.event_tombstone_quotas_v1
  DROP CONSTRAINT event_tombstone_quotas_v1_count_check,
  ADD CONSTRAINT event_tombstone_quotas_v1_count_check CHECK (count BETWEEN 1 AND 100000);

-- Unchanged from 0023-deletion-tombstones.sql except for the named daily cap.
CREATE OR REPLACE FUNCTION app_tracking.delete_events_v1(p_tool text, p_id text, p_token_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE
  -- Daily pre-registration tombstones per tool; matches the quota table CHECK.
  daily_tombstone_limit CONSTANT integer := 100000;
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
        WHERE q.count < daily_tombstone_limit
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

REVOKE ALL ON FUNCTION app_tracking.delete_events_v1(text,text,text) FROM PUBLIC;
