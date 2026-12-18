import { psql } from "./psql.ts";
import { maintenanceDatabaseUrl } from "./credentials.ts";
try {
  const url = maintenanceDatabaseUrl();
  if (!url) throw new Error("Operations credential missing");
  const healthy = await psql(url, "SELECT app_tracking.operations_health_v1()");
  if (healthy !== "t") throw new Error("Maintenance or deletion is overdue");
  console.log(JSON.stringify({ retention_recent: true, deletion_backlog_healthy: true }));
} catch {
  console.error(
    "Telemetry operations check failed: database unavailable, retention older than three hours, or deletion pending over one hour. No identifiers or database details were logged.",
  );
  process.exitCode = 1;
}
