// Match only public, stable product versions. Never forward a raw User-Agent.
const stableVersion = /^(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}$/;

export function isPalamedesVersion(value: unknown): value is string {
  return typeof value === "string" && stableVersion.exec(value)?.[0] === value;
}

const platformVersion =
  /^(?:(?:macos|windows|linux-(?:ubuntu|debian|fedora|arch|alpine|nixos|rhel|centos|rocky|opensuse|linuxmint|pop))\/(?:unknown|(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){0,2})|(?:linux|other)\/unknown)$/;

export function isPalamedesPlatform(value: unknown): value is string {
  return typeof value === "string" && platformVersion.exec(value)?.[0] === value;
}

export function parsePalamedesAgent(agent: string | null) {
  const match = /^Palamedes\/([^ ]+)(?: \(([^ ()]+)\))?$/.exec(agent ?? "");
  if (!match || match[0] !== agent || !isPalamedesVersion(match[1])) return {};
  const platform = match[2];
  if (platform === undefined) return { clientVersion: match[1] };
  return isPalamedesPlatform(platform) ? { clientVersion: match[1], platform } : {};
}
