import { execFile } from "node:child_process";
import { psql, psqlEnvironment, quote } from "../../scripts/storage/psql.ts";

// The lock holder acknowledges acquisition over stdout and stays alive until
// the competing operation finishes. No sleeps, cross-session visibility, or RTT assumptions.
export function withInstallationLock(url: string, id: string, work: () => Promise<void>) {
  return withLockedSQL(
    url,
    `SELECT installation_id FROM app_tracking.reporting_installations WHERE installation_id=${quote(id)} FOR UPDATE;`,
    work,
  );
}
export function withUsageLock(url: string, id: string, work: () => Promise<void>) {
  return withLockedSQL(
    url,
    `SELECT installation_id FROM app_tracking.usage_counts WHERE installation_id=${quote(id)} FOR UPDATE;`,
    work,
  );
}
export function withAdvisoryLock(url: string, key: number, work: () => Promise<void>) {
  if (!Number.isSafeInteger(key)) throw new Error("Invalid advisory lock key");
  return withLockedSQL(url, `SELECT pg_advisory_xact_lock(${key});`, work);
}
export function withEventInstallationLock(
  url: string,
  tool: string,
  id: string,
  work: () => Promise<void>,
) {
  return withLockedSQL(
    url,
    `SELECT pg_advisory_xact_lock(hashtextextended('app-tracking-events-v1:'||${quote(tool)}||':'||${quote(id)},0));`,
    work,
  );
}
export function withServicePairLock(url: string, tool: string, work: () => Promise<void>) {
  return withLockedSQL(
    url,
    `SELECT pg_advisory_xact_lock(741391623,hashtext(${quote(tool)}||':'||((statement_timestamp() AT TIME ZONE 'UTC')::date-date '2000-01-01')::text));`,
    work,
  );
}
async function withLockedSQL(url: string, statement: string, work: () => Promise<void>) {
  let readyResolve!: () => void, readyReject!: (e: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const child = execFile("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1"], {
    env: psqlEnvironment(url),
    timeout: 20_000,
    maxBuffer: 64 * 1024,
  });
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output += String(chunk);
    if (output.includes("APP_TRACKING_LOCK_READY")) readyResolve();
  });
  const closed = new Promise<void>((resolve, reject) => {
    child.once("error", () => {
      const e = new Error("Lock session failed");
      readyReject(e);
      reject(e);
    });
    child.once("close", (code) => {
      if (code === 0) resolve();
      else {
        const e = new Error("Lock session failed");
        readyReject(e);
        reject(e);
      }
    });
  });
  // Attach a rejection handler immediately while acquisition is pending.
  void closed.catch(() => {});
  child.stdin?.on("error", () => {});
  child.stdin?.write(`BEGIN;\n${statement}\n\\echo APP_TRACKING_LOCK_READY\n`);
  try {
    await ready;
    await work();
  } finally {
    child.stdin?.end("COMMIT;\n");
    await closed;
  }
}

export interface UncommittedTransaction {
  pid: number;
  result: string;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
}

// Runs a statement inside an explicit uncommitted transaction and lets the caller
// coordinate concurrent sessions before committing or rolling back.
export async function withUncommittedSQL(
  url: string,
  statement: string,
  work: (tx: UncommittedTransaction) => Promise<void>,
) {
  let readyResolve!: (value: { pid: number; result: string }) => void,
    readyReject!: (e: Error) => void;
  const ready = new Promise<{ pid: number; result: string }>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const child = execFile("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1"], {
    env: psqlEnvironment(url),
    timeout: 20_000,
    maxBuffer: 64 * 1024,
  });
  let output = "";
  let settledReady = false;
  child.stdout?.on("data", (chunk) => {
    output += String(chunk);
    if (!settledReady && output.includes("APP_TRACKING_TX_READY")) {
      settledReady = true;
      const before = output.slice(0, output.indexOf("APP_TRACKING_TX_READY")).trim();
      const lines = before.split("\n").filter(Boolean);
      const pid = Number(lines[0]);
      if (!Number.isInteger(pid) || pid <= 0) {
        readyReject(new Error("Invalid transaction backend PID"));
        return;
      }
      readyResolve({ pid, result: lines.slice(1).join("\n") });
    }
  });
  const closed = new Promise<void>((resolve, reject) => {
    child.once("error", () => {
      const e = new Error("Transaction session failed");
      readyReject(e);
      reject(e);
    });
    child.once("close", (code) => {
      if (code === 0) resolve();
      else {
        const e = new Error("Transaction session failed");
        readyReject(e);
        reject(e);
      }
    });
  });
  void closed.catch(() => {});
  child.stdin?.on("error", () => {});
  child.stdin?.write(
    `BEGIN;\nSELECT pg_backend_pid();\n${statement}\n\\echo APP_TRACKING_TX_READY\n`,
  );
  let finishPromise: Promise<void> | undefined;
  const finish = (command: "COMMIT" | "ROLLBACK") => {
    if (!finishPromise) {
      child.stdin?.end(`${command};\n`);
      finishPromise = closed;
    }
    return finishPromise;
  };
  try {
    const { pid, result } = await ready;
    await work({
      pid,
      result,
      commit: () => finish("COMMIT"),
      rollback: () => finish("ROLLBACK"),
    });
  } finally {
    await finish("ROLLBACK");
  }
}

// Waits until another PostgreSQL session is blocked on an advisory lock held by holderPid.
export async function waitForAdvisoryLockWaiter(observerUrl: string, holderPid: number) {
  if (!Number.isInteger(holderPid) || holderPid <= 0) throw new Error("Invalid holder PID");
  await psql(
    observerUrl,
    `DO $$
    DECLARE
      deadline timestamptz := clock_timestamp() + interval '1200 milliseconds';
    BEGIN
      LOOP
        IF EXISTS (
          SELECT 1 FROM pg_locks waiting
          JOIN pg_locks holder
            ON holder.locktype = 'advisory'
           AND waiting.locktype = 'advisory'
           AND holder.database = waiting.database
           AND holder.classid = waiting.classid
           AND holder.objid = waiting.objid
           AND holder.objsubid = waiting.objsubid
          WHERE holder.pid = ${holderPid}
            AND holder.granted
            AND NOT waiting.granted
        ) THEN
          RETURN;
        END IF;
        IF clock_timestamp() >= deadline THEN
          RAISE EXCEPTION 'advisory_lock_waiter_timeout';
        END IF;
        PERFORM pg_sleep(0.01);
      END LOOP;
    END $$;`,
  );
}
