import { execFile } from "node:child_process";

export interface PsqlOptions {
  statementTimeoutMs?: number;
  timeoutMs?: number;
}

// Keep the connection string/password out of argv, errors, and CI output.
export function psqlEnvironment(url: string, options?: PsqlOptions): NodeJS.ProcessEnv {
  const parsed = new URL(url);
  if (!["postgres:", "postgresql:"].includes(parsed.protocol))
    throw new Error("Invalid database URL");
  const statementTimeoutMs = options?.statementTimeoutMs ?? 10_000;
  if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 1)
    throw new Error("Invalid statement timeout");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  const plaintext = local && parsed.searchParams.get("sslmode") === "disable";
  return {
    ...process.env,
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || "5432",
    PGDATABASE: decodeURIComponent(parsed.pathname.slice(1)),
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGSSLMODE: plaintext ? "disable" : "verify-full",
    PGSSLROOTCERT: plaintext ? undefined : process.env.PGSSLROOTCERT || "system",
    PGCONNECT_TIMEOUT: "10",
    PGOPTIONS: `-c timezone=UTC -c statement_timeout=${statementTimeoutMs}`,
  };
}
export function psql(url: string, sql: string, options?: PsqlOptions): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("Invalid process timeout");
  return new Promise((resolve, reject) => {
    const child = execFile(
      "psql",
      ["-X", "-qAt", "-v", "ON_ERROR_STOP=1"],
      {
        env: psqlEnvironment(url, options),
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          // SQLSTATE is safe; SQL text, parameters and provider errors are not.
          const code = stderr.match(/(?:ERROR|FATAL):\s+([0-9A-Z]{5}):/)?.[1];
          const category =
            /too many (clients|connections)|remaining connection slots|connection limit|max_client_conn/i.test(
              stderr,
            )
              ? "connection_limit"
              : /timeout expired|connection timed out/i.test(stderr)
                ? "connection_timeout"
                : /closed the connection|SSL SYSCALL|unexpected EOF|connection reset/i.test(stderr)
                  ? "connection_closed"
                  : /certificate|SSL error|TLS/i.test(stderr)
                    ? "tls"
                    : /translate host name|name resolution|Name or service not known/i.test(stderr)
                      ? "dns"
                      : error.killed
                        ? "process_timeout"
                        : "other";
          const failure = new Error(`Database operation failed${code ? ` (${code})` : ""}`);
          Object.assign(failure, { category });
          reject(failure);
        } else resolve(stdout.trim());
      },
    );
    child.stdin?.on("error", () => {}); // The child exit callback owns redacted failure reporting.
    child.stdin?.end("\\set VERBOSITY verbose\n" + sql);
  });
}
export const quote = (s: string): string => "'" + s.replaceAll("'", "''") + "'";
