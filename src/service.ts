import { createHandler } from "./handler.ts";
import { failure } from "./telemetry/contract.ts";
import type { ResolverOptions } from "./resolver.ts";
import type { VersionObserver } from "./service-metrics.ts";
import type { VersionCache } from "./version-cache.ts";

type Handler = (request: Request) => Promise<Response>;

// Construct storage lazily: neither startup nor any version/health request
// depends on the telemetry credential or database being available.
export function createService(
  telemetry: () => Handler | undefined,
  options: Partial<ResolverOptions> = {},
  reporting: () => Handler | undefined = () => undefined,
  observer?: VersionObserver,
  cache?: () => VersionCache | undefined,
  fallback?: () => VersionCache | undefined,
): Handler {
  const version = createHandler(options, observer, cache, fallback);
  return async (request) => {
    const path = new URL(request.url).pathname;
    if (
      path === "/v1/public/usage" ||
      path === "/admin" ||
      path.startsWith("/admin/") ||
      path.startsWith("/v1/admin/")
    ) {
      try {
        const handle = reporting();
        return handle ? await handle(request) : failure("not_found");
      } catch {
        return failure("service_unavailable");
      }
    }
    if (
      !path.startsWith("/v1/profile-links/") &&
      !path.startsWith("/v1/shared-profiles/") &&
      !path.startsWith("/v1/history-permissions/") &&
      !path.startsWith("/v1/public-permissions/") &&
      path !== "/v1/usage-batches" &&
      !/^\/v1\/installations\/[^/]+$/.test(path) &&
      path !== "/v1/event-batches" &&
      !/^\/v1\/event-installations\/[0-9a-f]{64}$/.test(path)
    )
      return version(request);
    try {
      const handle = telemetry();
      return handle ? await handle(request) : failure("not_found");
    } catch {
      return failure("service_unavailable");
    }
  };
}
