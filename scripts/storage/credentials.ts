// GitHub Actions expands a missing secret to an empty string. Fail closed even
// if the caller also has a migration credential.
export function maintenanceDatabaseUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  return env.MAINTENANCE_DATABASE_URL?.trim() || undefined;
}
