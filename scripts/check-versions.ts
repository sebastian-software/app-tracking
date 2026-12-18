import { catalog, versionPath } from "../src/catalog.ts";
import { record, timestamp } from "../src/contract.ts";

const base = "https://sebastian-app-tracking.b-cdn.net";

// Deployment accepts bounded stale data. Operations must flag it even on HTTP 200.
export async function checkVersions(fetcher = fetch, now = Date.now) {
  const failures: string[] = [];
  for (const entry of catalog) {
    const path = versionPath(entry);
    try {
      const response = await fetcher(base + path, {
        headers: { DNT: "1", Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status !== 200) {
        failures.push(`${path} HTTP ${response.status}`);
        await response.body?.cancel();
        continue;
      }
      const body = record(await response.json());
      const time = now();
      const checked = timestamp(body?.checked_at, time);
      if (
        !checked ||
        body?.schema_version !== 1 ||
        body.tool_id !== entry.tool ||
        body.distribution !== entry.distribution ||
        body.channel !== entry.channel ||
        typeof body.stale !== "boolean"
      ) {
        failures.push(`${path} invalid response`);
      } else if (body.stale || time - Date.parse(checked) > 7_200_000) {
        failures.push(`${path} stale=${body.stale} checked_at=${checked}`);
      }
    } catch {
      failures.push(`${path} request or JSON read failed`);
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
}

if (import.meta.main) {
  await checkVersions();
  console.log(`All ${catalog.length} version routes are fresh.`);
}
