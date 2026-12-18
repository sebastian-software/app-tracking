import { psql, quote } from "./psql.ts";

export type GrantQuery = (url: string, sql: string) => Promise<string>;

export const RUNTIME_FUNCTIONS = [
  "app_tracking.count_version_request_v1(text,text,text,integer)",
  "app_tracking.count_stale_version_request_v1(text,text,text,integer,text,text,boolean,integer,text)",
  "app_tracking.count_tool_service_request_v1(text,text,text,integer,text,text,boolean,integer,text)",
  "app_tracking.count_palamedes_version_request_v1(text,text,integer,text)",
  "app_tracking.count_palamedes_platform_request_v1(text,text,integer,text,text)",
  "app_tracking.count_palamedes_context_request_v1(text,text,integer,text,text,boolean,integer)",
  "app_tracking.count_palamedes_repository_device_request_v1(text,text,integer,text,text,boolean,integer,text)",
  "app_tracking.register_installation_v1(text,uuid,text,text,timestamptz,text)",
  "app_tracking.accept_batch_v1(text,uuid,text,uuid,text,text,jsonb)",
  "app_tracking.delete_installation_v1(text,uuid,text)",
  "app_tracking.accept_events_v1(text,text,text,text,bigint,text,text,text,jsonb)",
  "app_tracking.delete_events_v1(text,text,text)",
  "app_tracking.set_history_permission_v1(text,text,text,text,boolean,bigint)",
  "app_tracking.set_public_permission_v1(text,text,text,text,boolean,bigint)",
  "app_tracking.set_profile_link_v1(text,text,text,boolean,bigint,text,text)",
  "app_tracking.reset_profile_v1(text,text)",
] as const;

// Superseded v0 functions are excluded from runtime and only temporarily granted to
// the isolated storage proof role when exercising the synthetic proof endpoint.
export const LEGACY_PROOF_FUNCTIONS = [
  "app_tracking.register_installation(text,uuid,text,text,timestamptz,text)",
  "app_tracking.accept_batch(text,uuid,text,uuid,text,jsonb)",
  "app_tracking.revoke_installation(text,uuid,text)",
] as const;

function validateRole(role: string): void {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role)) throw new Error("Invalid runtime role");
}

export async function grantRuntime(
  url: string,
  role: string,
  query: GrantQuery = psql,
): Promise<void> {
  validateRole(role);
  const allowedRegprocedures = RUNTIME_FUNCTIONS.map((fn) => `${quote(fn)}::regprocedure`).join(
    ", ",
  );
  // Create the LOGIN role separately. It must have no inherited broad privileges,
  // no direct table access, and no EXECUTE outside the fixed v1 runtime allowlist.
  await query(
    url,
    `BEGIN;
    DO $check$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=${quote(role)} AND rolcanlogin AND NOT rolsuper
        AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls
        AND rolconfig @> ARRAY['statement_timeout=2500ms', 'lock_timeout=1500ms'])
        OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=${quote(role)})
        OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='app_tracking' AND c.relkind IN ('r','v','m','p','f')
          AND has_table_privilege(${quote(role)},c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
      THEN RAISE EXCEPTION 'runtime_role_must_be_unprivileged'; END IF;
    END $check$;
    REVOKE EXECUTE ON FUNCTION ${LEGACY_PROOF_FUNCTIONS.join(", ")} FROM "${role}";
    DO $check$ BEGIN
      IF EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname='app_tracking'
        AND p.oid NOT IN (${allowedRegprocedures})
        AND has_function_privilege(${quote(role)},p.oid,'EXECUTE'))
      THEN RAISE EXCEPTION 'runtime_role_must_be_unprivileged'; END IF;
    END $check$;
    GRANT USAGE ON SCHEMA app_tracking TO "${role}";
    GRANT EXECUTE ON FUNCTION ${RUNTIME_FUNCTIONS.join(", ")} TO "${role}";
    COMMIT;`,
  );
}

export async function grantProof(
  url: string,
  role: string,
  query: GrantQuery = psql,
): Promise<void> {
  await grantRuntime(url, role, query);
  await query(url, `GRANT EXECUTE ON FUNCTION ${LEGACY_PROOF_FUNCTIONS.join(", ")} TO "${role}";`);
}

export async function revokeProof(
  url: string,
  role: string,
  query: GrantQuery = psql,
): Promise<void> {
  await grantRuntime(url, role, query);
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
