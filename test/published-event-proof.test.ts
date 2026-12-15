import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertBuildHasNoDatabaseSecrets,
  consumerBinaryPath,
  consumerManifest,
  stripDatabaseEnv,
} from "../scripts/ci/published-event-proof.ts";

test("assertBuildHasNoDatabaseSecrets refuses builds when database credentials are present", () => {
  assert.doesNotThrow(() =>
    assertBuildHasNoDatabaseSecrets({ PATH: "/usr/bin", APP_TRACKING_CLIENT_VERSION: "0.11.2" }),
  );
  assert.doesNotThrow(() => assertBuildHasNoDatabaseSecrets({ MIGRATION_DATABASE_URL: "" }));

  assert.throws(
    () =>
      assertBuildHasNoDatabaseSecrets({
        MIGRATION_DATABASE_URL: "postgres://secret",
      }),
    /MIGRATION_DATABASE_URL/,
  );
  assert.throws(
    () =>
      assertBuildHasNoDatabaseSecrets({
        APP_TRACKING_RUNTIME_DATABASE_URL: "postgres://secret",
      }),
    /APP_TRACKING_RUNTIME_DATABASE_URL/,
  );
  assert.throws(
    () =>
      assertBuildHasNoDatabaseSecrets({
        MIGRATION_OWNER_ROLE: "app_tracking_owner",
      }),
    /MIGRATION_OWNER_ROLE/,
  );
});

test("stripDatabaseEnv removes all database URLs and owner role while preserving safe vars", () => {
  const cleaned = stripDatabaseEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    DATABASE_URL: "postgres://a",
    MIGRATION_DATABASE_URL: "postgres://b",
    RUNTIME_DATABASE_URL: "postgres://c",
    REPORTING_DATABASE_URL: "postgres://d",
    MIGRATION_OWNER_ROLE: "app_tracking_owner",
  });
  assert.deepEqual(cleaned, { PATH: "/usr/bin", HOME: "/tmp/home" });
});

test("consumerManifest pins exact published crate version and rejects invalid versions", () => {
  const manifest = consumerManifest("0.11.2");
  assert.match(manifest, /app-tracking = "=0\.11\.2"/);
  assert.throws(() => consumerManifest("0.11.2-rc.1"));
  assert.throws(() => consumerManifest("^0.11.2"));
});

test("consumerBinaryPath resolves the built debug binary path", () => {
  assert.match(
    consumerBinaryPath("/tmp/published-event-consumer"),
    /published-event-consumer\/target\/debug\/published-event-consumer$/,
  );
});
