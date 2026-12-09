import { psql, quote } from "./psql.ts";

export async function grantRuntime(url: string, role: string): Promise<void> {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role)) throw new Error("Invalid runtime role");
  // Create the LOGIN role separately. It must have no inherited broad privileges.
  await psql(
    url,
    `DO $check$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=${quote(role)} AND NOT rolsuper
      AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
      AND rolconfig @> ARRAY['statement_timeout=2500ms', 'lock_timeout=1500ms'])
      OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=${quote(role)})
      OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='app_tracking' AND p.proname IN ('admin_usage_v1','admin_events_v1','admin_history_v1','public_usage_v1','admin_profiles_v1','admin_service_requests_v1')
        AND has_function_privilege(${quote(role)},p.oid,'EXECUTE'))
    THEN RAISE EXCEPTION 'runtime_role_must_be_unprivileged'; END IF;
    END $check$;
    GRANT USAGE ON SCHEMA app_tracking TO "${role}";
    GRANT EXECUTE ON FUNCTION app_tracking.register_installation(text,uuid,text,text,timestamptz,text),
      app_tracking.count_version_request_v1(text,text,text,integer),
      app_tracking.count_tool_service_request_v1(text,text,text,integer,text,text,boolean,integer,text),
      app_tracking.count_palamedes_version_request_v1(text,text,integer,text),
      app_tracking.count_palamedes_platform_request_v1(text,text,integer,text,text),
      app_tracking.count_palamedes_context_request_v1(text,text,integer,text,text,boolean,integer),
      app_tracking.count_palamedes_repository_device_request_v1(text,text,integer,text,text,boolean,integer,text),
      app_tracking.accept_batch(text,uuid,text,uuid,text,jsonb),
      app_tracking.revoke_installation(text,uuid,text),
      app_tracking.register_installation_v1(text,uuid,text,text,timestamptz,text),
      app_tracking.accept_batch_v1(text,uuid,text,uuid,text,text,jsonb),
      app_tracking.delete_installation_v1(text,uuid,text),
      app_tracking.accept_events_v1(text,text,text,text,bigint,text,text,text,jsonb),
      app_tracking.delete_events_v1(text,text,text),
      app_tracking.set_history_permission_v1(text,text,text,text,boolean,bigint),
      app_tracking.set_public_permission_v1(text,text,text,text,boolean,bigint),
      app_tracking.set_profile_link_v1(text,text,text,boolean,bigint,text,text), app_tracking.reset_profile_v1(text,text) TO "${role}";`,
  );
}
if (import.meta.main) {
  try {
    const url = process.env.MIGRATION_DATABASE_URL,
      role = process.env.RUNTIME_ROLE;
    if (!url || !role) throw new Error("Migration URL and runtime role are required");
    await grantRuntime(url, role);
    console.log("Runtime function grants applied. Verify effective permissions before use.");
  } catch {
    console.error("Runtime grant failed; inspect privately.");
    process.exitCode = 1;
  }
}
