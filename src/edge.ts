import * as BunnySDK from "@bunny.net/edgescript-sdk";
import { createService } from "./service.ts";
import { createTelemetryService } from "./telemetry/service.ts";
import { createReportingService } from "./reporting/service.ts";
import { createServiceMetrics } from "./service-metrics.ts";
import { createStorage } from "./storage/database.ts";
import { createVersionCache } from "./version-cache.ts";
declare const __APP_REVISION__: string;
const deno = (
  globalThis as unknown as { Deno?: { env: { get(name: string): string | undefined } } }
).Deno;
const env = (name: string) => deno?.env.get(name) ?? globalThis.process?.env?.[name];
let telemetry: ReturnType<typeof createTelemetryService> | undefined;
let reporting: ReturnType<typeof createReportingService> | undefined;
let metricsStorage: ReturnType<typeof createStorage> | undefined;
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
const versionCache = createVersionCache(
  () => {
    if (!cacheStorage) throw new Error("Edge cache unavailable");
    return cacheStorage.open("app-tracking-version-v1");
  },
  (work) => runtime?.v1?.waitUntil?.(work),
);
const serviceMetrics = createServiceMetrics(
  () => {
    if (env("APP_TRACKING_SERVICE_METRICS_ENABLED") !== "1") return undefined;
    const url = env("APP_TRACKING_DATABASE_URL");
    if (!url) throw new Error("Service statistics storage is not configured");
    return (metricsStorage ??= createStorage(url));
  },
  (work) => runtime?.v1?.waitUntil?.(work),
  () => console.warn("service_statistics_write_failed"),
);
const handle = createService(
  () => {
    if (env("APP_TRACKING_TELEMETRY_ENABLED") !== "1") return undefined;
    const url = env("APP_TRACKING_DATABASE_URL");
    if (!url) throw new Error("Telemetry runtime is not configured");
    return (telemetry ??= createTelemetryService(url, {
      publicEnabled:
        env("APP_TRACKING_REPORTING_ENABLED") === "1" &&
        env("APP_TRACKING_PUBLIC_USAGE_ENABLED") === "1",
      historyEnabled:
        env("APP_TRACKING_REPORTING_ENABLED") === "1" &&
        env("APP_TRACKING_HISTORY_ENABLED") === "1",
      profilesEnabled:
        env("APP_TRACKING_REPORTING_ENABLED") === "1" &&
        env("APP_TRACKING_PROFILES_ENABLED") === "1",
    }));
  },
  { waitUntil: (work) => runtime?.v1?.waitUntil?.(work) },
  () => {
    if (env("APP_TRACKING_REPORTING_ENABLED") !== "1") return undefined;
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
    return (reporting ??= createReportingService(url, config));
  },
  (observation) => {
    if (env("APP_TRACKING_SERVICE_METRICS_ENABLED") === "1" && runtime?.v1?.waitUntil)
      serviceMetrics(observation);
  },
  () => (env("APP_TRACKING_SERVICE_METRICS_ENABLED") === "1" ? versionCache : undefined),
);
BunnySDK.net.http.serve(async (request) => {
  const response = await handle(request);
  response.headers.set("X-App-Revision", __APP_REVISION__);
  return response;
});
