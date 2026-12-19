/** Per-tool managed service permissions. Usage reporting has its own existing decision. */
export interface OnlineServices {
  /** Check for new versions. */
  updates: boolean;
  /** Download missing assets. */
  downloads: boolean;
  /** Include platform and version statistics. */
  statistics: boolean;
  /** Include a tool-specific repository and device hash. */
  repositoryDevice: boolean;
}

/** Saved opt-in decision, independent of temporary process restrictions. */
export type Decision = "undecided" | "granted" | "declined";

/** Effective answer to an explicit permission request or terminal dialog. */
export type PermissionOutcome = "granted" | "declined" | "unavailable";

/** Outcome of recording a single counter observation with `Client.record`. */
export type Recorded = "counted" | "suppressed" | "capacityReached";

/** Outcome of recording a counter at most once per client instance with `Client.recordOnce`. */
export type OnceRecorded = Recorded | "alreadyCounted";

/** Finite categorical key-value pairs validated against the registered metric catalog. */
export type Dimensions = Readonly<Record<string, string>>;

/** Host-supplied repository context evaluated lazily after opt-in permission is confirmed. */
export interface ProjectContext {
  /** Raw Git `remote.origin.url`; `undefined` means unavailable, `null` means confirmed absent. */
  origin?: string | null;
  /** Complete `package.json` text, used only when `origin` is confirmed absent (`null`). */
  packageJson?: string;
}

/** Configuration for constructing a `Client` without performing disk or network I/O. */
export interface ClientOptions {
  /** Require the saved personal choice for managed downloads and CLI update notices. */
  onlineServices?: boolean;
  /** HTTPS reporting service origin (plain HTTP is accepted only for numeric loopback tests). */
  origin: string;
  /** Absolute private directory. Node and Rust use separate subdirectories. */
  stateRoot: string;
  /** Absolute private root shared by participating Rust and Node v2 clients. */
  sharedProfileRoot?: string;
  /** Registered tool identifier from the event catalog. */
  tool: string;
  /** Exact running semantic version string of the host tool. */
  version: string;
  /** Whether explicit permission requests may prompt in a terminal; use `"never"` for JSON output, editors, agents, and unattended modes. */
  interaction?: "terminal" | "never";
  /** Called lazily, once, after collection permission; never sent to a worker. */
  projectContext?: () => ProjectContext | Promise<ProjectContext>;
  /** Optional directory resolved lazily after opt-in using a private stat-validated
   *  cache of normalized project hashes. Ignored when `projectContext` is also supplied. */
  projectDirectory?: string;
  /** Optional process-level policy overrides merged with environment variables (environment vetoes still apply). */
  policy?: {
    /** Pause network operations while permitting authorized local recording and inspection. */
    offline?: boolean;
    /** Treat the process as having `DO_NOT_TRACK` enabled. */
    doNotTrack?: boolean;
    /** Host-level analytics opt-out flag (for example from a CLI flag or config file). */
    hostDisabled?: boolean;
    /** Equivalent to `APP_TRACKING_TELEMETRY`: `"on"` permits evaluating consent; any other value vetoes collection. */
    telemetry?: string;
    /** Treat the process as running in a CI environment. */
    ci?: boolean;
    /** Consent revision string for CI reporting (must equal `"telemetry-v1"` to allow CI collection). */
    ciRevision?: string;
    /** Indicates the host supplied a validated, isolated per-job CI state directory. */
    isolatedCiState?: boolean;
  };
}

/** Saved local status for an optional additional permission (monthly history or public usage totals). */
export interface AdditionalPermissionStatus {
  /** Current saved opt-in decision for this permission. */
  decision: Decision;
  /** Whether the saved choice has not yet received an exact server acknowledgement. */
  pending: boolean;
}

/** Saved local status for optional local cross-tool profile linking. */
export interface ProfilePermissionStatus {
  /** Current saved opt-in decision for cross-tool profile linking. */
  decision: Decision;
  /** Whether the saved linking choice has not yet received an exact server acknowledgement. */
  pending: boolean;
  /** Whether a shared-profile reset is queued locally and awaiting server acknowledgement. */
  resetPending: boolean;
}

/** Local snapshot of reporting consent, disable flags, and queued unsent data. */
export interface Status {
  /** A saved personal online service choice, if one exists. */
  onlineServices?: OnlineServices;
  /** Saved opt-in decision (`"undecided"`, `"granted"`, or `"declined"`). */
  decision: Decision;
  /** Whether the saved opt-in choice is currently enabled (`true`). */
  optIn: boolean;
  /** Whether opt-in metrics can currently be collected under saved state and process policy. */
  collectOptIn: boolean;
  /** Whether reporting is disabled in saved local state. */
  disabled: boolean;
  /** Whether authenticated remote deletion is queued and awaiting confirmation. */
  deletionPending: boolean;
  /** Number of distinct open metric-dimension buckets awaiting batching. */
  openDimensions: number;
  /** Number of sealed event batches queued for background delivery. */
  queuedBatches: number;
  /** Total number of observations dropped due to local queue capacity limits. */
  dropped: number;
}

/**
 * Why opt-in usage reporting is not collecting, in precedence order. `null` means it collects.
 * Values match `blocked_by` in `contracts/telemetry-command.json`.
 */
export type UsageBlock =
  | "deletion_pending"
  | "do_not_track"
  | "environment"
  | "host_setting"
  | "ci_authorization"
  | "disabled"
  | "declined"
  | "undecided"
  | "expired"
  | "consent_outdated";

/** Caller-owned resource descriptor for verified downloads via `Client.download`. */
export interface Resource {
  /** Retry transient direct GET failures at most twice inside the original deadline. */
  retry?: boolean;
  /** Public product/version only, e.g. ferriki/1.2.3 (node). Never include identifiers or credentials. */
  userAgent?: string;
  /** Validated resource identifier (1–128 lowercase ASCII alphanumeric, `.`, `_`, or `-`). */
  id: string;
  /** Direct HTTPS download URL (redirects, userinfo, query strings, and fragments are unsupported). */
  url: string;
  /** Exact expected byte length of the resource. */
  bytes: number;
  /** Expected lowercase 64-character hexadecimal SHA-256 digest. */
  sha256: string;
  /** Optional registered counter observation recorded after a verified download succeeds. */
  reporting?: { metric: string; dimensions: Dimensions };
}

/** Descriptor for a pinned artifact fetched through a separately authorized signed download URL. */
export interface SignedResource {
  /** Validated resource identifier. */
  id: string;
  /** HTTPS issuer endpoint URL ending in `/v1/downloads`. */
  issuerUrl: string;
  /** Expected HTTPS CDN origin that must match the issued signed URL. */
  cdnOrigin: string;
  /** Normalized artifact path starting with `/` (no `.` or `..` segments). */
  path: string;
  /** Optional for a pinned manifest whose exact length is provided by the issuer. */
  bytes?: number;
  /** Expected lowercase 64-character hexadecimal SHA-256 digest. */
  sha256: string;
  /** Optional registered counter observation recorded after a verified download succeeds. */
  reporting?: Resource["reporting"];
}

/** Time, size, and cancellation limits applied to verified resource downloads. */
export interface DownloadOptions {
  /** Optional `AbortSignal` for cooperative download cancellation. */
  signal?: AbortSignal;
  /** Total request and transfer deadline in milliseconds (default `60000`, maximum `600000`). */
  timeoutMs?: number;
  /** Maximum accepted byte length before aborting with `Integrity` (default `134217728`). */
  maxBytes?: number;
}

/** Machine-readable error codes carried by `TrackingError.code`. */
export type ErrorCode =
  | "Configuration"
  | "State"
  | "Busy"
  | "Clock"
  | "AdditionalPermission"
  | "PreviousIdentity"
  | "Background"
  | "Interaction"
  | "Offline"
  | "Cancelled"
  | "Network"
  | "HttpStatus"
  | "Integrity"
  | "DownloadStorage";

const messages: Record<ErrorCode, string> = {
  Configuration: "invalid client, metric, or resource configuration",
  State: "private client state unavailable or invalid",
  Busy: "client state is busy",
  Clock: "client clock outside supported range",
  AdditionalPermission: "additional permission prerequisites are not met",
  PreviousIdentity: "delete the previous reporting identity before renewing an expired grant",
  Background: "background reporting worker unavailable",
  Interaction: "permission dialog input or output unavailable",
  Offline: "resource unavailable in offline mode",
  Cancelled: "resource download cancelled",
  Network: "request failed or exceeded its deadline",
  HttpStatus: "resource server returned an unsuccessful HTTP status",
  Integrity: "resource size or SHA-256 verification failed",
  DownloadStorage: "temporary resource storage unavailable",
};

/** Advisory error thrown by reporting, consent, and verified download APIs without exposing secrets, URLs, or paths. */
export class TrackingError extends Error {
  /** Machine-readable error category. */
  readonly code: ErrorCode;
  /** HTTP status code returned by the remote server when `code` is `"HttpStatus"`. */
  readonly status?: number;
  /** Create a `TrackingError` for `code` and an optional HTTP `status`. */
  constructor(code: ErrorCode, status?: number) {
    super(messages[code]);
    this.name = "TrackingError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** Throw a `TrackingError` for `code` and an optional HTTP `status`. */
export function fail(code: ErrorCode, status?: number): never {
  throw new TrackingError(code, status);
}
