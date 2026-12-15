import { fail, type ClientOptions } from "./types.ts";
import { detectUpdateCI } from "./update-contract.ts";

/** Consent revision identifier required in `APP_TRACKING_CI` for isolated CI reporting. */
export const CI_CONSENT_REVISION = "telemetry-v1";

const truthy = (value: string | undefined) => {
  const normalized = value?.toLowerCase();
  return (
    normalized !== undefined && normalized !== "" && normalized !== "0" && normalized !== "false"
  );
};

/** Return true when any recognized CI environment variable is set to a truthy value. */
export function isCiEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return detectUpdateCI(env);
}

/** One environment snapshot; environment settings can veto, never grant consent. */
export function resolvePolicy(input: ClientOptions["policy"] = {}) {
  const policy = { ...input };
  for (const key of ["offline", "ci", "isolatedCiState", "doNotTrack", "hostDisabled"] as const)
    if (policy[key] !== undefined && typeof policy[key] !== "boolean") fail("Configuration");
  const envTelemetry = process.env.APP_TRACKING_TELEMETRY;
  policy.telemetry =
    envTelemetry !== undefined && envTelemetry !== "on"
      ? envTelemetry
      : (policy.telemetry ?? envTelemetry);
  policy.doNotTrack = truthy(process.env.DO_NOT_TRACK) || policy.doNotTrack === true;
  policy.ci = isCiEnvironment(process.env) || policy.ci === true;
  policy.ciRevision = process.env.APP_TRACKING_CI ?? policy.ciRevision;
  return policy;
}

/** Return `true` when the resolved process policy vetoes usage reporting collection. */
export function reportingVeto(policy: NonNullable<ClientOptions["policy"]>): boolean {
  return !!(
    policy.doNotTrack ||
    policy.hostDisabled ||
    (policy.telemetry !== undefined && policy.telemetry !== "on") ||
    (policy.ci && (!policy.isolatedCiState || policy.ciRevision !== CI_CONSENT_REVISION))
  );
}
