// Read-only Bunny Edge Script and Pull Zone discovery for rollback runs.
// Unlike scripts/provision.ts, this script never creates scripts or mutates
// Pull Zone or Shield settings, so a rollback cannot reapply broken main config.

import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { bunnyApi, required, type BunnyApi } from "../bunny.ts";
import type { Target } from "../provision.ts";

interface Script {
  Id: number;
  Name: string;
  LinkedPullZones?: { Id: number; PullZoneName: string }[];
}

export async function resolveBunnyTarget(
  api: BunnyApi,
  name: string,
  zone: string,
): Promise<Target> {
  if (!/^[a-z0-9-]{1,80}$/.test(name) || !/^[a-z0-9-]{1,80}$/.test(zone)) {
    throw new Error("Invalid deployment name");
  }
  const found: Script[] = [];
  for (let page = 1; ; page++) {
    if (page > 100) throw new Error("Script discovery exceeded page limit");
    const list = await api<{ Items: Script[] }>(
      "GET",
      `/compute/script?search=${name}&type=1&includeLinkedPullzones=true&perPage=100&page=${page}`,
    );
    found.push(...list.Items.filter((script) => script.Name === name));
    if (list.Items.length < 100) break;
  }
  if (found.length === 0) throw new Error("Deployment target does not exist for rollback");
  if (found.length > 1) throw new Error("Ambiguous deployment target");
  const script = found[0]!;
  const details = await api<Script>("GET", `/compute/script/${script.Id}`);
  const linked = details.LinkedPullZones?.filter((entry) => entry.PullZoneName === zone);
  if (linked?.length !== 1) {
    throw new Error("Linked zone does not match the intended isolated target");
  }
  return {
    scriptId: script.Id,
    zoneId: linked[0]!.Id,
    base: `https://${zone}.b-cdn.net`,
  };
}

async function main(): Promise<void> {
  const target = await resolveBunnyTarget(
    bunnyApi(required("BUNNY_API_KEY")),
    required("SCRIPT_NAME"),
    required("ZONE_NAME"),
  );
  await mkdir(".deployment", { recursive: true });
  await writeFile(".deployment/target.json", JSON.stringify(target), { mode: 0o600 });
  if (process.env.GITHUB_OUTPUT) {
    console.log(`::add-mask::${target.base}`);
    await appendFile(process.env.GITHUB_OUTPUT, `base=${target.base}\n`);
  }
  console.log(JSON.stringify({ readOnly: true }));
}

if (import.meta.main) await main();
