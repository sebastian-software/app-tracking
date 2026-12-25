import { canonicalProduct } from "./update-agent.ts";

export interface Distribution {
  tool: string;
  product: string;
  distribution: string;
  channel: "stable";
  source: {
    repository: string;
    tagPrefix: string;
  };
}

// Reviewed mappings only. Distribution labels are API compatibility aliases;
// every installation of a tool uses the same GitHub release from oss-metrics.
export const catalog: readonly Distribution[] = [
  ...["github", "npm"].map((distribution) => ({
    tool: "ardo",
    product: canonicalProduct("ardo"),
    distribution,
    channel: "stable" as const,
    source: { repository: "ardo", tagPrefix: "ardo-v" },
  })),
  ...["github", "npm", "standalone"].map((distribution) => ({
    tool: "dalo",
    product: canonicalProduct("dalo"),
    distribution,
    channel: "stable" as const,
    source: { repository: "dalo", tagPrefix: "dalo-v" },
  })),
  {
    tool: "ferrolex",
    product: canonicalProduct("ferrolex"),
    distribution: "github",
    channel: "stable",
    source: { repository: "ferrolex", tagPrefix: "ferrolex-v" },
  },
  ...["github", "npm"].map((distribution) => ({
    tool: "palamedes",
    product: canonicalProduct("palamedes"),
    distribution,
    channel: "stable" as const,
    source: { repository: "palamedes", tagPrefix: "palamedes-v" },
  })),
];

export const catalogTools: readonly string[] = [...new Set(catalog.map((entry) => entry.tool))];

export function versionPath(entry: Distribution): string {
  return `/v1/versions/${entry.tool}/${entry.distribution}/${entry.channel}`;
}
