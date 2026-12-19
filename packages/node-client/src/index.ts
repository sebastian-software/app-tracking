export { Client } from "./client.ts";
export { TrackingError } from "./types.ts";
export type * from "./types.ts";
export { download, downloadSigned } from "./download.ts";
export type { VerifiedDownload } from "./download.ts";
export * from "./permissions.ts";
export { UpdateClient, UpdateError, UPDATE_NETWORK_BUDGET_MS } from "./update.ts";
export type { Update, UpdateClientOptions, UpdateMode, UpdateErrorCode } from "./update.ts";
export {
  CliClient,
  defaultCacheRoot,
  defaultReportingStateRoot,
  defaultSharedProfileRoot,
  hostedCiReportingClient,
  hostedReportingClient,
  serviceStatisticsPolicy,
  validateCiStateRoot,
} from "./cli.ts";
export { discoverGitOrigin, discoverRepositoryContext, gitOrigin } from "./context.ts";
export { isCiEnvironment, resolvePolicy as policyFromEnvironment } from "./policy.ts";
export {
  offerHostedOptInReminder,
  runTelemetryCommand,
  TelemetryCommandError,
} from "./telemetry-command.ts";
export type {
  CliClientOptions,
  CliStatus,
  HostedReportingOptions,
  CliCompletion,
  AdvisoryResult,
  InvocationRecorded,
  ServiceStatisticsPolicyOptions,
  ServiceStatisticsEvaluation,
} from "./cli.ts";
export type {
  HostedCliConfig,
  TelemetryCommandErrorCode,
  TelemetryCommandOptions,
  TelemetryCommandResult,
  TelemetryStatusSnapshot,
} from "./telemetry-command.ts";

export { PROFILE_CONSENT_REVISION, PROFILE_NOTICE } from "./permissions.ts";
