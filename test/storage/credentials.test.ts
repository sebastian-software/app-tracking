import { test } from "node:test";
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

test("an empty maintenance secret falls back to the migration credential", () => {
  for (const empty of ["", "  ", undefined])
    assert.equal(
      maintenanceDatabaseUrl({
        MAINTENANCE_DATABASE_URL: empty,
        MIGRATION_DATABASE_URL: "postgresql://migrator@db/app",
      }),
      "postgresql://migrator@db/app",
    );
});

test("no usable credential yields undefined", () => {
  assert.equal(
    maintenanceDatabaseUrl({ MAINTENANCE_DATABASE_URL: "", MIGRATION_DATABASE_URL: "" }),
    undefined,
  );
  assert.equal(maintenanceDatabaseUrl({}), undefined);
});
