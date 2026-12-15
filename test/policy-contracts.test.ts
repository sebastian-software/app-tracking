import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "../packages/node-client/src/client.ts";
import {
  HISTORY_CONSENT_REVISION,
  PROFILE_CONSENT_REVISION,
} from "../packages/node-client/src/permissions.ts";
import { createReportingHandler } from "../src/reporting/handler.ts";
import { checkedHistory, checkedPublicUsage, historyQuery } from "../src/reporting/history.ts";
import { checkedProfiles, profileQuery } from "../src/reporting/profiles.ts";
import { createHistoryPermissionHandler } from "../src/telemetry/history.ts";
import { createProfileHandler, PROFILE_REVISION } from "../src/telemetry/profiles.ts";
import { historyFixture, publicUsageFixture } from "./fixtures/history.ts";
import { profileFixture } from "./fixtures/profiles.ts";
import { reportingFixtureAuth, usageFixture } from "./fixtures/reporting.ts";

interface HistoryPolicyContract {
  schema_version: number;
  revision: string;
  retention_months_after_month_end: number;
  finalize_on_next_month_day: number;
  minimum_installations: number;
  minimum_known_projects: number;
  maximum_contribution_percent: number;
  maximum_cells_per_breakdown: number;
  public_dimensions: string[];
  public_count_rounding: number;
  default_enabled: boolean;
  default_public_enabled: boolean;
}

interface ProfilePolicyContract {
  schema_version: number;
  revision: string;
  default_enabled: boolean;
  contexts: string[];
  eligible_from: string;
  maximum_links_per_profile: number;
  inactive_metadata_days: number;
  ordinary_report_ids_unchanged: boolean;
  public_profile_export: boolean;
}

const CLEAN_LOCAL_ENV_KEYS = [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "JENKINS_URL",
  "TF_BUILD",
  "DO_NOT_TRACK",
  "APP_TRACKING_TELEMETRY",
  "APP_TRACKING_CI",
] as const;

async function withCleanLocalEnv<T>(run: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of CLEAN_LOCAL_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("contracts/history-policy.json matches server validators, migrations, and Node client defaults", async () => {
  const policy = JSON.parse(
    await readFile("contracts/history-policy.json", "utf8"),
  ) as HistoryPolicyContract;
  const migration0010 = await readFile("db/migrations/0010-monthly-history.sql", "utf8");
  const migration0012 = await readFile("db/migrations/0012-public-usage-permission.sql", "utf8");

  // Client revision constant and default-off behavior.
  assert.equal(HISTORY_CONSENT_REVISION, policy.revision);
  assert.equal(policy.default_enabled, false);
  assert.equal(policy.default_public_enabled, false);
  const root = await mkdtemp(join(tmpdir(), "app-tracking-history-policy-"));
  try {
    await withCleanLocalEnv(async () => {
      const client = new Client({
        origin: "http://127.0.0.1:1",
        stateRoot: join(root, "state"),
        tool: "dalo",
        version: "1.0.0",
        interaction: "never",
      });
      assert.equal((await client.historyStatus()).decision, "undecided");
      assert.equal((await client.publicUsageStatus()).decision, "undecided");
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // Server permission handler enforces schema_version and revision.
  const id = "a".repeat(64);
  const token = "b".repeat(64);
  const permissionHandler = createHistoryPermissionHandler(
    {
      async setHistoryPermission(_tool, _stream, _id, _tokenHash, enabled, changedAt) {
        return { result: { status: "updated", enabled, changed_at: changedAt } };
      },
    },
    true,
    "history",
  );
  const permissionRequest = (body: Record<string, unknown>) =>
    new Request(`https://api.example/v1/history-permissions/events/${id}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "App-Tracking-Tool": "dalo",
      },
      body: JSON.stringify(body),
    });
  const ok = await permissionHandler(
    permissionRequest({
      schema_version: policy.schema_version,
      revision: policy.revision,
      enabled: true,
      changed_at: Date.now(),
    }),
  );
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).revision, policy.revision);
  assert.equal(
    (
      await permissionHandler(
        permissionRequest({
          schema_version: policy.schema_version + 1,
          revision: policy.revision,
          enabled: true,
          changed_at: Date.now(),
        }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await permissionHandler(
        permissionRequest({
          schema_version: policy.schema_version,
          revision: `${policy.revision}-wrong`,
          enabled: true,
          changed_at: Date.now(),
        }),
      )
    ).status,
    400,
  );

  // Server reporting validators enforce retention_months, minimum cohort sizes, and public rounding/dimensions.
  const maxMonths = policy.retention_months_after_month_end;
  const maxWindowUrl = `https://stats.example/v1/admin/history?from=2024-01-01&until=${2024 + Math.floor(maxMonths / 12)}-01-01&tool=all&stream=legacy&mode=local&metric=cli.invocation`;
  const validQuery = historyQuery(new URL(maxWindowUrl));
  const overWindowUrl = `https://stats.example/v1/admin/history?from=2024-01-01&until=${2024 + Math.floor(maxMonths / 12)}-02-01&tool=all&stream=legacy&mode=local&metric=cli.invocation`;
  assert.throws(() => historyQuery(new URL(overWindowUrl)));

  const sample = historyFixture(validQuery);
  assert.equal(sample.schema_version, policy.schema_version);
  assert.equal(sample.retention_months, policy.retention_months_after_month_end);
  assert.throws(() =>
    checkedHistory(
      { ...sample, retention_months: policy.retention_months_after_month_end + 1 },
      validQuery,
    ),
  );

  const belowInstallations = structuredClone(sample);
  const finalizedMonth = belowInstallations.months.find((m) => m.state === "finalized");
  assert.ok(finalizedMonth?.data);
  finalizedMonth.data.monthly_installations = String(policy.minimum_installations - 1);
  assert.throws(() => checkedHistory(belowInstallations, validQuery));

  const belowProjects = structuredClone(sample);
  const finalizedMonth2 = belowProjects.months.find((m) => m.state === "finalized");
  assert.ok(finalizedMonth2?.data);
  finalizedMonth2.data.monthly_projects = String(policy.minimum_known_projects - 1);
  assert.throws(() => checkedHistory(belowProjects, validQuery));

  const pubSample = publicUsageFixture();
  assert.equal(pubSample.schema_version, policy.schema_version);
  assert.equal(pubSample.count_rounding, policy.public_count_rounding);
  const validatedPub = checkedPublicUsage(pubSample);
  assert.equal(validatedPub.count_rounding, policy.public_count_rounding);
  const expectedRowDimensionKeys = policy.public_dimensions.map((d) =>
    d === "tool" ? "tool_id" : d,
  );
  for (const row of validatedPub.series) {
    assert.deepEqual(
      Object.keys(row).filter((k) => k !== "state" && k !== "count"),
      expectedRowDimensionKeys,
    );
  }
  assert.throws(() =>
    checkedPublicUsage({
      ...pubSample,
      series: [{ ...pubSample.series[0], count: String(policy.public_count_rounding + 1) }],
    }),
  );

  // SQL migrations match every threshold and default in history-policy.json.
  assert.match(
    migration0010,
    new RegExp(`enabled boolean NOT NULL DEFAULT ${policy.default_enabled}`),
  );
  assert.match(
    migration0010,
    new RegExp(`public_enabled boolean NOT NULL DEFAULT ${policy.default_public_enabled}`),
  );
  const retentionFromMonthStart = policy.retention_months_after_month_end + 1;
  assert.ok(migration0010.includes(`interval '${retentionFromMonthStart} months'`));
  assert.ok(migration0012.includes(`interval '${retentionFromMonthStart} months'`));
  const finalizeOffsetDays = policy.finalize_on_next_month_day - 1;
  assert.ok(migration0010.includes(`interval '1 month ${finalizeOffsetDays} days'`));
  assert.ok(migration0012.includes(`interval '1 month ${finalizeOffsetDays} days'`));
  assert.ok(migration0010.includes(`c.installations>=${policy.minimum_installations}`));
  assert.ok(migration0010.includes(`c.projects>=${policy.minimum_known_projects}`));
  assert.ok(migration0012.includes(`c.installations>=${policy.minimum_installations}`));
  assert.ok(migration0012.includes(`c.projects>=${policy.minimum_known_projects}`));
  const contributionMultiplier = Math.round(100 / policy.maximum_contribution_percent);
  assert.ok(migration0010.includes(`max(i.count)*${contributionMultiplier}<=c.count`));
  assert.ok(migration0010.includes(`max(p.count)*${contributionMultiplier}<=c.count`));
  assert.ok(migration0010.includes(`count(*)<=${policy.maximum_cells_per_breakdown}`));
  assert.ok(migration0012.includes(`count(*)<=${policy.maximum_cells_per_breakdown}`));
  assert.ok(
    migration0012.includes(`/${policy.public_count_rounding})*${policy.public_count_rounding}`),
  );
});

test("contracts/profile-policy.json matches server validators, migrations, and Node client defaults", async () => {
  const policy = JSON.parse(
    await readFile("contracts/profile-policy.json", "utf8"),
  ) as ProfilePolicyContract;
  const migration0011 = await readFile("db/migrations/0011-profile-linking.sql", "utf8");

  // Client revision constant, default-off state, local-only context, and unchanged ordinary reports.
  assert.equal(PROFILE_REVISION, policy.revision);
  assert.equal(PROFILE_CONSENT_REVISION, policy.revision);
  assert.equal(policy.default_enabled, false);
  assert.deepEqual(policy.contexts, ["local"]);
  assert.equal(policy.ordinary_report_ids_unchanged, true);
  assert.equal(policy.public_profile_export, false);

  const root = await mkdtemp(join(tmpdir(), "app-tracking-profile-policy-"));
  try {
    await withCleanLocalEnv(async () => {
      const localClient = new Client({
        origin: "http://127.0.0.1:1",
        stateRoot: join(root, "local"),
        sharedProfileRoot: join(root, "shared"),
        tool: "dalo",
        version: "1.0.0",
        interaction: "never",
      });
      assert.equal((await localClient.profileStatus()).decision, "undecided");
      await localClient.setOptIn(true);
      await localClient.setProfileLinking(true);
      await localClient.record("cli.invocation", { command: "status" });
      const previewText = JSON.stringify(await localClient.preview());
      assert.equal(previewText.includes("profile_id"), false);
      assert.equal(previewText.includes("profile_token"), false);

      // CI context cannot enable profile linking (contexts: ["local"]).
      const ciClient = new Client({
        origin: "http://127.0.0.1:1",
        stateRoot: join(root, "ci"),
        sharedProfileRoot: join(root, "shared"),
        tool: "dalo",
        version: "1.0.0",
        interaction: "never",
        policy: { ci: true, ciRevision: "telemetry-v1", isolatedCiState: true },
      });
      await ciClient.setOptIn(true);
      await assert.rejects(ciClient.setProfileLinking(true), { code: "AdditionalPermission" });
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // Server profile handler enforces schema_version and revision.
  const id = "a".repeat(64);
  const profileId = "b".repeat(64);
  const token = "c".repeat(64);
  const handler = createProfileHandler({
    async setProfileLink(_tool, _id, _tokenHash, enabled, changedAt, pid) {
      return { result: { status: "updated", enabled, changed_at: changedAt, profile_id: pid } };
    },
    async resetProfile() {
      return { result: { status: "deleted" } };
    },
  });
  const linkRequest = (body: Record<string, unknown>) =>
    new Request(`https://api.example/v1/profile-links/events/${id}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "App-Tracking-Tool": "dalo",
      },
      body: JSON.stringify(body),
    });
  const ok = await handler(
    linkRequest({
      schema_version: policy.schema_version,
      revision: policy.revision,
      enabled: true,
      changed_at: Date.now(),
      profile_id: profileId,
      profile_token: token,
    }),
  );
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).revision, policy.revision);
  assert.equal(
    (
      await handler(
        linkRequest({
          schema_version: policy.schema_version,
          revision: `${policy.revision}-wrong`,
          enabled: true,
          changed_at: Date.now(),
          profile_id: profileId,
          profile_token: token,
        }),
      )
    ).status,
    400,
  );

  // Server reporting contract: local-only, no public profile export, disabled returns zero totals.
  const query = profileQuery(
    new URL("https://stats.example/v1/admin/profiles?from=2026-10-01&until=2026-10-28"),
  );
  const sample = profileFixture(query);
  assert.equal(sample.schema_version, policy.schema_version);
  assert.equal(sample.unit, "linked_local_profiles");
  assert.throws(() =>
    profileQuery(
      new URL("https://stats.example/v1/admin/profiles?from=2026-10-01&until=2026-10-28&mode=ci"),
    ),
  );
  assert.throws(() => checkedProfiles({ ...sample, enabled: false }, query));

  const reportingHandler = createReportingHandler(
    () => ({ usage: async (q) => usageFixture(q), profiles: async (q) => profileFixture(q) }),
    reportingFixtureAuth(),
  );
  assert.equal(
    (await reportingHandler(new Request("https://stats.example/v1/public/profiles"))).status,
    404,
  );
  assert.equal(
    (
      await reportingHandler(
        new Request("https://stats.example/v1/admin/profiles?from=2026-10-01&until=2026-10-28"),
      )
    ).status,
    401,
  );

  // SQL migration matches every threshold and default in profile-policy.json.
  assert.match(
    migration0011,
    new RegExp(`enabled boolean NOT NULL DEFAULT ${policy.default_enabled}`),
  );
  assert.ok(migration0011.includes("identity.mode<>'local'"));
  assert.ok(migration0011.includes("e.mode='local'"));
  assert.ok(migration0011.includes("CURRENT_DATE+1"));
  assert.ok(migration0011.includes(`>=${policy.maximum_links_per_profile}`));
  assert.ok(migration0011.includes(`interval '${policy.inactive_metadata_days} days'`));
  assert.ok(migration0011.includes(`p_until-p_from>${policy.inactive_metadata_days}`));
});
