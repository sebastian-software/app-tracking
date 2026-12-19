import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "../packages/node-client/src/client.ts";
import {
  downloadWithOffline,
  downloadSignedWithOffline,
  isValidSignedUrl,
} from "../packages/node-client/src/download.ts";
import { endpoint } from "../packages/node-client/src/transport.ts";

interface EndpointsContract {
  endpoints: { name: string; url: string; origin_only: boolean; valid: boolean }[];
  signed_issuer_urls: { name: string; url: string; valid: boolean }[];
  signed_paths: { name: string; path: string; valid: boolean }[];
  signed_download_urls: { name: string; prefix: string; url: string; valid: boolean }[];
  download_error_precedence: {
    name: string;
    kind: "direct" | "signed";
    offline: boolean;
    valid_resource: boolean;
    valid_build_token?: boolean;
    cancelled: boolean;
    timeout_ms: number;
    max_bytes: number;
    bytes: number;
    expected_error: string;
  }[];
}

const VALID_DIGEST = "a".repeat(64);
const VALID_TOKEN = "7".repeat(64);
const VALID_SIGNATURE = "A".repeat(43);

test("shared endpoints contract matches Node endpoint, signed URL/path, and error precedence rules", async () => {
  const contract = JSON.parse(
    await readFile("contracts/endpoints.json", "utf8"),
  ) as EndpointsContract;
  const unusedRoot = join(tmpdir(), "app-tracking-endpoints-contract-unused");

  for (const c of contract.endpoints) {
    if (c.valid) {
      assert.ok(endpoint(c.url, c.origin_only), `endpoint valid: ${c.name}`);
      if (c.origin_only) {
        new Client({
          origin: c.url,
          stateRoot: unusedRoot,
          tool: "ardo",
          version: "1.0.0",
        });
      }
    } else {
      assert.throws(() => endpoint(c.url, c.origin_only), { code: "Configuration" }, c.name);
      if (c.origin_only) {
        assert.throws(
          () =>
            new Client({
              origin: c.url,
              stateRoot: unusedRoot,
              tool: "ardo",
              version: "1.0.0",
            }),
          { code: "Configuration" },
          `Client origin rejected: ${c.name}`,
        );
      }
    }
  }

  for (const c of contract.signed_issuer_urls) {
    const resource = {
      id: "theme.nord",
      issuerUrl: c.url,
      cdnOrigin: "https://cdn.example",
      path: "/themes/nord/abcdef01",
      bytes: 10,
      sha256: VALID_DIGEST,
    };
    // With offline: true, valid descriptors reach the Offline check while invalid
    // descriptors fail Configuration before Offline.
    await assert.rejects(
      downloadSignedWithOffline(resource, VALID_TOKEN, {}, true),
      { code: c.valid ? "Offline" : "Configuration" },
      `signed_issuer_urls: ${c.name}`,
    );
  }

  for (const c of contract.signed_paths) {
    const resource = {
      id: "theme.nord",
      issuerUrl: "https://api.example/v1/downloads",
      cdnOrigin: "https://cdn.example",
      path: c.path,
      bytes: 10,
      sha256: VALID_DIGEST,
    };
    await assert.rejects(
      downloadSignedWithOffline(resource, VALID_TOKEN, {}, true),
      { code: c.valid ? "Offline" : "Configuration" },
      `signed_paths: ${c.name}`,
    );
  }

  for (const c of contract.signed_download_urls) {
    const url = c.url.replaceAll("{signature}", VALID_SIGNATURE);
    assert.equal(isValidSignedUrl(url, c.prefix), c.valid, `signed_download_urls: ${c.name}`);
  }

  for (const c of contract.download_error_precedence) {
    const controller = new AbortController();
    if (c.cancelled) controller.abort();
    const options = {
      timeoutMs: c.timeout_ms,
      maxBytes: c.max_bytes,
      signal: controller.signal,
    };
    if (c.kind === "direct") {
      const resource = {
        id: "theme.nord",
        url: c.valid_resource
          ? "https://cdn.example/themes/nord"
          : "http://cdn.example/themes/nord",
        bytes: c.bytes,
        sha256: VALID_DIGEST,
      };
      await assert.rejects(
        async () => await downloadWithOffline(resource, options, c.offline),
        { code: c.expected_error },
        `download_error_precedence: ${c.name}`,
      );
    } else {
      const resource = {
        id: "theme.nord",
        issuerUrl: "https://api.example/v1/downloads",
        cdnOrigin: "https://cdn.example",
        path: c.valid_resource ? "/themes/nord/abcdef01" : "/themes/../nord/abcdef01",
        bytes: c.bytes,
        sha256: VALID_DIGEST,
      };
      const token = c.valid_build_token === false ? "not-a-digest" : VALID_TOKEN;
      await assert.rejects(
        downloadSignedWithOffline(resource, token, options, c.offline),
        { code: c.expected_error },
        `download_error_precedence: ${c.name}`,
      );
    }
  }
});
