import { RetentionError, runRetention } from "./maintenance.ts";
import { maintenanceDatabaseUrl } from "./credentials.ts";
try {
  const url = maintenanceDatabaseUrl();
  if (!url) throw new Error("Maintenance database credential missing");
  // Every subsystem runs even when another fails; a failure never extends the
  // retention deadline of unrelated data.
  await runRetention(url);
  // This repository's Actions logs are public. Actual cleanup counts are private.
  console.log(JSON.stringify({ complete: true }));
} catch (error) {
  // Only static subsystem names are logged; no database or report details.
  if (error instanceof RetentionError)
    console.error(JSON.stringify({ complete: false, failed: error.subsystems }));
  console.error(
    "Retention maintenance failed or reached its budget. Inspect the workflow and last-completion health; no database or report details were logged.",
  );
  process.exitCode = 1;
}
