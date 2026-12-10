-- SPDX-License-Identifier: MIT OR Apache-2.0
-- Removing an identity invalidates only the months it could have contributed to.
-- Only identities with an enabled history permission feed private or public
-- summaries, and only from that permission's eligible_from date. Identities
-- without such a permission, including tombstones whose permission was already
-- removed on deactivation, leave finalized months untouched and take no lock.
CREATE OR REPLACE FUNCTION app_tracking.history_identity_removed_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE stream_name text; identity_id text; removed boolean; eligible date;
BEGIN
  IF TG_TABLE_NAME='reporting_installations' THEN
    stream_name:='legacy';
    identity_id:=OLD.installation_id::text;
    removed:=TG_OP='DELETE' OR (OLD.state='active' AND NEW.state<>'active');
  ELSE
    stream_name:='events';
    identity_id:=OLD.installation_id;
    removed:=TG_OP='DELETE' OR (OLD.active AND NOT NEW.active);
  END IF;
  IF NOT removed THEN RETURN NULL; END IF;
  DELETE FROM app_tracking.history_permissions_v1
    WHERE tool_id=OLD.tool_id AND stream=stream_name AND installation_id=identity_id
    RETURNING CASE WHEN enabled THEN eligible_from END INTO eligible;
  IF eligible IS NOT NULL AND eligible<=OLD.last_activity_at::date THEN
    PERFORM app_tracking.invalidate_history_v1(OLD.tool_id,stream_name,eligible,OLD.last_activity_at::date);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app_tracking.history_identity_removed_v1() FROM PUBLIC;
