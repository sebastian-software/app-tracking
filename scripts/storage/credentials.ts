// GitHub Actions expands a missing secret to an empty string. Treat empty and
// whitespace-only values as unset so the fallback credential still applies.
export function maintenanceDatabaseUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  for (const name of ["MAINTENANCE_DATABASE_URL", "MIGRATION_DATABASE_URL"]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}
