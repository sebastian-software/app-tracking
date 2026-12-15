import assert from "node:assert/strict";
import { test } from "node:test";
import { buildWorkerEnvironment } from "../packages/node-client/src/client.ts";
import { renameWithRetry } from "../packages/node-client/src/state.ts";

test("worker environment forwards CA/proxy vars, sets ELECTRON_RUN_AS_NODE, and strips secrets", () => {
  const env = buildWorkerEnvironment(
    {
      PATH: "/usr/bin",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem",
      NODE_USE_SYSTEM_CA: "1",
      NODE_USE_ENV_PROXY: "1",
      HTTPS_PROXY: "http://proxy.internal:8080",
      NO_PROXY: "localhost,127.0.0.1",
      GITHUB_TOKEN: "ghp_secret",
      AWS_SECRET_ACCESS_KEY: "secret",
    },
    { ...process.versions, electron: "35.0.0" },
  );
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/ssl/corp.pem");
  assert.equal(env.NODE_USE_SYSTEM_CA, "1");
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.equal(env.HTTPS_PROXY, "http://proxy.internal:8080");
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1");
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);

  const nonElectron = buildWorkerEnvironment({ PATH: "/usr/bin" }, { ...process.versions });
  assert.equal(nonElectron.ELECTRON_RUN_AS_NODE, undefined);
});

test("renameWithRetry recovers from transient EPERM/EBUSY/EACCES errors", async () => {
  let attempts = 0;
  await renameWithRetry("a", "b", async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    if (attempts === 2) throw Object.assign(new Error("perm"), { code: "EPERM" });
  });
  assert.equal(attempts, 3);
});
