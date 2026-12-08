// Match only public, stable product versions. Never forward a raw User-Agent.
const stableVersion = /^(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}$/;

export function isPalamedesVersion(value: unknown): value is string {
  return typeof value === "string" && stableVersion.exec(value)?.[0] === value;
}
