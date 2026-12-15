// Audits Node dependencies via `pnpm audit --json` and fails on any advisory
// except documented dev-only `hono` / `@hono/node-server` advisories reached
// solely through `@bunny.net/edgescript-sdk` (excluded from the `esm-bunny`
// production bundle by `scripts/build.ts`).

import { spawnSync } from "node:child_process";

const IGNORED_DEV_MODULES = new Set(["hono", "@hono/node-server"]);
const IGNORED_DEV_PATH_PREFIX = ".>@bunny.net/edgescript-sdk>";

export interface AuditFinding {
  version: string;
  paths: string[];
  dev: boolean;
  optional?: boolean;
  bundled?: boolean;
}

export interface AuditAdvisory {
  id: number;
  github_advisory_id?: string;
  module_name: string;
  severity: string;
  title: string;
  url?: string;
  findings: AuditFinding[];
}

export interface PnpmAuditReport {
  advisories: Record<string, AuditAdvisory>;
  metadata: Record<string, unknown>;
  error?: unknown;
}

export interface AuditClassification {
  actionable: AuditAdvisory[];
  ignored: AuditAdvisory[];
}

export function isIgnoredBunnyDevAdvisory(advisory: AuditAdvisory): boolean {
  if (!IGNORED_DEV_MODULES.has(advisory.module_name)) return false;
  if (!Array.isArray(advisory.findings) || advisory.findings.length === 0) return false;
  return advisory.findings.every(
    (finding) =>
      finding.dev === true &&
      Array.isArray(finding.paths) &&
      finding.paths.length > 0 &&
      finding.paths.every((depPath) => depPath.startsWith(IGNORED_DEV_PATH_PREFIX)),
  );
}

export function classifyAdvisories(report: PnpmAuditReport): AuditClassification {
  if (report.error) {
    throw new Error(`pnpm audit returned an error payload: ${JSON.stringify(report.error)}`);
  }
  if (
    !report.advisories ||
    typeof report.advisories !== "object" ||
    Array.isArray(report.advisories)
  ) {
    throw new Error("Unexpected pnpm audit JSON: missing advisories object");
  }
  const actionable: AuditAdvisory[] = [];
  const ignored: AuditAdvisory[] = [];
  for (const advisory of Object.values(report.advisories)) {
    if (isIgnoredBunnyDevAdvisory(advisory)) {
      ignored.push(advisory);
    } else {
      actionable.push(advisory);
    }
  }
  return { actionable, ignored };
}

export function parsePnpmAuditOutput(
  stdout: string,
  status: number | null,
  stderr = "",
): PnpmAuditReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(
      `pnpm audit did not produce valid JSON (exit ${status ?? "unknown"}): ${stderr.trim() || stdout.trim() || "no output"}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Unexpected pnpm audit output (exit ${status ?? "unknown"})`);
  }
  const report = parsed as Partial<PnpmAuditReport>;
  if (report.error) {
    throw new Error(`pnpm audit failed: ${JSON.stringify(report.error)}`);
  }
  if (
    !report.advisories ||
    typeof report.advisories !== "object" ||
    Array.isArray(report.advisories) ||
    !report.metadata ||
    typeof report.metadata !== "object" ||
    Array.isArray(report.metadata)
  ) {
    throw new Error(`Incomplete pnpm audit JSON report (exit ${status ?? "unknown"})`);
  }
  if (status !== 0 && Object.keys(report.advisories).length === 0) {
    throw new Error(
      `pnpm audit exited with status ${status ?? "unknown"} without reporting advisories: ${stderr.trim() || "no stderr"}`,
    );
  }
  return report as PnpmAuditReport;
}

function formatAdvisory(advisory: AuditAdvisory): string {
  const id = advisory.github_advisory_id ?? String(advisory.id);
  const paths = advisory.findings.flatMap((finding) => finding.paths).join(", ");
  return `[${advisory.severity}] ${advisory.module_name} (${id}): ${advisory.title} | paths: ${paths}${advisory.url ? ` | ${advisory.url}` : ""}`;
}

function main(): void {
  const result = spawnSync("pnpm", ["audit", "--json"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  const report = parsePnpmAuditOutput(result.stdout ?? "", result.status, result.stderr ?? "");
  const { actionable, ignored } = classifyAdvisories(report);

  if (ignored.length > 0) {
    console.log(
      `Ignoring ${ignored.length} documented dev-only hono/@hono/node-server advisory/advisories reached solely via @bunny.net/edgescript-sdk (excluded from the esm-bunny production bundle):`,
    );
    for (const advisory of ignored) {
      console.log(`  - ${formatAdvisory(advisory)}`);
    }
  }

  if (actionable.length > 0) {
    console.error(`Found ${actionable.length} actionable Node dependency advisory/advisories:`);
    for (const advisory of actionable) {
      console.error(`  - ${formatAdvisory(advisory)}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    JSON.stringify({
      audit_passed: true,
      actionable: 0,
      ignored_dev_only: ignored.length,
    }),
  );
}

if (import.meta.main) main();
