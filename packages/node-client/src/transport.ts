import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { fail, TrackingError } from "./types.ts";

export function endpoint(input: string, originOnly: boolean): URL {
  try {
    if (typeof input !== "string" || !/^https?:\/\/[^/]/.test(input) || /[?#\\\s]/.test(input))
      fail("Configuration");
    const url = new URL(input);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let loopback = false;
    if (url.protocol === "http:") {
      const authority = input.slice(7).split("/", 1)[0];
      const rawHost = authority.startsWith("[")
        ? authority.endsWith("]") || authority.includes("]:")
          ? authority.slice(1, authority.indexOf("]"))
          : ""
        : authority.split(":")[0];
      // Check the unnormalized host so shortened/encoded IPv4 loopback forms
      // such as http://127.1:8787 are rejected just like in Rust.
      loopback =
        isIP(rawHost) !== 0 && (host === "::1" || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host));
    }
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password ||
      (originOnly && url.pathname !== "/")
    )
      fail("Configuration");
    return url;
  } catch {
    fail("Configuration");
  }
}

export async function request(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ response: IncomingMessage; close: () => void }> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  const close = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  };
  try {
    const useEnvProxy = process.env.NODE_USE_ENV_PROXY === "1";
    const requestHeaders = useEnvProxy ? { ...headers, Connection: "close" } : headers;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method,
          headers: requestHeaders,
          maxHeaderSize: 16_384,
          signal: controller.signal,
          // Keep zero connection pooling by default, but preserve Node's built-in
          // proxy-aware global agent when NODE_USE_ENV_PROXY=1 is configured.
          ...(useEnvProxy ? {} : { agent: false }),
        },
        resolve,
      );
      req.once("error", reject);
      req.end(body);
    });
    return {
      response,
      close: () => {
        response.destroy();
        close();
      },
    };
  } catch {
    close();
    fail(signal?.aborted ? "Cancelled" : "Network");
  }
}

export async function readBody(response: IncomingMessage, limit: number): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of response) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) fail("Network");
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof TrackingError) throw error;
    fail("Network");
  }
}
