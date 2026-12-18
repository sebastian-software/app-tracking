import { catalog, catalogTools } from "../catalog.ts";
import { isStableVersion, isUpdateContext, isUpdatePlatform } from "../update-agent.ts";
import { utcDay } from "./contract.ts";
import { record } from "../telemetry/contract.ts";

export interface ServiceQuery {
  from: string;
  until: string;
  tool: string;
}
export interface ServiceRequestResult {
  schema_version: 1;
  period: { from: string; until: string; covered_from: string };
  scope: { tool: ServiceQuery["tool"] };
  coverage: { unit: "origin_version_requests"; retained_from: string; clipped: boolean };
  rows: {
    day: string;
    tool_id: string;
    distribution: string;
    channel: string;
    status: number;
    stale_count?: string;
    count: string;
  }[];
  versions?: { tool_id: string; version: string; count: string }[];
  platforms?: { platform: string; count: string }[];
  context?: { context: string; count: string }[];
  repository_devices?: { tool_id: string; count: string }[];
}
export function serviceQuery(url: URL): ServiceQuery {
  for (const key of url.searchParams.keys()) {
    if (!["from", "until", "tool"].includes(key) || url.searchParams.getAll(key).length !== 1)
      throw new Error("invalid_request");
  }
  const from = url.searchParams.get("from") ?? "";
  const until = url.searchParams.get("until") ?? "";
  const tool = url.searchParams.get("tool") ?? "all";
  const days = (Date.parse(until) - Date.parse(from)) / 86_400_000;
  if (
    !utcDay(from) ||
    !utcDay(until) ||
    days < 1 ||
    days > 90 ||
    (tool !== "all" && !catalogTools.includes(tool))
  )
    throw new Error("invalid_request");
  return { from, until, tool };
}
export function checkedServiceRequests(value: unknown, query: ServiceQuery): ServiceRequestResult {
  const invalid = () => new Error("Invalid service statistics");
  if (
    !record(value) ||
    value.schema_version !== 1 ||
    !record(value.period) ||
    !record(value.scope) ||
    !record(value.coverage) ||
    value.period.from !== query.from ||
    value.period.until !== query.until ||
    value.scope.tool !== query.tool ||
    typeof value.period.covered_from !== "string" ||
    !utcDay(value.period.covered_from) ||
    value.period.covered_from < query.from ||
    value.period.covered_from >= query.until ||
    value.coverage.unit !== "origin_version_requests" ||
    typeof value.coverage.retained_from !== "string" ||
    !utcDay(value.coverage.retained_from) ||
    typeof value.coverage.clipped !== "boolean" ||
    value.period.covered_from !==
      (query.from < value.coverage.retained_from ? value.coverage.retained_from : query.from) ||
    value.coverage.clipped !== (value.period.covered_from !== query.from) ||
    !Array.isArray(value.rows) ||
    value.rows.length > catalog.length * 90 * 3
  )
    throw invalid();
  const seen = new Set<string>();
  const coveredFrom = value.period.covered_from;
  const rows = value.rows.map((row) => {
    if (
      !record(row) ||
      typeof row.day !== "string" ||
      !utcDay(row.day) ||
      row.day < coveredFrom ||
      row.day >= query.until ||
      !catalog.some(
        (c) =>
          c.tool === row.tool_id &&
          c.distribution === row.distribution &&
          c.channel === row.channel,
      ) ||
      (query.tool !== "all" && row.tool_id !== query.tool) ||
      ![200, 304, 503].includes(Number(row.status)) ||
      typeof row.status !== "number" ||
      typeof row.count !== "string" ||
      !/^[1-9][0-9]{0,12}$/.test(row.count) ||
      BigInt(row.count) > 1000000000000n ||
      (row.stale_count !== undefined &&
        (typeof row.stale_count !== "string" ||
          !/^(0|[1-9][0-9]{0,12})$/.test(row.stale_count) ||
          BigInt(row.stale_count) > BigInt(row.count) ||
          (row.status === 503 && row.stale_count !== "0")))
    )
      throw invalid();
    const key = JSON.stringify([row.day, row.tool_id, row.distribution, row.channel, row.status]);
    if (seen.has(key)) throw invalid();
    seen.add(key);
    return {
      day: row.day,
      tool_id: String(row.tool_id),
      distribution: String(row.distribution),
      channel: String(row.channel),
      status: row.status,
      ...(row.stale_count === undefined ? {} : { stale_count: row.stale_count }),
      count: row.count,
    };
  });
  const days = (Date.parse(query.until) - Date.parse(coveredFrom)) / 86_400_000;
  const toolCount = query.tool === "all" ? catalogTools.length : 1;
  const maxVersionRows = toolCount * days * 128;
  const maxPerToolCount = BigInt(days) * 1000000000000n;
  const maxAggregateCount = BigInt(toolCount) * maxPerToolCount;
  const allowedTool = (toolId: unknown): toolId is string =>
    typeof toolId === "string" &&
    catalogTools.includes(toolId) &&
    (query.tool === "all" || toolId === query.tool);

  let versions: ServiceRequestResult["versions"];
  if (value.versions !== undefined) {
    if (!Array.isArray(value.versions) || value.versions.length > maxVersionRows) throw invalid();
    const seenVersions = new Set<string>();
    versions = value.versions.map((row) => {
      if (
        !record(row) ||
        !allowedTool(row.tool_id) ||
        !isStableVersion(row.version) ||
        typeof row.count !== "string" ||
        !/^[1-9][0-9]{0,14}$/.test(row.count) ||
        BigInt(row.count) > maxPerToolCount
      )
        throw invalid();
      const key = `${row.tool_id}\0${row.version}`;
      if (seenVersions.has(key)) throw invalid();
      seenVersions.add(key);
      return { tool_id: row.tool_id, version: row.version, count: row.count };
    });
  }

  const breakdown = (
    input: unknown,
    key: "platform" | "context",
    valid: (value: unknown) => value is string,
  ) => {
    if (input === undefined) return;
    // Context labels have a finite domain independent of the number of days.
    const rowLimit = key === "context" ? 1001 : maxVersionRows;
    if (!Array.isArray(input) || input.length > rowLimit) throw invalid();
    const seenLabels = new Set<string>();
    return input.map((row) => {
      if (!record(row)) throw invalid();
      const label = row[key];
      if (
        !valid(label) ||
        seenLabels.has(label) ||
        typeof row.count !== "string" ||
        !/^[1-9][0-9]{0,14}$/.test(row.count) ||
        BigInt(row.count) > maxAggregateCount
      )
        throw invalid();
      seenLabels.add(label);
      return { label, count: row.count };
    });
  };
  const platforms = breakdown(value.platforms, "platform", isUpdatePlatform)?.map(
    ({ label, count }) => ({ platform: label, count }),
  );
  const context = breakdown(value.context, "context", isUpdateContext)?.map(({ label, count }) => ({
    context: label,
    count,
  }));

  let repositoryDevices: ServiceRequestResult["repository_devices"];
  if (value.repository_devices !== undefined) {
    if (!Array.isArray(value.repository_devices) || value.repository_devices.length > toolCount)
      throw invalid();
    const seenTools = new Set<string>();
    const maxPairs = Math.min(days, 30) * 4096;
    repositoryDevices = value.repository_devices.map((row) => {
      if (
        !record(row) ||
        !allowedTool(row.tool_id) ||
        seenTools.has(row.tool_id) ||
        typeof row.count !== "string" ||
        !/^[1-9][0-9]{0,5}$/.test(row.count) ||
        Number(row.count) > maxPairs
      )
        throw invalid();
      seenTools.add(row.tool_id);
      return { tool_id: row.tool_id, count: row.count };
    });
  }

  return {
    schema_version: 1,
    period: { from: query.from, until: query.until, covered_from: value.period.covered_from },
    scope: { tool: query.tool },
    coverage: {
      unit: "origin_version_requests",
      retained_from: value.coverage.retained_from,
      clipped: value.coverage.clipped,
    },
    rows,
    ...(versions === undefined ? {} : { versions }),
    ...(platforms === undefined ? {} : { platforms }),
    ...(repositoryDevices === undefined ? {} : { repository_devices: repositoryDevices }),
    ...(context === undefined ? {} : { context }),
  };
}
