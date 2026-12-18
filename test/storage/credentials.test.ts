import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { maintenanceDatabaseUrl } from "../../scripts/storage/credentials.ts";

test("the maintenance credential wins when it is set", () => {
  assert.equal(
    maintenanceDatabaseUrl({
      MAINTENANCE_DATABASE_URL: "postgresql://maintenance@db/app",
      MIGRATION_DATABASE_URL: "postgresql://migrator@db/app",
    }),
    "postgresql://maintenance@db/app",
  );
});

test("a missing or blank maintenance secret never selects the migration credential", () => {
  for (const empty of ["", "  ", undefined])
    assert.equal(
      maintenanceDatabaseUrl({
        MAINTENANCE_DATABASE_URL: empty,
        MIGRATION_DATABASE_URL: "postgresql://migrator@db/app",
      }),
      undefined,
    );
});

for (const workflow of ["operations", "retention"]) {
  test(`${workflow} only receives the maintenance database credential`, () => {
    const yaml = readFileSync(
      new URL(`../../.github/workflows/${workflow}.yml`, import.meta.url),
      "utf8",
    );
    assert.match(
      yaml,
      /^\s*MAINTENANCE_DATABASE_URL: \$\{\{ secrets\.APP_TRACKING_MAINTENANCE_DATABASE_URL \}\}$/m,
    );
    assert.doesNotMatch(yaml, /MIGRATION_DATABASE_URL/);
  });
}
