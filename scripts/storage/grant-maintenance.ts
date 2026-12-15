import { psql, quote } from "./psql.ts";

export type GrantQuery = (url: string, sql: string) => Promise<string>;

export const MAINTENANCE_FUNCTIONS = [
  "app_tracking.maintain_v1(integer)",
  "app_tracking.maintain_events_v1(integer)",
  "app_tracking.maintain_service_requests_v1(integer)",
  "app_tracking.maintain_history_v1()",
  "app_tracking.maintain_profiles_v1()",
  "app_tracking.operations_health_v1()",
] as const;

export async function grantMaintenance(
  url: string,
  role: string,
  query: GrantQuery = psql,
): Promise<void> {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(role)) throw new Error("Invalid maintenance role");
  const allowedRegprocedures = MAINTENANCE_FUNCTIONS.map((fn) => `${quote(fn)}::regprocedure`).join(
    ", ",
  );
  // Create the LOGIN role separately. It must have no inherited roles, no table
  // privileges, and no EXECUTE outside the bounded maintenance/operations functions.
  await query(
    url,
    `BEGIN;
    DO $check$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=${quote(role)} AND rolcanlogin AND NOT rolsuper
        AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls)
        OR EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=${quote(role)})
        OR EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='app_tracking' AND c.relkind IN ('r','v','m','p','f')
          AND has_table_privilege(${quote(role)},c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
        OR EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='app_tracking'
          AND p.oid NOT IN (${allowedRegprocedures})
          AND has_function_privilege(${quote(role)},p.oid,'EXECUTE'))
      THEN RAISE EXCEPTION 'maintenance_role_must_be_unprivileged'; END IF;
    END $check$;
    GRANT USAGE ON SCHEMA app_tracking TO "${role}";
    GRANT EXECUTE ON FUNCTION ${MAINTENANCE_FUNCTIONS.join(", ")} TO "${role}";
    COMMIT;`,
  );
}

if (import.meta.main) {
  try {
    const url = process.env.MIGRATION_DATABASE_URL,
      role = process.env.MAINTENANCE_ROLE;
    if (!url || !role) throw new Error("Migration URL and maintenance role are required");
    await grantMaintenance(url, role);
    console.log("Maintenance function grants applied. Verify effective permissions before use.");
  } catch {
    console.error("Maintenance grant failed; inspect privately.");
    process.exitCode = 1;
  }
}
