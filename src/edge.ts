import * as BunnySDK from "@bunny.net/edgescript-sdk";
import { createService } from "./service.ts";
import { createServiceMetrics } from "./service-metrics.ts";
import { createVersionCache } from "./version-cache.ts";
declare const __APP_REVISION__: string;
type Handler = (request: Request) => Promise<Response>;
const deno = (
  globalThis as unknown as { Deno?: { env: { get(name: string): string | undefined } } }
).Deno;
const env = (name: string) => deno?.env.get(name) ?? globalThis.process?.env?.[name];
const runtime = (
  globalThis as unknown as {
    Bunny?: { v1?: { waitUntil?: (work: Promise<unknown>) => void } };
  }
).Bunny;
const cacheStorage = (
  globalThis as unknown as {
    caches?: { open(name: string): Promise<Cache> };
  }
).caches;

// Telemetry, reporting, and storage code (WorkOS, jose, and the database
// driver) loads on first use, so a cold isolate evaluates only the update path
// before it answers a version request. A failed construction is retried on the
// next request, matching the earlier synchronous construction.
function lazy<T>(load: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () =>
    (value ??= load().catch((error: unknown) => {
      value = undefined;
      throw error;
    }));
}
const deferred =
  (load: () => Promise<Handler>): Handler =>
  async (request) =>
    (await load())(request);

const metricsStorage = lazy(async () => {
  const url = env("APP_TRACKING_DATABASE_URL");
  if (!url) throw new Error("Service statistics storage is not configured");
  const { createStorage } = await import("./storage/database.ts");
  return createStorage(url);
});
const telemetry = deferred(
  lazy(async () => {
    const url = env("APP_TRACKING_DATABASE_URL");
    if (!url) throw new Error("Telemetry runtime is not configured");
    const { createTelemetryService } = await import("./telemetry/service.ts");
    return createTelemetryService(url, {
      publicEnabled:
        env("APP_TRACKING_REPORTING_ENABLED") === "1" &&
        env("APP_TRACKING_PUBLIC_USAGE_ENABLED") === "1",
      historyEnabled:
        env("APP_TRACKING_REPORTING_ENABLED") === "1" &&
        env("APP_TRACKING_HISTORY_ENABLED") === "1",
      profilesEnabled:
        env("APP_TRACKING_REPORTING_ENABLED") === "1" &&
        env("APP_TRACKING_PROFILES_ENABLED") === "1",
    });
  }),
);
const reporting = deferred(
  lazy(async () => {
    const url = env("APP_TRACKING_REPORTING_DATABASE_URL");
    const config = {
      clientId: env("APP_TRACKING_WORKOS_CLIENT_ID") ?? "",
      apiKey: env("APP_TRACKING_WORKOS_API_KEY") ?? "",
      organizationId: env("APP_TRACKING_WORKOS_ORGANIZATION_ID") ?? "",
      cookiePassword: env("APP_TRACKING_WORKOS_COOKIE_PASSWORD") ?? "",
      issuer: env("APP_TRACKING_WORKOS_ISSUER") ?? "",
      origin: env("APP_TRACKING_REPORTING_ORIGIN") ?? "",
    };
    if (!url) throw new Error("Reporting runtime is not configured");
    const { createReportingService } = await import("./reporting/service.ts");
    return createReportingService(url, config);
  }),
);

const versionCache = createVersionCache(
  () => {
    if (!cacheStorage) throw new Error("Edge cache unavailable");
    return cacheStorage.open("app-tracking-version-v1");
  },
  (work) => runtime?.v1?.waitUntil?.(work),
);
const serviceMetrics = createServiceMetrics(
  () => (env("APP_TRACKING_SERVICE_METRICS_ENABLED") === "1" ? metricsStorage() : undefined),
  (work) => runtime?.v1?.waitUntil?.(work),
  () => console.warn("service_statistics_write_failed"),
  (count) => console.warn("service_statistics_dropped count=" + count),
);
const handle = createService(
  () => (env("APP_TRACKING_TELEMETRY_ENABLED") === "1" ? telemetry : undefined),
  {
    waitUntil: (work) => runtime?.v1?.waitUntil?.(work),
    onDiagnostic: (event) => console.warn("version_upstream " + JSON.stringify(event)),
  },
  () => (env("APP_TRACKING_REPORTING_ENABLED") === "1" ? reporting : undefined),
  (observation) => {
    if (env("APP_TRACKING_SERVICE_METRICS_ENABLED") === "1" && runtime?.v1?.waitUntil)
      serviceMetrics(observation);
  },
  // With service statistics, every version request reaches this handler, so
  // fresh results are reused from the edge cache. Otherwise the CDN caches
  // fresh responses, and the edge cache only keeps the last eligible result
  // for cold instances.
  () => (env("APP_TRACKING_SERVICE_METRICS_ENABLED") === "1" ? versionCache : undefined),
  () => versionCache,
);
BunnySDK.net.http.serve(async (request) => {
  const response = await handle(request);
  response.headers.set("X-App-Revision", __APP_REVISION__);
  return response;
});
