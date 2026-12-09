// Match only public, stable product versions. Never forward a raw User-Agent.
const stableVersion = /^(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}$/;

export function canonicalProduct(tool: string): string {
  return tool
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
    .join("-");
}

export function isStableVersion(value: unknown): value is string {
  return typeof value === "string" && stableVersion.exec(value)?.[0] === value;
}

const platformVersion =
  /^(?:(?:macos|windows|linux-(?:ubuntu|debian|fedora|arch|alpine|nixos|rhel|centos|rocky|opensuse|linuxmint|pop))\/(?:unknown|(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){0,2})|(?:linux|other)\/unknown)$/;

export function isUpdatePlatform(value: unknown): value is string {
  return typeof value === "string" && platformVersion.exec(value)?.[0] === value;
}

const nodeMajor = /^[1-9][0-9]{0,2}$/;

export function isNodeMajor(value: unknown): value is string {
  return typeof value === "string" && nodeMajor.exec(value)?.[0] === value;
}

export function isUpdateContext(value: unknown): value is string {
  return (
    value === "ci/yes" ||
    value === "ci/no" ||
    (typeof value === "string" && value.startsWith("nodejs/") && isNodeMajor(value.slice(7)))
  );
}

export interface ParsedUpdateAgent {
  clientVersion?: string;
  platform?: string;
  ci?: boolean;
  nodeMajor?: number;
}

export function parseUpdateAgent(product: string, agent: string | null): ParsedUpdateAgent {
  if (!agent || !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(product)) return {};
  const prefix = `${product}/`;
  if (!agent.startsWith(prefix)) return {};
  const rest = agent.slice(prefix.length);
  const match = /^([^ ]+)(?: \(([^ ()]+)(?:; ci=([01])(?:; nodejs\/([1-9][0-9]{0,2}))?)?\))?$/.exec(
    rest,
  );
  if (!match || match[0] !== rest || !isStableVersion(match[1])) return {};
  const [, clientVersion, platform, ci, nodejs] = match;
  if (platform === undefined) return { clientVersion };
  if (!isUpdatePlatform(platform)) return {};
  if (ci === undefined) return { clientVersion, platform };
  return {
    clientVersion,
    platform,
    ci: ci === "1",
    ...(nodejs === undefined ? {} : { nodeMajor: Number(nodejs) }),
  };
}
