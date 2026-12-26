const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { after, beforeEach, test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");

function bound(child) {
  const timer = setTimeout(() => child.kill(), 5000);
  child.once("exit", () => clearTimeout(timer));
  return child;
}

let fixture, installed, Client, TrackingError, UpdateClient, UpdateError, CliClient, downloadSigned;
let hostedReportingClient, hostedCiReportingClient, HOSTED_REPORTING_ORIGIN;
// These fixtures exercise a local, interactive-user profile independently of
// the CI host. A separate test verifies environment restrictions explicitly.
for (const name of [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "JENKINS_URL",
  "TF_BUILD",
  "DO_NOT_TRACK",
  "APP_TRACKING_TELEMETRY",
  "APP_TRACKING_SERVICE_STATISTICS",
  "APP_TRACKING_CI",
  "APP_TRACKING_CI_STATE_DIR",
  "APP_TRACKING_STATE_DIR",
])
  delete process.env[name];

const installedFixture = (async () => {
  fixture = await fs.mkdtemp(join(tmpdir(), "app-tracking-node-test-"));
  const source = resolve(__dirname, "..");
  // The release workflow passes the archive it will publish, so the tests
  // install exactly that file instead of packing a second copy.
  const releaseArchive = process.env.APP_TRACKING_TEST_PACKAGE_ARCHIVE;
  const archive = releaseArchive
    ? resolve(releaseArchive)
    : join(
        fixture,
        Object.values(
          JSON.parse(
            execFileSync(
              "npm",
              ["pack", "--json", "--ignore-scripts", "--pack-destination", fixture],
              {
                cwd: source,
                encoding: "utf8",
                shell: process.platform === "win32",
                env: { ...process.env, npm_config_cache: join(fixture, "npm-cache") },
              },
            ),
          ),
        )[0].filename,
      );
  installed = join(fixture, "node_modules/@sebastian-software/app-tracking");
  execFileSync(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--engine-strict",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      archive,
    ],
    {
      cwd: fixture,
      encoding: "utf8",
      shell: process.platform === "win32",
      env: { ...process.env, npm_config_cache: join(fixture, "npm-cache") },
    },
  );
  ({
    Client,
    TrackingError,
    UpdateClient,
    UpdateError,
    CliClient,
    downloadSigned,
    hostedReportingClient,
    hostedCiReportingClient,
    HOSTED_REPORTING_ORIGIN,
  } = require(installed));
  const typeConsumer = join(fixture, "consumer.mts");
  await fs.writeFile(
    typeConsumer,
    `import { Client, TrackingError, UpdateClient, CliClient, gitOrigin, discoverGitOrigin, discoverRepositoryContext, policyFromEnvironment, isCiEnvironment, defaultReportingStateRoot, defaultSharedProfileRoot, defaultCacheRoot, serviceStatisticsPolicy, runTelemetryCommand, offerHostedOptInReminder, HOSTED_REPORTING_NOTICE, HOSTED_REPORTING_REMINDER_TEMPLATE, hostedReportingReminderMessage, download, downloadSigned, type SignedResource, type Update, type CliStatus, type Status, type VerifiedDownload, hostedReportingClient, hostedCiReportingClient, type OnceRecorded, type HostedCliConfig, type TelemetryCommandResult, type ServiceStatisticsEvaluation } from '@sebastian-software/app-tracking';\nconst c = new Client({origin:'https://example.com',stateRoot:'/synthetic/private',tool:'ferriki',version:'1.2.3'});\nconst hosted = hostedReportingClient({tool:'ferriki',version:'1.2.3',offline:true});\nconst ci: Promise<Client> = hostedCiReportingClient({tool:'ferriki',version:'1.2.3',stateRoot:'/synthetic/job'});\nconst record: Promise<OnceRecorded> = hosted.recordOnce('resource.download', {kind:'grammar'});\nconst s: Promise<Status> = c.status();\nconst direct: Promise<VerifiedDownload> = download({retry:true,userAgent:'ferriki/1.2.3 (node)',id:'grammar',url:'https://example.com/grammar',bytes:0,sha256:'0'.repeat(64)});\nconst d: Promise<VerifiedDownload> = c.download({id:'grammar',url:'https://example.com/grammar',bytes:0,sha256:'0'.repeat(64)});\nconst signed: SignedResource = {id:'theme',issuerUrl:'https://example.com/v1/downloads',cdnOrigin:'https://cdn.example.com',path:'/asset',sha256:'0'.repeat(64)};\nconst signedArtifact: Promise<VerifiedDownload> = downloadSigned(signed, '7'.repeat(64));\nconst httpErr = new TrackingError('HttpStatus', 404);\nconst code: string = httpErr.code;\nconst httpStatus: number | undefined = httpErr.status;\nconst updates = new UpdateClient({origin:'https://example.com',cacheRoot:'/synthetic/cache',tool:'ardo',version:'1.0.0',distribution:'github'});\nconst update: Promise<Update | undefined> = updates.check('enabled');\nconst cli = new CliClient({origin:'https://example.com',stateRoot:'/synthetic/private',tool:'ardo',version:'1.0.0',invocation:{metric:'cli.invocation',categories:{build:{command:'build'}}}});\nconst status: Promise<CliStatus> = cli.status();\nconst raw: Promise<string | null | undefined> = gitOrigin('.');\nconst discovered: Promise<string | null | undefined> = discoverGitOrigin('.');\nconst ctx = discoverRepositoryContext('.');\nconst isCi: boolean = isCiEnvironment();\nconst stateRoot: string | undefined = defaultReportingStateRoot('dalo');\nconst profileRoot: string | undefined = defaultSharedProfileRoot();\nconst cacheRoot: string | undefined = defaultCacheRoot('dalo');\nconst statsPolicy: ServiceStatisticsEvaluation = serviceStatisticsPolicy();\nconst policy = policyFromEnvironment({offline: true});\nconst notice: string = HOSTED_REPORTING_NOTICE;\nconst tpl: string = HOSTED_REPORTING_REMINDER_TEMPLATE;\nconst msg: string = hostedReportingReminderMessage('Help', 'dalo telemetry');\nconst cfg: HostedCliConfig = {tool:'dalo',version:'1.4.2',commandName:'dalo telemetry',purpose:'Help',offline:true,interactive:false};\nconst cmdRes: Promise<TelemetryCommandResult> = runTelemetryCommand(cfg, ['status', '--json']);\nconst remRes: Promise<'granted' | 'declined' | 'unavailable'> = offerHostedOptInReminder(cfg);\nconst hostedRem: Promise<'granted' | 'declined' | 'unavailable'> = hosted.requestHostedOptInReminder('Help', 'dalo telemetry');\nconst choice: Promise<'granted' | 'declined' | 'unavailable'> = cli.requestReportingOptInInSettings(notice);\nvoid [ctx, discovered, isCi, stateRoot, profileRoot, cacheRoot, statsPolicy, policy, tpl, msg, cmdRes, remRes, hostedRem, choice, record, s, d, signedArtifact, code, httpStatus, update, status, raw, ci];\n`,
  );
  const root = resolve(__dirname, "../../..");
  execFileSync(
    process.execPath,
    [
      join(root, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--target",
      "es2022",
      "--module",
      "nodenext",
      "--typeRoots",
      join(root, "node_modules/@types"),
      typeConsumer,
    ],
    { cwd: fixture, encoding: "utf8" },
  );
})();

// Node.js 22.0.0 does not await async before hooks (nodejs/node#52764).
// Await the same initialization in each test; the package is installed once.
beforeEach(() => installedFixture);

after(async () => {
  if (fixture) await fs.rm(fixture, { recursive: true, force: true });
});

async function client(extra = {}) {
  return new Client({
    origin: "http://127.0.0.1:1",
    stateRoot: join(await fs.mkdtemp(join(fixture, "state-")), "private"),
    tool: "ferriki",
    version: "1.2.3",
    interaction: "never",
    ...extra,
  });
}

const dimensions = { language: "rust", source: "explicit" };
const body = Buffer.from("synthetic resource\n");
function resource(origin, path = "/resource") {
  return {
    id: "grammar-rust",
    url: `${origin}${path}`,
    bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
  };
}

async function server(handler) {
  const instance = createServer(handler);
  instance.listen(0, "127.0.0.1");
  await once(instance, "listening");
  return {
    origin: `http://127.0.0.1:${instance.address().port}`,
    async close() {
      instance.closeAllConnections();
      await new Promise((resolve) => instance.close(resolve));
    },
  };
}

test("packed package supports CJS and ESM, includes licenses, and does nothing on construction", async () => {
  const imported = await import(pathToFileURL(join(installed, "dist/index.mjs")).href);
  assert.equal(typeof imported.Client, "function");
  await fs.access(join(installed, "LICENSE-MIT"));
  await fs.access(join(installed, "LICENSE-APACHE"));
  const stateRoot = join(fixture, "untouched");
  const c = await client({ stateRoot });
  assert.equal(await c.record("language.use", dimensions), "suppressed");
  assert.equal(await c.requestOptIn("Help improve language support."), "unavailable");
  assert.deepEqual(await c.preview(), { open: [], batches: [] });
  assert.equal((await c.status()).decision, "undecided");
  await assert.rejects(fs.stat(stateRoot), { code: "ENOENT" });
});

test("grants/refusals persist, operations retain call order, and withdrawal discards unsent data", async () => {
  const stateRoot = join(fixture, "shared-state");
  const a = await client({ stateRoot });
  const b = await client({ stateRoot });
  const grant = a.setOptIn(true);
  const record = a.record("language.use", dimensions);
  await grant;
  assert.equal(await record, "counted");
  assert.equal(await b.requestOptIn("Help improve language support."), "granted");
  assert.equal((await b.status()).collectOptIn, true);
  assert.equal((await b.preview()).open[0].count, 1);
  assert.ok(!JSON.stringify(await b.preview()).includes("token"));
  await a.setOptIn(false);
  assert.equal(await b.requestOptIn("Help improve language support."), "declined");
  assert.deepEqual(await b.preview(), { open: [], batches: [] });
  assert.equal(await b.record("language.use", dimensions), "suppressed");
});

test("registered dimensions and configuration reject invalid inputs with sanitized errors", async () => {
  const c = await client();
  await c.setOptIn(true);
  await assert.rejects(
    c.record("language.use", { language: "private-path", source: "explicit" }),
    (e) =>
      e instanceof TrackingError &&
      e.code === "Configuration" &&
      !e.message.includes("private-path"),
  );
  await assert.rejects(c.setOptIn("yes"), { code: "Configuration" });
  assert.equal((await c.status()).collectOptIn, true);
  assert.throws(
    () =>
      new Client({
        origin: "https://example.com",
        stateRoot: "relative",
        tool: "ferriki",
        version: "1.2.3",
      }),
    { code: "Configuration" },
  );
  await assert.rejects(client({ tool: "unregistered" }), { code: "Configuration" });
});

test("offline collection queues locally; deletion and disabling discard unsent rows", async () => {
  const c = await client({ policy: { offline: true } });
  await c.setOptIn(true);
  assert.equal(await c.record("language.use", dimensions), "counted");
  assert.equal(await c.flushInBackground(), false);
  await c.delete();
  const status = await c.status();
  assert.equal(status.disabled, true);
  assert.equal(status.deletionPending, true);
  assert.equal(status.decision, "declined");
  assert.deepEqual(await c.preview(), { open: [], batches: [] });
  assert.equal(await c.flushInBackground(), false);
});

test("status, preview, counts, and repeated vetoes leave durable state.json alone", async () => {
  const stateRoot = join(await fs.mkdtemp(join(fixture, "state-")), "private");
  const c = await client({ stateRoot, policy: { offline: true } });
  await c.setOptIn(true);
  const file = (await fs.readdir(stateRoot, { recursive: true }))
    .map((name) => join(stateRoot, name))
    .find((name) => name.endsWith("state.json"));
  const queueFile = join(resolve(file, ".."), "queue.json");
  const stamp = async (target) => {
    const meta = await fs.stat(target, { bigint: true });
    return `${meta.ino}:${meta.mtimeNs}`;
  };
  const afterOptIn = await stamp(file);

  // Plain counts write only the unsynced queue.json and leave durable state.json untouched.
  assert.equal(await c.record("language.use", dimensions), "counted");
  assert.equal(await stamp(file), afterOptIn);
  const firstQueue = await stamp(queueFile);

  await c.status();
  await c.preview();
  assert.equal((await c.status()).openDimensions, 1);
  assert.equal(await stamp(file), afterOptIn);
  assert.equal(await stamp(queueFile), firstQueue);

  assert.equal(await c.record("language.use", dimensions), "counted");
  assert.equal(await stamp(file), afterOptIn);
  assert.notEqual(await stamp(queueFile), firstQueue);
  assert.equal((await c.preview()).open[0].count, 2);

  // A veto removes queue.json once without touching state.json, then leaves both alone.
  const vetoed = await client({ stateRoot, policy: { offline: true, doNotTrack: true } });
  assert.equal((await vetoed.status()).openDimensions, 0);
  await assert.rejects(fs.stat(queueFile), { code: "ENOENT" });
  assert.equal(await stamp(file), afterOptIn);
  await vetoed.status();
  await vetoed.preview();
  assert.equal(await stamp(file), afterOptIn);

  assert.equal((await c.status()).openDimensions, 0);
  assert.equal(await stamp(file), afterOptIn);
});

test("CI and do-not-track environment restrictions cannot be bypassed by options", async () => {
  process.env.CI = "true";
  const ci = await client({ policy: { ci: false } });
  await ci.setOptIn(true);
  assert.equal(await ci.record("language.use", dimensions), "suppressed");
  assert.equal(await ci.requestOptIn("Help improve language support."), "unavailable");
  delete process.env.CI;
  process.env.DO_NOT_TRACK = "1";
  const veto = await client({ policy: { doNotTrack: false } });
  await veto.setOptIn(true);
  assert.equal(await veto.record("language.use", dimensions), "suppressed");
  delete process.env.DO_NOT_TRACK;
});

test("direct assets follow the shared retry and User-Agent contract", async () => {
  const { download } = require(installed);
  const cases = require("../../../contracts/download-retries.json");
  const validation = await server((_req, res) => res.end(body));
  try {
    for (const userAgent of cases.valid_agents) {
      const file = await download({ ...resource(validation.origin), userAgent });
      await file.close();
    }
    for (const userAgent of cases.invalid_agents) {
      await assert.rejects(async () => download({ ...resource(validation.origin), userAgent }), {
        code: "Configuration",
      });
    }
  } finally {
    await validation.close();
  }
  for (const scenario of cases.cases) {
    const abort = new AbortController();
    const seen = [];
    const mirror = await server((req, res) => {
      seen.push(req.headers);
      const reply = scenario.responses[seen.length - 1];
      if (reply === "reset") return req.socket.destroy();
      if (reply === "partial") {
        res.writeHead(200, { "Content-Length": body.length });
        res.write(body.subarray(0, 3), () => res.destroy());
        return;
      }
      if (scenario.name === "cancel") setTimeout(() => abort.abort(), 50);
      if (scenario.after) res.setHeader("Retry-After", scenario.after);
      if (reply === 302) res.setHeader("Location", "/elsewhere");
      res.writeHead(reply ?? 500);
      res.end(body);
    });
    try {
      const c = await client();
      if (scenario.observe) await c.setOptIn(true);
      const descriptor = {
        ...resource(mirror.origin),
        userAgent: "ferriki/1.2.3 (node)",
        retry: scenario.retry === false ? undefined : true,
        reporting: { metric: "resource.download", dimensions: { kind: "grammar" } },
      };
      if (scenario.name === "digest") descriptor.sha256 = "0".repeat(64);
      const options = { timeoutMs: scenario.timeout_ms, signal: abort.signal };
      const start = performance.now();
      const result = scenario.observe
        ? c.download(descriptor, options)
        : download(descriptor, options);
      if (scenario.error) {
        const expected = { code: scenario.error };
        if (scenario.error === "HttpStatus") expected.status = scenario.responses.at(-1);
        await assert.rejects(result, expected, scenario.name);
      } else {
        const file = await result;
        assert.deepEqual(await fs.readFile(file.path), body);
        await file.close();
      }
      assert.ok(performance.now() - start >= (scenario.wait_ms ?? 0) - 5, scenario.name);
      assert.equal(seen.length, scenario.responses.length, scenario.name);
      for (const headers of seen) {
        assert.equal(headers["user-agent"], descriptor.userAgent);
        assert.deepEqual(Object.keys(headers).sort(), [
          "accept-encoding",
          "connection",
          "host",
          "user-agent",
        ]);
      }
      const preview = await c.preview();
      assert.equal(
        preview.open.reduce((sum, row) => sum + row.count, 0),
        scenario.observe && !scenario.error ? 1 : 0,
      );
    } finally {
      await mirror.close();
    }
  }
});

test("direct assets use the host proxy agent and CA trust, without retrying bad certificates", async () => {
  const https = require("node:https");
  const { download } = require(installed);
  const directory = await fs.mkdtemp(join(fixture, "tls-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
      "-keyout",
      "key.pem",
      "-out",
      "cert.pem",
    ],
    { cwd: directory, stdio: "ignore" },
  );
  const cert = await fs.readFile(join(directory, "cert.pem"));
  const server = https.createServer(
    { cert, key: await fs.readFile(join(directory, "key.pem")) },
    (_req, res) => res.end(body),
  );
  let connections = 0;
  server.on("connection", () => connections++);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const original = https.globalAgent;
  const descriptor = { ...resource("https://127.0.0.1:" + server.address().port), retry: true };
  try {
    https.globalAgent = new https.Agent();
    await assert.rejects(download(descriptor), { code: "Network" });
    assert.equal(connections, 1);
    // A custom proxy agent can route to the mirror and supply a corporate CA.
    let routed = 0;
    class HostAgent extends https.Agent {
      createConnection(options, callback) {
        routed++;
        assert.equal(options.host, "mirror.invalid");
        return super.createConnection(
          { ...options, host: "127.0.0.1", servername: "localhost", port: server.address().port },
          callback,
        );
      }
    }
    https.globalAgent = new HostAgent({ ca: cert });
    const asset = await download({ ...descriptor, url: "https://mirror.invalid/resource" });
    await asset.close();
    assert.equal(routed, 1);
    assert.equal(connections, 2);
  } finally {
    https.globalAgent = original;
    server.closeAllConnections();
    server.close();
  }
});

test("download verifies streaming bytes, exposes a temporary file, and never forwards credentials", async () => {
  let headers;
  const s = await server((req, res) => {
    headers = req.headers;
    res.end(body);
  });
  try {
    const c = await client();
    await c.setOptIn(true);
    const download = await c.download({
      ...resource(s.origin),
      reporting: { metric: "resource.download", dimensions: { kind: "grammar" } },
    });
    assert.equal(download.bytes, body.length);
    assert.deepEqual(await fs.readFile(download.path), body);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    const preview = await c.preview();
    assert.equal(preview.open[0].metric, "resource.download");
    assert.ok(!JSON.stringify(preview).includes(s.origin));
    await download.close();
    await download.close();
    await assert.rejects(fs.stat(download.path), { code: "ENOENT" });
  } finally {
    await s.close();
  }
});

test("signed downloads share the URL contract and isolate build credentials", async () => {
  const cases = require("../../../contracts/signed-download-urls.json");
  const token = "7".repeat(64);
  const path = "/themes/nord/abcdef01";
  const sha256 = resource("").sha256;
  const reporting = { metric: "resource.download", dimensions: { kind: "theme" } };
  const c = await client();
  await c.setOptIn(false);
  let transfers = 0;
  let downloadHeaders;
  let downloadPath;
  const cdn = await server((req, res) => {
    transfers++;
    downloadHeaders = req.headers;
    downloadPath = req.url;
    res.end(body);
  });
  let issuerHeaders;
  let issuerPath;
  let issuerBody;
  let grant;
  const issuer = await server(async (req, res) => {
    issuerHeaders = req.headers;
    issuerPath = req.url;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    issuerBody = JSON.parse(Buffer.concat(chunks));
    res.end(JSON.stringify(grant));
  });
  try {
    const signedResource = {
      id: "theme.nord",
      issuerUrl: issuer.origin + "/v1/downloads",
      cdnOrigin: cdn.origin,
      path,
      sha256,
      reporting,
    };
    let successful = 0;
    for (const { valid, url } of cases) {
      grant = {
        url: url.replace("{cdn}", cdn.origin).replace("{signature}", "A".repeat(43)),
        bytes: body.length,
        sha256,
      };
      if (valid) {
        const artifact = url.includes("?expires=")
          ? await downloadSigned(signedResource, token)
          : await c.downloadSigned(signedResource, token);
        assert.deepEqual(await fs.readFile(artifact.path), body);
        await artifact.close();
        assert.equal(downloadHeaders.authorization, undefined);
        assert.equal(downloadHeaders.cookie, undefined);
        assert.ok(downloadPath.startsWith(path + "?"));
        successful++;
      } else {
        await assert.rejects(c.downloadSigned(signedResource, token), { code: "Integrity" });
      }
      assert.equal(transfers, successful);
      assert.equal(issuerHeaders.authorization, "Bearer " + token);
      assert.equal(issuerPath, "/v1/downloads");
      assert.deepEqual(issuerBody, { path, sha256 });
      assert.equal((await c.preview()).open.length, 0);
    }

    await c.setOptIn(true);
    grant.url = cdn.origin + path + "?token=HS256-" + "A".repeat(43) + "&expires=2000000000";
    await assert.rejects(c.downloadSigned({ ...signedResource, bytes: 1 }, token), {
      code: "Integrity",
    });
    assert.equal((await c.preview()).open.length, 0);
    const artifact = await c.downloadSigned({ ...signedResource, bytes: body.length }, token);
    await artifact.close();
    const preview = await c.preview();
    assert.equal(preview.open[0].metric, "resource.download");
    assert.equal(preview.open[0].count, 1);
    assert.ok(!JSON.stringify(preview).includes(token));
    assert.ok(!JSON.stringify(preview).includes("HS256"));
  } finally {
    await issuer.close();
    await cdn.close();
  }
});

test("signed authorization rejects redirects, offline mode, and cancellation", async () => {
  let requests = 0;
  const issuer = await server((_req, res) => {
    requests++;
    res.writeHead(302, { location: "/redirect" });
    res.end();
  });
  const token = "7".repeat(64);
  const signed = {
    id: "theme.nord",
    issuerUrl: issuer.origin + "/v1/downloads",
    cdnOrigin: issuer.origin,
    path: "/themes/nord/abcdef01",
    sha256: resource("").sha256,
  };
  try {
    const c = await client();
    const offline = await client({ policy: { offline: true } });
    await assert.rejects(offline.downloadSigned(signed, token), { code: "Offline" });
    const managed = await client({
      onlineServices: true,
      stateRoot: join(fixture, "signed-managed"),
    });
    await assert.rejects(managed.downloadSigned(signed, token), { code: "Offline" });
    await assert.rejects(c.downloadSigned(signed, token, { signal: AbortSignal.abort() }), {
      code: "Cancelled",
    });
    await assert.rejects(c.downloadSigned(signed, "token"), { code: "Configuration" });
    assert.equal(requests, 0);
    await assert.rejects(c.downloadSigned(signed, token), { code: "HttpStatus" });
    assert.equal(requests, 1);
  } finally {
    await issuer.close();
  }
});

test("shared download resource IDs are validated before transfer", async () => {
  const cases = require("../../../contracts/download-resource-ids.json");
  let requests = 0;
  const s = await server((_req, res) => {
    requests++;
    res.end(body);
  });
  try {
    const c = await client();
    for (const { id, valid } of cases) {
      const before = requests;
      if (valid) {
        const result = await c.download({ ...resource(s.origin), id });
        assert.equal(result.id, id);
        await result.close();
        assert.equal(requests, before + 1, JSON.stringify(id));
      } else {
        await assert.rejects(c.download({ ...resource(s.origin), id }), { code: "Configuration" });
        assert.equal(requests, before, JSON.stringify(id));
      }
    }
  } finally {
    await s.close();
  }
});

test("invalid downloads, redirects, cancellation, and offline mode do not return artifacts", async () => {
  const s = await server((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/resource" });
      res.end();
    } else res.end(body);
  });
  try {
    const c = await client();
    await assert.rejects(c.download({ ...resource(s.origin), sha256: "0".repeat(64) }), {
      code: "Integrity",
    });
    await assert.rejects(c.download(resource(s.origin, "/redirect")), { code: "HttpStatus" });
    await assert.rejects(c.download(resource(s.origin), { maxBytes: 1 }), {
      code: "Configuration",
    });
    await assert.rejects(c.download(resource(s.origin), { signal: AbortSignal.abort() }), {
      code: "Cancelled",
    });
    await assert.rejects(c.download({ ...resource(s.origin), bytes: 1.5 }), {
      code: "Configuration",
    });
    const offline = await client({ policy: { offline: true } });
    await assert.rejects(offline.download(resource(s.origin)), { code: "Offline" });
    assert.equal((await c.status()).decision, "undecided");
  } finally {
    await s.close();
  }
});

test("a slow download leaves the Node event loop responsive and accepts cancellation", async () => {
  const s = await server((_req, res) => {
    res.write(body.subarray(0, 1));
    const timer = setTimeout(() => res.end(body.subarray(1)), 200);
    res.on("close", () => clearTimeout(timer));
  });
  try {
    const c = await client();
    const abort = new AbortController();
    const pending = c.download(resource(s.origin), { signal: abort.signal });
    let ticked = false;
    setTimeout(() => {
      ticked = true;
      abort.abort();
    }, 20);
    await assert.rejects(pending, { code: "Cancelled" });
    assert.equal(ticked, true);
  } finally {
    await s.close();
  }
});

test(
  "dedicated worker sends maintained event batches, acknowledges them, and deletes the identity",
  { timeout: 15_000 },
  async () => {
    let receivedResolve, deletionResolve;
    let received = new Promise((resolve) => {
      receivedResolve = resolve;
    });
    const deletion = new Promise((resolve) => {
      deletionResolve = resolve;
    });
    let event;
    const s = await server(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (req.method === "DELETE") {
        res.writeHead(204, { "cache-control": "no-store" });
        res.end();
        deletionResolve();
        return;
      }
      event = JSON.parse(raw);
      const { eventBatch } = await import("../../../dist/node-client-test/event-validator.mjs");
      eventBatch(event);
      assert.match(req.headers.authorization, /^Bearer [a-f0-9]{64}$/);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(
        JSON.stringify({
          batch_id: event.batch_id,
          payload_sha256: createHash("sha256").update(raw).digest("hex"),
        }),
      );
      receivedResolve();
    });
    try {
      const c = await client({ origin: s.origin });
      await c.setOptIn(true);
      await c.record("language.use", dimensions);
      assert.equal(await c.flushInBackground(), true);
      await received;
      assert.equal(event.tool_id, "ferriki");
      assert.deepEqual(event.rows[0].dimensions, dimensions);
      await eventually(async () => (await c.status()).queuedBatches === 0);
      assert.equal(await c.flushInBackground(), false);
      await c.delete();
      assert.equal(await c.flushInBackground(), true);
      await deletion;
      await eventually(async () => !(await c.status()).deletionPending);
    } finally {
      await s.close();
    }
  },
);

async function eventually(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      if (await check()) return;
    } catch (error) {
      if (error.code !== "Busy") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("background state did not settle");
}

test(
  "installed workers persist upload and deletion acknowledgements after brief state contention",
  { timeout: 15_000 },
  async () => {
    for (const deleting of [false, true]) {
      let file, held, arrived;
      const acknowledged = new Promise((resolve) => {
        arrived = resolve;
      });
      let requests = 0;
      const s = await server(async (req, res) => {
        requests++;
        let body = "";
        for await (const chunk of req) body += chunk;
        assert.equal(req.method, deleting ? "DELETE" : "POST");
        assert.match(req.headers.authorization, /^Bearer [a-f0-9]{64}$/);
        held = `${file}.lock`;
        await fs.mkdir(held, { mode: 0o700 });
        res.setHeader("cache-control", "no-store");
        if (deleting) res.writeHead(204).end();
        else {
          const batch = JSON.parse(body);
          assert.equal(batch.rows[0].count, 1);
          res.writeHead(200).end(
            JSON.stringify({
              batch_id: batch.batch_id,
              payload_sha256: createHash("sha256").update(body).digest("hex"),
            }),
          );
        }
        arrived();
      });
      try {
        const stateRoot = join(
          await fs.mkdtemp(join(fixture, "worker-state-contention-")),
          "private",
        );
        const c = await client({ origin: s.origin, stateRoot });
        await c.setOptIn(true);
        if (deleting) await c.delete();
        else await c.record("language.use", dimensions);
        file = stateFile(stateRoot, s.origin);
        assert.equal(await c.flushInBackground(), true);
        await acknowledged;
        // A foreground read remains nonblocking while the package worker waits
        // to persist the real HTTP acknowledgement behind the same state lease.
        await assert.rejects(c.status(), { code: "Busy" });
        const pending = JSON.parse(await fs.readFile(file, "utf8"));
        assert.equal(deleting ? pending.deleting : pending.batches.length === 1, true);
        await fs.rmdir(held);
        held = undefined;
        await eventually(async () => {
          const status = await c.status();
          return deleting ? !status.deletionPending : status.queuedBatches === 0;
        });
        assert.equal(requests, 1);
      } finally {
        if (held) await fs.rm(held, { recursive: true, force: true });
        await s.close();
      }
    }
  },
);

test(
  "prolonged worker state contention keeps deletion and its handoff pending",
  { timeout: 5000 },
  async () => {
    const stateRoot = join(await fs.mkdtemp(join(fixture, "worker-state-busy-")), "private");
    const c = await client({ stateRoot });
    await c.setOptIn(true);
    await c.delete();
    const file = stateFile(stateRoot);
    const state = JSON.parse(await fs.readFile(file, "utf8"));
    const nonce = "a".repeat(64);
    state.job = { nonce, generation: state.generation, created: Date.now(), batch: "delete" };
    await fs.writeFile(file, JSON.stringify(state));
    const held = `${file}.lock`;
    await fs.mkdir(held, { mode: 0o700 });
    try {
      await assert.rejects(c.runBackgroundWorker(nonce), { code: "Busy" });
      const pending = JSON.parse(await fs.readFile(file, "utf8"));
      assert.equal(pending.job.nonce, nonce);
      assert.equal(pending.deleting, true);
    } finally {
      await fs.rmdir(held);
    }
    assert.equal((await c.status()).deletionPending, true);
  },
);

test(
  "parallel installed-package processes preserve counts or return explicit bounded contention",
  { timeout: 15_000 },
  async () => {
    const stateRoot = join(fixture, "parallel-state");
    const c = await client({ stateRoot });
    await c.setOptIn(true);
    const script = `
      const { Client } = require(${JSON.stringify(installed)});
      const c = new Client(${JSON.stringify({ origin: "http://127.0.0.1:1", stateRoot, tool: "ferriki", version: "1.2.3", interaction: "never" })});
      (async () => {
        let counted = 0, busy = 0;
        for (let n = 0; n < 20; n++) {
          try {
            await c.record("language.use", ${JSON.stringify(dimensions)});
            counted++;
          } catch (error) {
            if (error.code !== "Busy") throw error;
            busy++;
          }
        }
        process.stdout.write(JSON.stringify({ counted, busy }));
      })().catch((error) => {
        const code = typeof error?.code === "string" && /^[A-Za-z]+$/.test(error.code)
          ? error.code : "Unknown";
        process.stderr.write("record failed: " + code);
        process.exitCode = 1;
      });`;
    const results = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const child = spawn(process.execPath, ["-e", script], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "",
          stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk) => {
          stderr += chunk;
        });
        const [code, signal] = await once(child, "close");
        assert.equal(code, 0, `child exited with code ${code}, signal ${signal}: ${stderr}`);
        const result = JSON.parse(stdout);
        assert.ok(Number.isInteger(result.counted) && result.counted >= 0);
        assert.ok(Number.isInteger(result.busy) && result.busy >= 0);
        assert.equal(result.counted + result.busy, 20);
        return result;
      }),
    );
    const counted = results.reduce((total, result) => total + result.counted, 0);
    // Busy is a valid result and carries no fairness or minimum-throughput promise.
    // Check every acknowledged write, then prove progress after contention ends.
    assert.equal((await c.preview()).open[0]?.count ?? 0, counted);
    assert.equal(await c.record("language.use", dimensions), "counted");
    assert.equal((await c.preview()).open[0].count, counted + 1);
  },
);

function stateFile(stateRoot, origin = "http://127.0.0.1:1") {
  return join(
    stateRoot,
    createHash("sha256").update(origin).digest("hex"),
    "ferriki",
    "node-events-v1",
    "state.json",
  );
}

test("lazy project normalization agrees with every shared Rust golden fixture", async () => {
  const fixtures = JSON.parse(
    await fs.readFile(
      resolve(__dirname, "../../../crates/app-tracking/fixtures/project-identity-v1.json"),
      "utf8",
    ),
  );
  for (const fixture of fixtures.cases) {
    let calls = 0;
    const c = await client({
      projectContext: () => {
        calls++;
        return {
          origin: fixture.origin_unavailable ? undefined : fixture.origin,
          packageJson: fixture.package === null ? undefined : JSON.stringify(fixture.package),
        };
      },
    });
    await c.record("language.use", dimensions);
    assert.equal(calls, 0, fixture.name);
    await c.setOptIn(true);
    await c.record("language.use", dimensions);
    await c.record("language.use", dimensions);
    const row = (await c.preview()).open[0];
    assert.equal(calls, 1, fixture.name);
    assert.equal(row.project_id ?? null, fixture.project_id, fixture.name);
    assert.equal(
      row.project_id_version ?? null,
      fixture.project_id === null ? null : 1,
      fixture.name,
    );
  }
});

test("Node never imports Rust credentials or grants from a neighboring state directory", async () => {
  const stateRoot = join(fixture, "separate-runtimes");
  const nodeFile = stateFile(stateRoot);
  const rustDirectory = resolve(nodeFile, "../../events-v1");
  await fs.mkdir(rustDirectory, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    join(rustDirectory, "state.json"),
    JSON.stringify({ opt_in: true, identity: { token: "synthetic-private-credential" } }),
    { mode: 0o600 },
  );
  const c = await client({ stateRoot });
  assert.equal((await c.status()).decision, "undecided");
  assert.equal(await c.record("language.use", dimensions), "suppressed");
  await assert.rejects(fs.stat(nodeFile), { code: "ENOENT" });
});

test(
  "interrupted writes preserve the last committed state and a crashed process lock can recover",
  { timeout: 15_000, skip: process.platform === "win32" },
  async () => {
    const stateRoot = join(fixture, "crash-state");
    const c = await client({ stateRoot });
    await c.setOptIn(true);
    await c.record("language.use", dimensions);
    const file = stateFile(stateRoot);
    const script = `const {Client}=require(${JSON.stringify(installed)}); const c=new Client({origin:'http://127.0.0.1:1',stateRoot:${JSON.stringify(stateRoot)},tool:'ferriki',version:'1.2.3',interaction:'never',projectContext:()=>{process.stdout.write('locked'); return new Promise(()=>{});}}); c.record('language.use',${JSON.stringify(dimensions)}).catch(()=>{process.exitCode=1}); setInterval(()=>{},1000);`;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await once(child.stdout, "data");
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      await fs.writeFile(`${file}.interrupted.tmp`, '{"incomplete":', { mode: 0o600 });
      // Advance only the orphaned lease clock after confirming the owner exited.
      const past = new Date(Date.now() - 60_000);
      await fs.utimes(`${file}.lock`, past, past);
      assert.equal((await c.preview()).open[0].count, 1);
      assert.equal(await c.record("language.use", dimensions), "counted");
      assert.equal((await c.preview()).open[0].count, 2);
    } finally {
      child.kill("SIGKILL");
    }
  },
);

test(
  "invalid receipts retain an immutable batch and the retry uses the same identity, ID, and bytes",
  { timeout: 15_000 },
  async () => {
    const requests = [];
    const s = await server(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      requests.push({ raw, authorization: req.headers.authorization });
      const batch = JSON.parse(raw);
      res.writeHead(200, { "cache-control": "no-store", "content-type": "application/json" });
      res.end(
        JSON.stringify({
          batch_id: batch.batch_id,
          payload_sha256:
            requests.length === 1 ? "0".repeat(64) : createHash("sha256").update(raw).digest("hex"),
        }),
      );
    });
    try {
      const stateRoot = join(fixture, "retry-state");
      const c = await client({ origin: s.origin, stateRoot });
      await c.setOptIn(true);
      await c.record("language.use", dimensions);
      assert.equal(await c.flushInBackground(), true);
      const file = stateFile(stateRoot, s.origin);
      await eventually(async () => JSON.parse(await fs.readFile(file, "utf8")).failures === 1);
      await eventually(async () => {
        try {
          await fs.stat(join(resolve(file, ".."), "network.lock"));
          return false;
        } catch {
          return true;
        }
      });
      const state = JSON.parse(await fs.readFile(file, "utf8"));
      assert.equal(state.batches.length, 1);
      assert.equal(await c.flushInBackground(), false);
      // Skip the fixture's one-minute retry delay without changing its batch.
      state.nextAttempt = 0;
      await fs.writeFile(file, JSON.stringify(state));
      assert.equal(await c.flushInBackground(), true);
      await eventually(async () => (await c.status()).queuedBatches === 0);
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[1], requests[0]);
    } finally {
      await s.close();
    }
  },
);

test("queued work loses authority immediately on withdrawal, including stale worker nonces", async () => {
  const stateRoot = join(fixture, "withdrawal-state");
  const c = await client({ stateRoot });
  await c.setOptIn(true);
  await c.record("language.use", dimensions);
  const file = stateFile(stateRoot);
  const state = JSON.parse(await fs.readFile(file, "utf8"));
  const nonce = "a".repeat(64);
  state.job = { nonce, generation: state.generation, created: Date.now(), batch: "b".repeat(64) };
  await fs.writeFile(file, JSON.stringify(state));
  await c.setOptIn(false);
  assert.equal(await c.runBackgroundWorker(nonce), false);
  assert.deepEqual(await c.preview(), { open: [], batches: [] });
});

test("changed metric scope discards old data before validation and requires another grant", async () => {
  const stateRoot = join(fixture, "changed-scope");
  const c = await client({ stateRoot });
  await c.setOptIn(true);
  await c.record("language.use", dimensions);
  const file = stateFile(stateRoot);
  const qFile = join(resolve(file, ".."), "queue.json");
  const state = JSON.parse(await fs.readFile(file, "utf8"));
  const queue = JSON.parse(await fs.readFile(qFile, "utf8"));
  state.optInScope = "0".repeat(64);
  queue.optInScope = "0".repeat(64);
  Object.values(queue.open)[0].dimensions.language = "obsolete-value";
  await fs.writeFile(file, JSON.stringify(state));
  await fs.writeFile(qFile, JSON.stringify(queue));
  assert.equal((await c.status()).collectOptIn, false);
  await assert.rejects(fs.stat(qFile), { code: "ENOENT" });
  assert.equal(await c.requestOptIn("Explain the new scope."), "unavailable");
  assert.equal(await c.record("language.use", dimensions), "suppressed");
  assert.deepEqual(await c.preview(), { open: [], batches: [] });
  await c.setOptIn(true);
  assert.equal(await c.record("language.use", dimensions), "counted");
});

test("additional permissions require independent choices and exact authenticated acknowledgements", async () => {
  let mode = "mismatch";
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({
      url: req.url,
      auth: req.headers.authorization,
      tool: req.headers["app-tracking-tool"],
      body: JSON.parse(body),
    });
    if (mode === "redirect") {
      res.writeHead(307, { location: "/elsewhere" });
      res.end();
      return;
    }
    if (mode === "malformed") {
      res.writeHead(200, { "cache-control": "no-store" });
      res.end('{"schema_version":1,"schema_version":1}');
      return;
    }
    const receipt = JSON.parse(body);
    if (mode === "mismatch") receipt.changed_at++;
    res.writeHead(200, { "cache-control": "no-store", "content-type": "application/json" });
    res.end(JSON.stringify(receipt));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const c = await client({ origin: `http://127.0.0.1:${server.address().port}` });
    await assert.rejects(c.setHistoryOptIn(true), { code: "AdditionalPermission" });
    await c.setOptIn(true);
    await assert.rejects(c.setPublicUsageOptIn(true), { code: "AdditionalPermission" });
    await c.setHistoryOptIn(true);
    assert.deepEqual(await c.historyStatus(), { decision: "granted", pending: true });
    assert.equal(await c.syncHistoryPermission(), false);
    mode = "malformed";
    assert.equal(await c.syncHistoryPermission(), false);
    mode = "redirect";
    assert.equal(await c.syncHistoryPermission(), false);
    mode = "exact";
    assert.equal(await c.syncHistoryPermission(), true);
    assert.deepEqual(await c.historyStatus(), { decision: "granted", pending: false });
    await c.setPublicUsageOptIn(true);
    assert.equal(await c.syncPublicUsagePermission(), true);
    assert.match(requests[0].url, /^\/v1\/history-permissions\/events\/[a-f0-9]{64}$/);
    assert.match(requests[0].auth, /^Bearer [a-f0-9]{64}$/);
    assert.equal(requests[0].tool, "ferriki");
    assert.deepEqual(requests[0].body, requests[1].body);
    assert.equal(requests.at(-1).body.revision, "public-usage-v1");
    await c.setHistoryOptIn(false);
    assert.deepEqual(await c.publicUsageStatus(), { decision: "declined", pending: true });
    await c.setHistoryOptIn(true);
    assert.equal((await c.publicUsageStatus()).decision, "declined");
    await c.setOptIn(false);
    assert.equal((await c.historyStatus()).decision, "declined");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("additional permission choices stay pending offline and survive ordinary re-enabling", async () => {
  const c = await client({ policy: { offline: true } });
  await c.setOptIn(true);
  await c.setHistoryOptIn(true);
  await c.setPublicUsageOptIn(true);
  assert.equal(await c.syncHistoryPermission(), false);
  await c.setDisabled(true);
  assert.deepEqual(await c.historyStatus(), { decision: "declined", pending: true });
  assert.deepEqual(await c.publicUsageStatus(), { decision: "declined", pending: true });
  await c.setDisabled(false);
  assert.equal(await c.requestHistoryOptIn("Privacy settings"), "declined");
});

test("unknown and stale affirmative scopes require a fresh choice", async () => {
  const stateRoot = join(await fs.mkdtemp(join(fixture, "scope-")), "private");
  const c = await client({ stateRoot });
  await c.setOptIn(true);
  await c.setHistoryOptIn(true);
  const path = stateFile(stateRoot);
  const state = JSON.parse(await fs.readFile(path, "utf8"));
  state.history.revision = "future-scope";
  state.history.confirmed = true;
  await fs.writeFile(path, JSON.stringify(state), { mode: 0o600 });
  assert.equal((await c.historyStatus()).decision, "undecided");
  assert.equal(await c.syncHistoryPermission(), false);
  await c.setHistoryOptIn(true);
  assert.equal((await c.historyStatus()).pending, true);
  const fresh = JSON.parse(await fs.readFile(path, "utf8"));
  fresh.history.changedAt = Date.now() - 90 * 86400000;
  await fs.writeFile(path, JSON.stringify(fresh), { mode: 0o600 });
  assert.equal(await c.requestHistoryOptIn("Privacy settings"), "unavailable");
  await c.setHistoryOptIn(true);
  assert.ok(
    JSON.parse(await fs.readFile(path, "utf8")).history.changedAt > fresh.history.changedAt,
  );
  await c.delete();
  assert.equal((await c.historyStatus()).decision, "declined");
});

test("a concurrent withdrawal cannot overtake an in-flight permission acknowledgement", async () => {
  let received;
  const seen = new Promise((resolve) => (received = resolve));
  let release;
  const proceed = new Promise((resolve) => (release = resolve));
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received();
    await proceed;
    res.writeHead(200, { "cache-control": "no-store" });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stateRoot = join(await fs.mkdtemp(join(fixture, "race-")), "private");
  const first = await client({ origin, stateRoot });
  const second = await client({ origin, stateRoot });
  try {
    await first.setOptIn(true);
    await first.setHistoryOptIn(true);
    const sync = first.syncHistoryPermission();
    await seen;
    await assert.rejects(second.setHistoryOptIn(false), { code: "Busy" });
    release();
    assert.equal(await sync, true);
    await second.setHistoryOptIn(false);
    assert.deepEqual(await first.historyStatus(), { decision: "declined", pending: true });
  } finally {
    release();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("invalid additional permission state fails closed", async () => {
  const stateRoot = join(await fs.mkdtemp(join(fixture, "invalid-extra-")), "private");
  const c = await client({ stateRoot });
  await c.setOptIn(true);
  await c.setHistoryOptIn(true);
  await c.setPublicUsageOptIn(true);
  const path = stateFile(stateRoot);
  const original = JSON.parse(await fs.readFile(path, "utf8"));
  for (const mutate of [
    (s) => (s.history.changedAt = 253402300800000),
    (s) => (s.publicUsage.revision = "x".repeat(65)),
    (s) => (s.optIn = false),
    (s) => (s.disabled = true),
    (s) => (s.deleting = true),
    (s) => (s.history.enabled = false),
    (s) => (s.identity = null),
  ]) {
    const value = structuredClone(original);
    mutate(value);
    await fs.writeFile(path, JSON.stringify(value), { mode: 0o600 });
    await assert.rejects(c.historyStatus(), { code: "State" });
  }
});

test("stale pending grants cannot sync with an active identity; old withdrawals can", async () => {
  let calls = 0;
  const server = createServer(async (req, res) => {
    calls++;
    let body = "";
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { "cache-control": "no-store" });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stateRoot = join(await fs.mkdtemp(join(fixture, "stale-extra-")), "private");
  const c = await client({ origin, stateRoot });
  try {
    await c.setOptIn(true);
    await c.setHistoryOptIn(true);
    await c.setPublicUsageOptIn(true);
    const path = stateFile(stateRoot, origin);
    const state = JSON.parse(await fs.readFile(path, "utf8"));
    state.identity.lastAcceptedAt = Date.now();
    state.history.changedAt = state.publicUsage.changedAt = Date.now() - 90 * 86400000;
    await fs.writeFile(path, JSON.stringify(state), { mode: 0o600 });
    assert.equal(await c.syncHistoryPermission(), false);
    assert.equal(await c.syncPublicUsagePermission(), false);
    assert.equal(calls, 0);
    await c.setHistoryOptIn(false);
    const withdrawn = JSON.parse(await fs.readFile(path, "utf8"));
    withdrawn.history.changedAt = withdrawn.publicUsage.changedAt = Date.now() - 90 * 86400000;
    await fs.writeFile(path, JSON.stringify(withdrawn), { mode: 0o600 });
    assert.equal(await c.syncHistoryPermission(), true);
    assert.equal(await c.syncPublicUsagePermission(), true);
    assert.equal(calls, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("expired ordinary identity cannot grant or synchronize additional permissions", async () => {
  const stateRoot = join(await fs.mkdtemp(join(fixture, "expired-extra-")), "private");
  const c = await client({ stateRoot });
  await c.setOptIn(true);
  await c.setHistoryOptIn(true);
  const path = stateFile(stateRoot);
  const state = JSON.parse(await fs.readFile(path, "utf8"));
  state.identity.consentedAt = Date.now() - 90 * 86400000;
  state.identity.lastAcceptedAt = 0;
  await fs.writeFile(path, JSON.stringify(state), { mode: 0o600 });
  assert.equal(await c.syncHistoryPermission(), false);
  await assert.rejects(c.setPublicUsageOptIn(true), { code: "AdditionalPermission" });
  assert.equal(await c.requestHistoryOptIn("Settings"), "unavailable");
  await c.delete();
  assert.equal((await c.historyStatus()).decision, "declined");
});

test("concurrent refusal wins over an interactive affirmative answer", async () => {
  const stateRoot = join(await fs.mkdtemp(join(fixture, "prompt-extra-")), "private");
  const options = {
    origin: "http://127.0.0.1:1",
    stateRoot,
    tool: "ferriki",
    version: "1.2.3",
    interaction: "terminal",
  };
  const c = await client(options);
  await c.setOptIn(true);
  const script = `Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true});const {Client}=require(${JSON.stringify(installed)});new Client(${JSON.stringify(options)}).requestHistoryOptIn('Settings').then(v=>console.log(v)).catch(e=>{console.error(e);process.exitCode=1});`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    await new Promise((resolve, reject) => {
      let output = "";
      child.stderr.on("data", (chunk) => {
        output += chunk;
        if (output.includes("Allow monthly summaries? [y/N]")) resolve();
      });
      child.once("error", reject);
      child.once("exit", () => reject(new Error("prompt exited early")));
    });
    await c.setHistoryOptIn(false);
    child.stdin.end("y\n");
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
    assert.match(output, /unavailable/);
    assert.equal((await c.historyStatus()).decision, "declined");
  } finally {
    child.kill();
  }
});

test("settings requests ask again after a saved refusal of an additional scope", async () => {
  const stateRoot = join(await fs.mkdtemp(join(fixture, "prompt-reconsider-")), "private");
  const options = {
    origin: "http://127.0.0.1:1",
    stateRoot,
    tool: "ferriki",
    version: "1.2.3",
    interaction: "terminal",
  };
  const c = await client(options);
  await c.setOptIn(true);
  await c.setHistoryOptIn(false);
  const ask = async (method, input) => {
    const script = `Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true});const {Client}=require(${JSON.stringify(installed)});new Client(${JSON.stringify(options)}).${method}('Settings').then(v=>console.log(v)).catch(e=>{console.error(e);process.exitCode=1});`;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.end(input);
    const [code] = await once(child, "exit");
    assert.equal(code, 0, stderr);
    return { outcome: stdout.trim(), prompted: stderr.includes("Allow monthly summaries? [y/N]") };
  };
  assert.deepEqual(await ask("requestHistoryOptIn", "y\n"), {
    outcome: "declined",
    prompted: false,
  });
  assert.equal((await c.historyStatus()).decision, "declined");
  assert.deepEqual(await ask("requestHistoryOptInInSettings", "y\n"), {
    outcome: "granted",
    prompted: true,
  });
  assert.equal((await c.historyStatus()).decision, "granted");
});

test("profile settings requests don't ask while a shared reset is pending", async () => {
  const root = await fs.mkdtemp(join(fixture, "prompt-profile-reset-"));
  const options = {
    origin: "http://127.0.0.1:1",
    stateRoot: join(root, "private"),
    sharedProfileRoot: join(root, "shared"),
    tool: "ferriki",
    version: "1.2.3",
    interaction: "terminal",
    policy: { offline: true },
  };
  const c = await client(options);
  await c.setOptIn(true);
  await c.setProfileLinking(true);
  await c.setProfileLinking(false);
  await c.requestProfileReset();
  assert.equal(await c.profileResetPending(), true);
  assert.equal((await c.profileStatus()).resetPending, false);
  const script = `Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true});const {Client}=require(${JSON.stringify(installed)});new Client(${JSON.stringify(options)}).requestProfileLinkingInSettings('Settings').then(v=>console.log(v)).catch(e=>{console.error(e);process.exitCode=1});`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end("y\n");
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.equal(stdout.trim(), "unavailable");
  assert.ok(!stderr.includes("Allow profile linking?"), stderr);
});

test("concurrent publication refusal wins over an interactive affirmative answer", async () => {
  const stateRoot = join(await fs.mkdtemp(join(fixture, "prompt-extra-")), "private");
  const options = {
    origin: "http://127.0.0.1:1",
    stateRoot,
    tool: "ferriki",
    version: "1.2.3",
    interaction: "terminal",
  };
  const c = await client(options);
  await c.setOptIn(true);
  await c.setHistoryOptIn(true);
  const script = `Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true});const {Client}=require(${JSON.stringify(installed)});new Client(${JSON.stringify(options)}).requestPublicUsageOptIn('Settings').then(v=>console.log(v)).catch(e=>{console.error(e);process.exitCode=1});`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    await new Promise((resolve, reject) => {
      let output = "";
      child.stderr.on("data", (chunk) => {
        output += chunk;
        if (output.includes("Allow public usage totals? [y/N]")) resolve();
      });
      child.once("error", reject);
      child.once("exit", () => reject(new Error("prompt exited early")));
    });
    await c.setPublicUsageOptIn(false);
    child.stdin.end("y\n");
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
    assert.match(output, /unavailable/);
    assert.equal((await c.publicUsageStatus()).decision, "declined");
  } finally {
    child.kill();
  }
});

test("worker threads never prompt for additional permissions", async () => {
  const stateRoot = join(await fs.mkdtemp(join(fixture, "worker-extra-")), "private");
  const options = {
    origin: "http://127.0.0.1:1",
    stateRoot,
    tool: "ferriki",
    version: "1.2.3",
    interaction: "terminal",
  };
  const c = await client(options);
  await c.setOptIn(true);
  await c.setHistoryOptIn(true);
  const { Worker } = require("node:worker_threads");
  const script = `const {parentPort}=require('node:worker_threads');Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true});const {Client}=require(${JSON.stringify(installed)});new Client(${JSON.stringify(options)}).requestHistoryOptIn('Settings').then(v=>parentPort.postMessage(v));`;
  const worker = new Worker(script, { eval: true });
  assert.equal((await once(worker, "message"))[0], "unavailable");
  await worker.terminate();
});

test("installed reminder claims before input, defers privately, and observes cooldown and decisions", async () => {
  const stateRoot = join(fixture, "reminder");
  const script = `
    Object.defineProperty(process.stdin, 'isTTY', {value:true});
    Object.defineProperty(process.stderr, 'isTTY', {value:true});
    Date.now = () => Number(process.env.TEST_NOW);
    const {Client}=require(${JSON.stringify(installed)});
    const c=new Client({origin:'http://127.0.0.1:1',stateRoot:process.env.TEST_ROOT,tool:'ferriki',version:'1.2.3',projectContext:()=>{throw Error('project accessed')}});
    c.requestOptInReminder('Purpose').then(result=>process.stdout.write(result)).catch(e=>{console.error(e);process.exitCode=1});`;
  async function run(at, answer) {
    const child = bound(
      spawn(process.execPath, ["-e", script], {
        env: { ...process.env, TEST_ROOT: stateRoot, TEST_NOW: String(at) },
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    let output = "",
      prompt = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => {
      prompt += chunk;
      if (prompt.includes("Your choice [later]:") && answer !== null) child.stdin.end(answer);
    });
    if (answer === null) child.stdin.end();
    const [code] = await once(child, "exit");
    assert.equal(code, 0, prompt);
    return { output, prompt };
  }
  let at = 1_000_000_000_000;
  const day = 86_400_000;
  const delays = JSON.parse(
    await fs.readFile(resolve(__dirname, "../../../contracts/reminder-schedule.fixture.json")),
  );
  const directory = join(
    stateRoot,
    createHash("sha256").update("http://127.0.0.1:1").digest("hex"),
    "ferriki",
    "node-events-v1",
  );
  const stateFile = join(directory, "state.json");
  const reminderFile = join(directory, "permission-reminder.json");
  for (const days of delays) {
    const offered = await run(at, "\n");
    assert.equal(offered.output, "unavailable");
    assert.ok(
      offered.prompt.includes(`Ask again in ${days} ${days === 1 ? "day" : "days"} (default)`),
    );
    const saved = JSON.parse(await fs.readFile(stateFile));
    assert.equal(saved.identity, null);
    assert.deepEqual(saved.open, {});
    assert.deepEqual(saved.batches, []);
    assert.equal(saved.job, null);
    for (const time of [at - 1, at, at + days * day - 1]) {
      assert.deepEqual(await run(time, null), { output: "unavailable", prompt: "" });
    }
    at += days * day;
  }

  // A legacy reminder has only a timestamp and still waits its promised 14 days.
  await fs.unlink(reminderFile);
  const legacyDue = at + 13 * day;
  assert.deepEqual(await run(legacyDue - 1, null), { output: "unavailable", prompt: "" });
  assert.match((await run(legacyDue, "later\n")).prompt, /Ask again in 30 days/);

  // The new claim is safe even if writing the legacy timestamp was interrupted.
  const interruptedAt = legacyDue + 30 * day;
  await fs.writeFile(reminderFile, JSON.stringify({ at: interruptedAt, step: 5 }));
  assert.deepEqual(await run(interruptedAt + 89 * day, null), {
    output: "unavailable",
    prompt: "",
  });
  const granted = await run(interruptedAt + 90 * day, "yes\n");
  assert.match(granted.prompt, /Ask again in 1 day \(default/);
  assert.equal(granted.output, "granted");
  assert.deepEqual(await run(interruptedAt + 91 * day, null), { output: "granted", prompt: "" });
});

test("reminder interruption, concurrent claim, and refusal during the prompt remain safe", async () => {
  const stateRoot = join(fixture, "reminder-race");
  const opts = { origin: "http://127.0.0.1:1", stateRoot, tool: "ferriki", version: "1.2.3" };
  const script = `Object.defineProperty(process.stdin,'isTTY',{value:true}); Object.defineProperty(process.stderr,'isTTY',{value:true}); const {Client}=require(${JSON.stringify(installed)}); new Client(${JSON.stringify(opts)}).requestOptInReminder('Purpose').then(x=>process.stdout.write(x)).catch(e=>{console.error(e);process.exitCode=1});`;
  const launch = () =>
    bound(spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] }));
  const first = launch();
  let prompt = "";
  first.stderr.on("data", (data) => (prompt += data));
  while (!prompt.includes("Your choice [later]:"))
    await Promise.race([
      once(first.stderr, "data"),
      once(first, "exit").then(() => {
        throw Error("prompt process exited");
      }),
    ]);
  const second = launch();
  let result = "";
  second.stdout.on("data", (data) => (result += data));
  assert.equal((await once(second, "exit"))[0], 0);
  assert.equal(result, "unavailable");
  const c = new Client({ ...opts, interaction: "never" });
  await c.setOptIn(false);
  let firstResult = "";
  first.stdout.on("data", (data) => (firstResult += data));
  first.stdin.end("yes\n");
  assert.equal((await once(first, "exit"))[0], 0);
  assert.equal(firstResult, "declined");
  assert.equal((await c.status()).decision, "declined");

  const interruptedRoot = join(fixture, "reminder-interrupted");
  const interruptedScript = script.replace(
    JSON.stringify(stateRoot),
    JSON.stringify(interruptedRoot),
  );
  const interrupted = bound(
    spawn(process.execPath, ["-e", interruptedScript], {
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );
  let interruption = "";
  interrupted.stderr.on("data", (data) => (interruption += data));
  while (!interruption.includes("Your choice [later]:"))
    await Promise.race([
      once(interrupted.stderr, "data"),
      once(interrupted, "exit").then(() => {
        throw Error("prompt process exited");
      }),
    ]);
  interrupted.stdin.end("yes");
  let interruptedResult = "";
  interrupted.stdout.on("data", (data) => (interruptedResult += data));
  assert.equal((await once(interrupted, "exit"))[0], 0);
  assert.equal(interruptedResult, "unavailable");
  assert.equal(
    (await new Client({ ...opts, stateRoot: interruptedRoot, interaction: "never" }).status())
      .decision,
    "undecided",
  );
});

test(
  "reminder choices, crashes, and restrictions preserve consent and avoid network",
  { timeout: 20000 },
  async () => {
    let requests = 0;
    const service = await server((req, res) => {
      requests++;
      res.end();
    });
    try {
      async function run(root, answer, options = {}) {
        const opts = {
          origin: service.origin,
          stateRoot: root,
          tool: "ferriki",
          version: "1.2.3",
          ...options,
        };
        const script = `Object.defineProperty(process.stdin,'isTTY',{value:true}); Object.defineProperty(process.stderr,'isTTY',{value:true}); const {Client}=require(${JSON.stringify(installed)}); const c=new Client(${JSON.stringify(opts)}); c.requestOptInReminder('Purpose').then(x=>process.stdout.write(x)).catch(e=>{console.error(e);process.exitCode=1});`;
        const child = bound(
          spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] }),
        );
        let output = "",
          prompt = "";
        child.stdout.on("data", (data) => (output += data));
        child.stderr.on("data", (data) => {
          prompt += data;
          if (prompt.includes("Your choice [later]:") && answer !== null) {
            if (answer === "crash") child.kill();
            else child.stdin.end(answer);
          }
        });
        if (answer === null) child.stdin.end();
        const [code, signal] = await once(child, "exit");
        if (answer === "crash") assert.ok(signal);
        else assert.equal(code, 0, prompt);
        return { output, prompt };
      }
      // "no" is ambiguous between later and never, so it asks again before declining.
      for (const answer of ["never\n", "no\nnever\n"]) {
        const root = join(fixture, `reminder-${answer.trim().split("\n")[0]}`);
        const first = await run(root, answer);
        assert.equal(first.output, "declined");
        assert.match(first.prompt, /Is ferriki working well for you\?/);
        assert.match(first.prompt, /sharing optional usage statistics/);
        assert.equal((await run(root, null)).output, "declined");
      }
      const withdrawal = join(fixture, "reminder-withdrawal");
      const c = new Client({
        origin: service.origin,
        stateRoot: withdrawal,
        tool: "ferriki",
        version: "1.2.3",
        interaction: "never",
      });
      await c.setOptIn(true);
      await c.setOptIn(false);
      assert.equal((await run(withdrawal, null)).output, "declined");
      const crash = join(fixture, "reminder-crash");
      await run(crash, "crash");
      assert.equal((await run(crash, null)).output, "unavailable");
      const crashed = new Client({
        origin: service.origin,
        stateRoot: crash,
        tool: "ferriki",
        version: "1.2.3",
        interaction: "never",
      });
      assert.equal((await crashed.status()).decision, "undecided");
      const crashDir = join(
        crash,
        createHash("sha256").update(service.origin).digest("hex"),
        "ferriki",
        "node-events-v1",
      );
      const crashFile = join(crashDir, "state.json");
      assert.equal(JSON.parse(await fs.readFile(crashFile)).identity, null);
      assert.deepEqual(await crashed.preview(), { open: [], batches: [] });
      assert.equal(
        (
          await run(join(fixture, "reminder-ci"), null, {
            policy: { ci: true, isolatedCiState: true, ciRevision: "telemetry-v1" },
          })
        ).output,
        "unavailable",
      );
      assert.equal(
        (await run(join(fixture, "reminder-never-interact"), null, { interaction: "never" }))
          .output,
        "unavailable",
      );
      const deferred = join(fixture, "reminder-network");
      assert.equal((await run(deferred, "later\n")).output, "unavailable");
      const d = new Client({
        origin: service.origin,
        stateRoot: deferred,
        tool: "ferriki",
        version: "1.2.3",
        interaction: "never",
      });
      assert.equal(await d.record("language.use", dimensions), "suppressed");
      assert.equal(await d.flushInBackground(), false);
      assert.equal(requests, 0);
    } finally {
      await service.close();
    }
  },
);

test(
  "simultaneous reminder claims on existing settings show at most one prompt",
  { timeout: 15000 },
  async () => {
    const root = join(fixture, "reminder-simultaneous");
    const opts = {
      origin: "http://127.0.0.1:1",
      stateRoot: root,
      tool: "ferriki",
      version: "1.2.3",
    };
    const c = new Client({ ...opts, interaction: "never" });
    await c.setDisabled(false);
    const script = `Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true});const {Client}=require(${JSON.stringify(installed)});new Client(${JSON.stringify(opts)}).requestOptInReminder('Purpose').then(x=>process.stdout.write(x)).catch(e=>{if(e.code==='Busy')process.stdout.write('Busy');else{console.error(e);process.exitCode=1}});`;
    const children = Array.from({ length: 4 }, () =>
      bound(spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] })),
    );
    const results = await Promise.all(
      children.map(async (child) => {
        let output = "",
          prompt = "";
        child.stdout.on("data", (x) => (output += x));
        child.stderr.on("data", (x) => {
          prompt += x;
          if (prompt.includes("Your choice [later]:")) child.stdin.end("later\n");
        });
        const [code] = await once(child, "exit");
        assert.equal(code, 0, prompt);
        return { output, prompt };
      }),
    );
    // Foreground reads and claims can return bounded contention. The winner
    // must still claim exactly one prompt; other errors remain test failures.
    assert.ok(results.every((x) => x.output === "unavailable" || x.output === "Busy"));
    assert.equal(results.filter((x) => x.prompt.includes("Your choice [later]:")).length, 1);
    assert.equal((await c.status()).decision, "undecided");
  },
);

test("worker threads and nonterminal sessions cannot claim reminders", async () => {
  const { Worker } = require("node:worker_threads");
  const root = join(fixture, "reminder-worker");
  const options = {
    origin: "http://127.0.0.1:1",
    stateRoot: root,
    tool: "ferriki",
    version: "1.2.3",
  };
  const source = `const {parentPort}=require('node:worker_threads'); Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true}); const {Client}=require(${JSON.stringify(installed)}); new Client(${JSON.stringify(options)}).requestOptInReminder('Purpose').then(x=>parentPort.postMessage(x)).catch(e=>parentPort.postMessage('error:'+e.message));`;
  const worker = new Worker(source, { eval: true });
  assert.equal((await once(worker, "message"))[0], "unavailable");
  await worker.terminate();
  await assert.rejects(fs.stat(root), { code: "ENOENT" });
  const c = new Client(options);
  assert.equal(await c.requestOptInReminder("Purpose"), "unavailable");
  await assert.rejects(fs.stat(root), { code: "ENOENT" });
});

test("reminder timestamp rejects values beyond the supported clock range", async () => {
  const root = join(fixture, "reminder-invalid-time");
  const options = {
    origin: "http://127.0.0.1:1",
    stateRoot: root,
    tool: "ferriki",
    version: "1.2.3",
    interaction: "never",
  };
  const c = new Client(options);
  await c.setDisabled(false);
  const dir = join(
    root,
    createHash("sha256").update(options.origin).digest("hex"),
    "ferriki",
    "node-events-v1",
  );
  const file = join(dir, "state.json");
  const state = JSON.parse(await fs.readFile(file));
  state.lastPermissionPromptAt = 253_402_300_800_000;
  await fs.writeFile(file, JSON.stringify(state));
  await assert.rejects(c.requestOptInReminder("Purpose"), { code: "State" });
});

test("v2 profile shares one file across Rust and installed Node with separate choices", async () => {
  const root = resolve(__dirname, "../../..");
  execFileSync("cargo", ["build", "--locked", "--example", "unified-client-fixture"], {
    cwd: root,
    stdio: "pipe",
  });
  const binary = join(
    root,
    "target",
    "debug",
    "examples",
    `unified-client-fixture${process.platform === "win32" ? ".exe" : ""}`,
  );
  const origin = "http://127.0.0.1:1";
  for (const rustFirst of [true, false]) {
    const dir = await fs.mkdtemp(join(fixture, "profile-"));
    const shared = join(dir, "shared");
    const node = await client({ stateRoot: join(dir, "node"), sharedProfileRoot: shared, origin });
    const env = {
      ...process.env,
      APP_TRACKING_FIXTURE_ORIGIN: origin,
      APP_TRACKING_FIXTURE_ROOT: join(dir, "rust"),
      APP_TRACKING_FIXTURE_SHARED: shared,
    };
    const rust = (op) => execFileSync(binary, [op], { cwd: root, env, encoding: "utf8" });
    await node.setOptIn(true);
    assert.equal((await node.profileStatus()).decision, "undecided");
    if (rustFirst) rust("profile-enable");
    else await node.setProfileLinking(true);
    const file = join(
      shared,
      "profiles-v2",
      createHash("sha256").update(origin).digest("hex"),
      "profile.json",
    );
    const first = JSON.parse(await fs.readFile(file, "utf8"));
    assert.notEqual(first.profile_id, first.token);
    if (rustFirst) await node.setProfileLinking(true);
    else rust("profile-enable");
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), first);
    assert.equal((await node.profileStatus()).decision, "granted");
    assert.match(rust("profile-status"), /Granted/);
    const nodeState = JSON.parse(
      await fs.readFile(
        resolve(
          dir,
          "node",
          createHash("sha256").update(origin).digest("hex"),
          "ferriki",
          "node-events-v1",
          "state.json",
        ),
        "utf8",
      ),
    );
    assert.equal(nodeState.schemaVersion, 2);
    assert.notEqual(nodeState.identity.id, first.profile_id);
    assert.notEqual(nodeState.identity.token, first.token);
    rust("profile-reset");
    assert.equal(await node.profileResetPending(), true);
    assert.equal(await node.syncProfileReset(), false);
    assert.equal((await node.profileStatus()).decision, "undecided");
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).profile_id, first.profile_id);
  }
});

test("v2 profile lock fails closed until explicit recovery after all processes stop", async () => {
  const root = await fs.mkdtemp(join(fixture, "profile-lock-"));
  const shared = join(root, "shared");
  const origin = "http://127.0.0.1:1";
  const c = await client({ stateRoot: join(root, "state"), sharedProfileRoot: shared, origin });
  await c.setOptIn(true);
  await c.setProfileLinking(true);
  const dir = join(shared, "profiles-v2", createHash("sha256").update(origin).digest("hex"));
  await fs.mkdir(join(dir, "profile.lock"));
  await assert.rejects(c.profileStatus(), { code: "Busy" });
  await fs.rmdir(join(dir, "profile.lock"));
  assert.equal((await c.profileStatus()).decision, "granted");
});

test("profile sync requires exact acknowledgements and never rotates on missing or wrong reset", async () => {
  let mode = "mismatch";
  let seen = [];
  const s = await server(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    seen.push({ path: req.url, auth: req.headers.authorization, body: body && JSON.parse(body) });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    if (mode === "unauthorized") {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { code: "unauthorized" } }));
      return;
    }
    if (req.method === "PUT") {
      const value = JSON.parse(body);
      delete value.profile_token;
      if (mode === "mismatch") value.profile_id = "0".repeat(64);
      res.end(JSON.stringify(value));
    } else if (mode === "missing") {
      res.statusCode = 404;
      res.end(JSON.stringify({ schema_version: 1, error: { code: "installation_not_found" } }));
    } else {
      const id = req.url.split("/").pop();
      res.end(
        JSON.stringify({
          schema_version: 1,
          revision: "profile-linking-v1",
          profile_id: mode === "mismatch" ? "0".repeat(64) : id,
          status: "deleted",
        }),
      );
    }
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "profile-sync-"));
    const c = await client({
      origin: s.origin,
      stateRoot: join(root, "state"),
      sharedProfileRoot: join(root, "shared"),
    });
    await assert.rejects(c.setProfileLinking(true), { code: "AdditionalPermission" });
    await c.setOptIn(true);
    await c.setProfileLinking(true);
    assert.equal((await c.profileStatus()).pending, true);
    assert.equal(await c.syncProfileLinking(), false);
    mode = "ok";
    assert.equal(await c.syncProfileLinking(), true);
    assert.notEqual(seen[0].auth, `Bearer ${seen[0].body.profile_token}`);
    const previous = seen[0].body.profile_id;
    await c.requestProfileReset();
    mode = "missing";
    assert.equal(await c.syncProfileReset(), false);
    mode = "mismatch";
    assert.equal(await c.syncProfileReset(), false);
    mode = "unauthorized";
    assert.equal(await c.syncProfileReset(), false);
    assert.equal(await c.profileResetPending(), true);
    mode = "ok";
    assert.equal(await c.syncProfileReset(), true);
    assert.equal((await c.profileStatus()).decision, "undecided");
    const shared = join(
      root,
      "shared",
      "profiles-v2",
      createHash("sha256").update(s.origin).digest("hex"),
      "profile.json",
    );
    assert.notEqual(JSON.parse(await fs.readFile(shared, "utf8")).profile_id, previous);
  } finally {
    await s.close();
  }
});

test("Rust and Node release locks across profile sync and contend on an active v2 lock", async () => {
  const repo = resolve(__dirname, "../../..");
  const binary = join(
    repo,
    "target",
    "debug",
    "examples",
    `unified-client-fixture${process.platform === "win32" ? ".exe" : ""}`,
  );
  for (const rustFirst of [false, true]) {
    let arrive;
    const arrived = new Promise((resolve) => {
      arrive = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const s = await server(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      arrive();
      await gate;
      const value = JSON.parse(body);
      delete value.profile_token;
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(value));
    });
    try {
      const root = await fs.mkdtemp(join(fixture, "profile-contention-"));
      const shared = join(root, "shared");
      const c = await client({
        origin: s.origin,
        stateRoot: join(root, "node"),
        sharedProfileRoot: shared,
      });
      const env = {
        ...process.env,
        APP_TRACKING_FIXTURE_ORIGIN: s.origin,
        APP_TRACKING_FIXTURE_ROOT: join(root, "rust"),
        APP_TRACKING_FIXTURE_SHARED: shared,
      };
      const run = (op) => execFileSync(binary, [op], { cwd: repo, env, encoding: "utf8" });
      await c.setOptIn(true);
      await c.setProfileLinking(true);
      run("profile-enable");
      if (rustFirst) {
        const child = bound(spawn(binary, ["profile-sync"], { cwd: repo, env, stdio: "ignore" }));
        await arrived;
        // Neither profile.lock nor state.lock is held across the HTTP call.
        assert.equal((await c.profileStatus()).decision, "granted");
        release();
        const [code] = await once(child, "exit");
        assert.equal(code, 0);
      } else {
        const syncing = c.syncProfileLinking();
        await arrived;
        assert.match(run("profile-status"), /Granted/);
        release();
        assert.equal(await syncing, true);
      }
      // An active/stale profile.lock still makes both runtimes fail closed with Busy.
      const lock = join(
        shared,
        "profiles-v2",
        createHash("sha256").update(s.origin).digest("hex"),
        "profile.lock",
      );
      await fs.mkdir(lock, { mode: 0o700 });
      await assert.rejects(c.profileStatus(), { code: "Busy" });
      await assert.rejects(c.requestProfileReset(), { code: "Busy" });
      assert.throws(() => run("profile-status"));
      assert.throws(() => run("profile-reset"));
      await fs.rmdir(lock);
      assert.equal((await c.profileStatus()).decision, "granted");
      assert.match(run("profile-status"), /Granted/);
    } finally {
      release();
      await s.close();
    }
  }
});

test("a delayed first link cannot make a missing-profile reset rotate", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let arrived;
  const waiting = new Promise((resolve) => {
    arrived = resolve;
  });
  let lateApplied = false;
  const s = await server(async (req, res) => {
    if (req.method === "PUT") {
      let data = "";
      for await (const part of req) data += part;
      arrived();
      await gate;
      lateApplied = true;
      const body = JSON.parse(data);
      delete body.profile_token;
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(body));
    } else {
      res.statusCode = 404;
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ schema_version: 1, error: { code: "installation_not_found" } }));
    }
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "profile-late-"));
    const c = await client({
      origin: s.origin,
      stateRoot: join(root, "state"),
      sharedProfileRoot: join(root, "shared"),
    });
    await c.setOptIn(true);
    await c.setProfileLinking(true);
    const file = join(
      root,
      "shared",
      "profiles-v2",
      createHash("sha256").update(s.origin).digest("hex"),
      "profile.json",
    );
    const id = JSON.parse(await fs.readFile(file, "utf8")).profile_id;
    const pending = c.syncProfileLinking();
    await waiting;
    assert.equal(await pending, false);
    await c.requestProfileReset();
    assert.equal(await c.syncProfileReset(), false);
    release();
    await eventually(async () => lateApplied);
    const after = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(after.profile_id, id);
    assert.equal(after.reset_pending, true);
    assert.equal((await c.profileStatus()).decision, "undecided");
    assert.equal(await c.syncProfileLinking(), false);
  } finally {
    release();
    await s.close();
  }
});

test("simultaneous Rust and Node creation converges or reports retryable contention", async () => {
  const repo = resolve(__dirname, "../../..");
  const binary = join(
    repo,
    "target",
    "debug",
    "examples",
    `unified-client-fixture${process.platform === "win32" ? ".exe" : ""}`,
  );
  const root = await fs.mkdtemp(join(fixture, "profile-race-"));
  const origin = "http://127.0.0.1:1";
  const shared = join(root, "shared");
  const c = await client({ origin, stateRoot: join(root, "node"), sharedProfileRoot: shared });
  await c.setOptIn(true);
  const env = {
    ...process.env,
    APP_TRACKING_FIXTURE_ORIGIN: origin,
    APP_TRACKING_FIXTURE_ROOT: join(root, "rust"),
    APP_TRACKING_FIXTURE_SHARED: shared,
  };
  const child = bound(spawn(binary, ["profile-enable"], { cwd: repo, env, stdio: "pipe" }));
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const attempt = c.setProfileLinking(true).then(
    () => "ok",
    (error) => error.code,
  );
  const [code] = await once(child, "close");
  const nodeResult = await attempt;
  assert.ok(nodeResult === "ok" || nodeResult === "Busy");
  assert.ok(
    code === 0 || (code === 1 && /^Error: Busy\s*$/.test(stderr)),
    `unexpected Rust failure: ${stderr}`,
  );
  if (nodeResult === "Busy") await c.setProfileLinking(true);
  if (code !== 0) execFileSync(binary, ["profile-enable"], { cwd: repo, env, stdio: "pipe" });
  assert.equal((await c.profileStatus()).decision, "granted");
  assert.match(
    execFileSync(binary, ["profile-status"], { cwd: repo, env, encoding: "utf8" }),
    /Granted/,
  );
});

test("a never-registered profile remains pending while offline", async () => {
  const root = await fs.mkdtemp(join(fixture, "profile-offline-reset-"));
  const c = await client({
    stateRoot: join(root, "state"),
    sharedProfileRoot: join(root, "shared"),
    policy: { offline: true },
  });
  await c.setOptIn(true);
  await c.setProfileLinking(true);
  await c.requestProfileReset();
  assert.equal(await c.syncProfileReset(), false);
  assert.equal((await c.profileStatus()).decision, "undecided");
  assert.equal(await c.profileResetPending(), true);
});

test("killing Rust profile sync mid-request leaves no stale v2 lock, and stale locks degrade telemetry status", async () => {
  const repo = resolve(__dirname, "../../..");
  const binary = join(
    repo,
    "target",
    "debug",
    "examples",
    `unified-client-fixture${process.platform === "win32" ? ".exe" : ""}`,
  );
  let arrived;
  const waiting = new Promise((resolve) => {
    arrived = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const s = await server(async (req, res) => {
    for await (const _ of req) {
      /* consume request */
    }
    arrived();
    await gate;
    res.setHeader("Cache-Control", "no-store");
    res.end("{}");
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "profile-crash-"));
    const shared = join(root, "shared");
    const c = await client({
      origin: s.origin,
      stateRoot: join(root, "node"),
      sharedProfileRoot: shared,
    });
    const env = {
      ...process.env,
      APP_TRACKING_FIXTURE_ORIGIN: s.origin,
      APP_TRACKING_FIXTURE_ROOT: join(root, "rust"),
      APP_TRACKING_FIXTURE_SHARED: shared,
    };
    await c.setOptIn(true);
    await c.setProfileLinking(true);
    execFileSync(binary, ["profile-enable"], { cwd: repo, env, stdio: "pipe" });
    const child = bound(spawn(binary, ["profile-sync"], { cwd: repo, env, stdio: "ignore" }));
    await waiting;
    const exit = once(child, "exit");
    child.kill();
    await exit;
    // Because profile.lock was released before HTTP I/O, killing mid-request leaves it clean.
    assert.equal((await c.profileStatus()).decision, "granted");

    // If a crash during a local write does leave profile.lock behind, direct calls
    // still fail closed while delegated telemetry status degrades with a recovery hint.
    const lock = join(
      shared,
      "profiles-v2",
      createHash("sha256").update(s.origin).digest("hex"),
      "profile.lock",
    );
    await fs.mkdir(lock, { mode: 0o700 });
    await assert.rejects(c.profileStatus(), { code: "Busy" });
    const { runTelemetryCommand } = require(installed);
    const status = await runTelemetryCommand(
      {
        tool: "ferriki",
        version: "1.0.0",
        commandName: "ferriki telemetry",
        purpose: "Understand usage.",
        origin: s.origin,
        stateRoot: join(root, "node"),
        sharedProfileRoot: shared,
      },
      ["status"],
    );
    assert.match(status.output, /profile\.lock/);
    const statusJson = await runTelemetryCommand(
      {
        tool: "ferriki",
        version: "1.0.0",
        commandName: "ferriki telemetry",
        purpose: "Understand usage.",
        origin: s.origin,
        stateRoot: join(root, "node"),
        sharedProfileRoot: shared,
      },
      ["status", "--json"],
    );
    assert.equal(statusJson.json.profile.decision, "undecided");
    await fs.rmdir(lock);
    assert.equal((await c.profileStatus()).decision, "granted");
  } finally {
    release();
    await s.close();
  }
});

test("profile refusal persists and ordinary withdrawal queues an unlink", async () => {
  const root = await fs.mkdtemp(join(fixture, "profile-withdrawal-"));
  const shared = join(root, "shared");
  const c = await client({
    stateRoot: join(root, "state"),
    sharedProfileRoot: shared,
    policy: { offline: true },
  });
  await c.setOptIn(true);
  await c.setProfileLinking(false);
  assert.equal(await c.requestProfileLinking("Explain linking"), "declined");
  await assert.rejects(fs.access(shared), { code: "ENOENT" });
  await c.setProfileLinking(true);
  await c.setOptIn(false);
  assert.deepEqual(await c.profileStatus(), {
    decision: "declined",
    pending: true,
    resetPending: false,
  });
  assert.equal(await c.syncProfileLinking(), false);
  assert.equal((await c.status()).optIn, false);
});

test("a stale copied profile cannot claim a reset after another copy links", async () => {
  const s = await server(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const receipt = JSON.parse(body);
    delete receipt.profile_token;
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(receipt));
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "profile-copy-reset-"));
    const originalRoot = join(root, "original"),
      copyRoot = join(root, "copy");
    const original = await client({
      origin: s.origin,
      stateRoot: join(root, "one"),
      sharedProfileRoot: originalRoot,
    });
    const copy = await client({
      origin: s.origin,
      stateRoot: join(root, "two"),
      sharedProfileRoot: copyRoot,
      policy: { offline: true },
    });
    await original.setOptIn(true);
    await original.setProfileLinking(true);
    await fs.cp(originalRoot, copyRoot, { recursive: true });
    const file = join(
      copyRoot,
      "profiles-v2",
      createHash("sha256").update(s.origin).digest("hex"),
      "profile.json",
    );
    const before = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(await original.syncProfileLinking(), true);
    await copy.requestProfileReset();
    assert.equal(await copy.syncProfileReset(), false);
    const after = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(after.profile_id, before.profile_id);
    assert.equal(after.token, before.token);
    assert.equal(after.reset_pending, true);
  } finally {
    await s.close();
  }
});

test("profile missing files, stale choices, CI, and noninteractive modes fail closed", async () => {
  let requests = 0;
  const s = await server(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    requests++;
    const value = JSON.parse(body);
    delete value.profile_token;
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(value));
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "profile-negatives-"));
    const stateRoot = join(root, "state"),
      shared = join(root, "shared");
    const c = await client({ origin: s.origin, stateRoot, sharedProfileRoot: shared });
    await c.setOptIn(true);
    assert.equal(await c.requestProfileLinking("Explain linking"), "unavailable");
    await c.setProfileLinking(true);
    const hash = createHash("sha256").update(s.origin).digest("hex");
    const state = join(stateRoot, hash, "ferriki", "node-events-v1", "state.json");
    const profile = join(shared, "profiles-v2", hash, "profile.json");
    let saved = JSON.parse(await fs.readFile(state, "utf8"));
    saved.profile.revision = "unknown";
    await fs.writeFile(state, JSON.stringify(saved));
    assert.equal(await c.syncProfileLinking(), false);
    assert.equal((await c.profileStatus()).decision, "undecided");
    await c.setProfileLinking(true);
    saved = JSON.parse(await fs.readFile(state, "utf8"));
    saved.profile.changedAt = Date.now() - 91 * 86400000;
    await fs.writeFile(state, JSON.stringify(saved));
    assert.equal(await c.syncProfileLinking(), false);
    await c.setProfileLinking(true);
    await fs.rm(profile);
    assert.equal(await c.syncProfileLinking(), false);
    assert.equal((await c.profileStatus()).decision, "undecided");
    assert.equal(requests, 0);
    const ciRoot = join(root, "ci-shared");
    const ci = await client({
      origin: s.origin,
      stateRoot: join(root, "ci"),
      sharedProfileRoot: ciRoot,
      policy: { ci: true, isolatedCiState: true, ciRevision: "telemetry-v1" },
    });
    assert.equal(await ci.requestProfileLinking("Explain linking"), "unavailable");
    await assert.rejects(ci.setProfileLinking(true), { code: "AdditionalPermission" });
    await assert.rejects(fs.access(ciRoot), { code: "ENOENT" });
  } finally {
    await s.close();
  }
});

test("the shipped Ardo catalog gates and validates the shared invocation scenarios", async () => {
  const scenarios = JSON.parse(
    await fs.readFile(resolve(__dirname, "../../../contracts/ardo-invocations.json"), "utf8"),
  );
  const c = await client({ tool: scenarios.tool, version: scenarios.version });
  assert.equal(
    await c.record(scenarios.metric, () => {
      throw new Error("Must not collect before consent");
    }),
    "suppressed",
  );
  assert.deepEqual(await c.preview(), { open: [], batches: [] });
  await c.setOptIn(true);
  for (const command of scenarios.commands)
    assert.equal(await c.record(scenarios.metric, { command }), "counted");
  for (const command of scenarios.invalid_commands)
    await assert.rejects(c.record(scenarios.metric, { command }), { code: "Configuration" });
  await assert.rejects(c.record(scenarios.metric, { command: "build", site: "private" }), {
    code: "Configuration",
  });
  const preview = await c.preview();
  assert.deepEqual(
    preview.open.map((row) => row.dimensions.command).sort(),
    [...scenarios.commands].sort(),
  );
  assert.ok(preview.open.every((row) => row.count === 1 && row.collection === "opt_in"));
  await c.setOptIn(false);
  assert.equal(await c.record(scenarios.metric, { command: "build" }), "suppressed");
});

test("the shipped Ferrolex catalog gates and validates the shared event scenarios", async () => {
  const scenarios = require("../../../contracts/ferrolex-events.json");
  const c = await client({ tool: scenarios.tool, version: scenarios.version });
  const record = ({ metric, dimensions }) => c.record(metric, dimensions);
  for (const event of scenarios.accepted) assert.equal(await record(event), "suppressed");
  assert.deepEqual(await c.preview(), { open: [], batches: [] });
  await c.setOptIn(true);
  for (const event of scenarios.accepted) assert.equal(await record(event), "counted");
  for (const event of scenarios.rejected)
    await assert.rejects(record(event), { code: "Configuration" }, JSON.stringify(event));
  assert.equal((await c.preview()).open.length, scenarios.accepted.length);
});

const updateContract = require("../../../contracts/update-client.json");
const settingsContract = require("../../../contracts/cli-settings.json");
function updateOptions(origin, cacheRoot, extra = {}) {
  return { origin, cacheRoot, tool: "ardo", version: "1.0.0", distribution: "github", ...extra };
}
function cliOptions(origin, stateRoot, extra = {}) {
  return {
    origin,
    stateRoot,
    tool: "ardo",
    version: "1.0.0",
    interaction: "never",
    invocation: {
      metric: "cli.invocation",
      categories: { build: { command: "build" }, dev: { command: "dev" } },
    },
    ...extra,
  };
}
function updatePath(root) {
  return join(root, "node-updates-v1", "ardo.github.stable.json");
}
async function writeUpdateState(root, origin, extra = {}) {
  await fs.mkdir(join(root, "node-updates-v1"), { recursive: true, mode: 0o700 });
  const state = {
    schema_version: 1,
    resource: `${origin}/v1/versions/ardo/github/stable`,
    next_check: 0,
    failures: 0,
    release: null,
    etag: null,
    noticed_version: null,
    noticed_at: 0,
    ...extra,
  };
  await fs.writeFile(updatePath(root), JSON.stringify(state), { mode: 0o600 });
}
async function updateClock(at, fn) {
  const original = Date.now;
  Date.now = () => at * 1000;
  try {
    return await fn();
  } finally {
    Date.now = original;
  }
}
function freshRelease() {
  return { ...updateContract.release, checked_at: new Date().toISOString() };
}
async function installedProcess(code, args = []) {
  const child = bound(
    spawn(process.execPath, ["-e", code, installed, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (b) => (stdout += b));
  child.stderr.on("data", (b) => (stderr += b));
  const [status, signal] = await once(child, "exit");
  return { status, signal, stdout, stderr };
}

test("update construction is passive in CJS and ESM; disabled/offline never create state", async () => {
  const root = join(fixture, "passive-updates");
  const esm = await import(pathToFileURL(join(installed, "dist/index.mjs")).href);
  assert.equal(typeof esm.UpdateClient, "function");
  assert.equal(typeof esm.CliClient, "function");
  assert.equal(esm.UPDATE_NETWORK_BUDGET_MS, 200);
  for (const c of updateContract.origins) {
    const construct = () => new UpdateClient(updateOptions(c.value, root));
    if (c.valid) construct();
    else assert.throws(construct, { code: "Configuration" }, c.value);
  }
  for (const C of [UpdateClient, esm.UpdateClient]) {
    const updates = new C(updateOptions("http://127.0.0.1:1", root));
    assert.equal(await updates.check("disabled"), undefined);
    assert.equal(await updates.check("offline"), undefined);
  }
  new CliClient(cliOptions("http://127.0.0.1:1", join(root, "reporting")));
  await assert.rejects(fs.stat(root), { code: "ENOENT" });
  for (const version of updateContract.invalid_versions)
    assert.throws(() => new UpdateClient(updateOptions("https://example.com", root, { version })), {
      code: "Configuration",
    });
  for (const origin of [
    "http://example.com",
    "https://a:b@example.com",
    "https://example.com/path",
    "https://example.com?secret=1",
    "https://example.com#x",
  ])
    assert.throws(() => new UpdateClient(updateOptions(origin, root)), { code: "Configuration" });
});

test("shared Rust/Node fixtures cover SemVer, response validation, backoff, and notices", async () => {
  const logic = await import(
    pathToFileURL(resolve(__dirname, "../../../dist/node-client-test/update-contract.mjs")).href
  );
  for (const c of updateContract.precedence)
    assert.equal(
      logic.compare(logic.version(c.latest), logic.version(c.installed)) > 0,
      c.greater,
      JSON.stringify(c),
    );
  for (const v of updateContract.invalid_versions) assert.equal(logic.version(v), undefined, v);
  const options = updateOptions("https://example.com", "/unused");
  for (const c of updateContract.validation) {
    const r = { ...updateContract.release, ...c.patch };
    const now = updateContract.now + c.offset;
    if (!c.valid)
      assert.throws(
        () => logic.release(r, options, now),
        { code: "InvalidResponse" },
        JSON.stringify(c),
      );
    else {
      logic.release(r, options, now);
      if (c.fresh) logic.freshResponse(r, now);
      else assert.throws(() => logic.freshResponse(r, now), { code: "InvalidResponse" });
    }
  }
  const state = logic.empty("https://example.com");
  for (const delay of updateContract.backoff_seconds) {
    logic.defer(state, updateContract.now);
    assert.equal(state.next_check, updateContract.now + delay);
  }
  for (const c of updateContract.notices) {
    Object.assign(state, {
      release: { ...updateContract.release, latest_version: c.latest },
      noticed_version: c.noticed,
      noticed_at: updateContract.now,
    });
    const notice = logic.notice(state, options, updateContract.now + c.offset);
    assert.equal(!!notice, c.offer, JSON.stringify(c));
    if (notice) assert.equal(notice.stale, c.stale);
  }
});

test("the packed CLI example handles help, settings, independent updates, and completion", async () => {
  let calls = 0;
  const s = await server((req, res) => {
    calls++;
    assert.equal(req.headers.dnt, "1");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(freshRelease()));
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "packed-example-"));
    const state = join(root, "reporting"),
      cache = join(root, "updates");
    for (const command of ["help", "status", "preview", "withdraw", "build"]) {
      const child = bound(
        spawn(
          process.execPath,
          [join(installed, "examples/cli.mjs"), s.origin, state, cache, command],
          { stdio: ["ignore", "pipe", "pipe"] },
        ),
      );
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (b) => (stdout += b));
      child.stderr.on("data", (b) => (stderr += b));
      const [code] = await once(child, "exit");
      assert.equal(code, command === "build" ? 7 : 0, stderr);
      if (command === "build") {
        assert.equal(stdout, '{"command":"ok"}\n');
        assert.match(stderr, /^Update 1\.2\.3;/);
      }
      if (["help", "status", "preview"].includes(command))
        await assert.rejects(fs.stat(state), { code: "ENOENT" });
    }
    assert.equal(calls, 1);
    const cli = new CliClient(cliOptions(s.origin, state));
    assert.equal((await cli.status()).reporting.decision, "declined");
    assert.deepEqual(await cli.preview(), { open: [], batches: [] });
  } finally {
    await s.close();
  }
});

test("installed update client applies local precedence and hourly successful-check suppression", async () => {
  for (const c of updateContract.precedence.filter((c) => !c.latest.includes("-"))) {
    let calls = 0;
    const s = await server((req, res) => {
      calls++;
      assert.equal(req.url, "/v1/versions/ardo/github/stable");
      assert.equal(req.headers["user-agent"], "app-tracking-update-client");
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers.cookie, undefined);
      assert.ok(!JSON.stringify(req.headers).includes(c.installed));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ...freshRelease(), latest_version: c.latest }));
    });
    try {
      const root = await fs.mkdtemp(join(fixture, "semver-"));
      const updates = new UpdateClient(
        updateOptions(s.origin, root, { version: c.installed, serviceMetrics: false }),
      );
      assert.equal(!!(await updates.check("enabled")), c.greater);
      assert.equal(await updates.check("enabled"), undefined);
      assert.equal(calls, 1);
      const state = JSON.parse(await fs.readFile(updatePath(root), "utf8"));
      assert.equal(state.failures, 0);
      assert.ok(state.next_check >= Math.floor(Date.now() / 1000) + 3599);
      assert.ok(!/installation|project_id|consent|token|batches|usage/.test(JSON.stringify(state)));
      if (process.platform !== "win32")
        assert.equal((await fs.stat(updatePath(root))).mode & 0o777, 0o600);
    } finally {
      await s.close();
    }
  }
});

test("installed catalog clients send their version only for eligible service statistics", async () => {
  const { detectUpdateCI } = await import(
    pathToFileURL(resolve(__dirname, "../../../dist/node-client-test/update-contract.mjs")).href
  );
  for (const c of updateContract.update_ci) assert.equal(detectUpdateCI(c.env), c.expected);
  for (const {
    tool,
    installed: version,
    service_metrics: serviceMetrics,
    user_agent: expected,
  } of updateContract.tool_user_agents) {
    const s = await server((req, res) => {
      assert.equal(req.url, `/v1/versions/${tool}/github/stable`);
      const agent = req.headers["user-agent"];
      if (expected !== "app-tracking-update-client") {
        assert.equal(agent.slice(0, agent.indexOf(" (")), expected);
        const platform =
          { darwin: "macos", win32: "windows", linux: "linux" }[process.platform] ?? "other";
        assert.ok(agent.slice(expected.length + 2).startsWith(platform));
        assert.match(agent, /\/(?:[\d.]+|unknown); ci=[01]; nodejs\/[1-9]\d{0,2}\)$/);
        if (process.platform === "darwin") assert.match(agent, /\(macos\/\d+\.\d+(?:\.\d+)?; ci=/);
        const ci = Number(detectUpdateCI(process.env));
        assert.ok(
          agent.endsWith("; ci=" + ci + "; nodejs/" + process.versions.node.split(".")[0] + ")"),
        );
      } else {
        assert.equal(agent, expected);
      }
      assert.equal(req.headers.dnt, serviceMetrics ? undefined : "1");
      assert.equal(req.headers["app-tracking-repository-device"], undefined);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          ...freshRelease(),
          tool_id: tool,
          latest_version: "3.0.0",
          release_url: `https://github.com/sebastian-software/${tool}/releases/tag/${tool}-v3.0.0`,
        }),
      );
    });
    try {
      const root = await fs.mkdtemp(join(fixture, `${tool}-version-`));
      const updates = new UpdateClient(
        updateOptions(s.origin, root, { tool, version, serviceMetrics }),
      );
      let reads = 0;
      const options = {
        repositoryOrigin: () => {
          reads++;
          return undefined;
        },
      };
      await updates.check("disabled", options);
      await updates.check("offline", options);
      assert.equal(reads, 0);
      await updates.check("enabled", options);
      const expectedReads = Number(expected !== "app-tracking-update-client");
      assert.equal(reads, expectedReads);
      await updates.check("enabled", options);
      assert.equal(reads, expectedReads);
    } finally {
      await s.close();
    }
  }
});

test("shared conditional-response cases preserve opaque ETags and original checked_at", async () => {
  for (const c of updateContract.conditional) {
    let headers;
    const s = await server((req, res) => {
      headers = req.headers;
      if (c.response_etag) res.setHeader("ETag", c.response_etag);
      res.writeHead(304).end();
    });
    try {
      const root = await fs.mkdtemp(join(fixture, "conditional-"));
      await writeUpdateState(root, s.origin, {
        release: c.cached ? updateContract.release : null,
        etag: c.etag,
      });
      const updates = new UpdateClient(updateOptions(s.origin, root, { version: "1.2.3" }));
      await updateClock(updateContract.now + c.offset, async () => {
        if (c.accepted) assert.equal(await updates.check("enabled"), undefined);
        else await assert.rejects(updates.check("enabled"), { code: "InvalidResponse" });
      });
      assert.equal(headers["if-none-match"] ?? null, c.sent);
      if (c.accepted) {
        const state = JSON.parse(await fs.readFile(updatePath(root), "utf8"));
        assert.equal(state.etag, c.response_etag ?? c.etag);
        assert.equal(state.release.checked_at, updateContract.release.checked_at);
      }
    } finally {
      await s.close();
    }
  }
});

test("stale responses and failed attempts persist the shared backoff without retries", async () => {
  let calls = 0,
    stale = false;
  const s = await server((req, res) => {
    calls++;
    if (!stale) res.writeHead(503).end("not JSON");
    else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ...updateContract.release, stale: true }));
    }
  });
  const root = await fs.mkdtemp(join(fixture, "backoff-"));
  const updates = new UpdateClient(updateOptions(s.origin, root));
  try {
    let at = updateContract.now;
    for (const [i, delay] of updateContract.backoff_seconds.entries()) {
      await updateClock(at, async () => {
        if (stale) await updates.check("enabled");
        else await assert.rejects(updates.check("enabled"), { code: "HttpStatus", status: 503 });
        assert.equal(await updates.check("enabled"), undefined);
      });
      const state = JSON.parse(await fs.readFile(updatePath(root), "utf8"));
      assert.equal(state.next_check, at + delay);
      assert.equal(calls, i + 1);
      at += delay;
      stale = true;
    }
  } finally {
    await s.close();
  }
});

test("redirects, oversized headers/bodies, non-JSON, invalid timestamps, and bare 304 fail closed", async () => {
  for (const kind of ["redirect", "headers", "body", "html", "timestamp", "304"]) {
    let calls = 0;
    const s = await server((req, res) => {
      calls++;
      if (kind === "redirect") return res.writeHead(302, { Location: "/followed" }).end();
      if (kind === "headers") res.setHeader("x-oversized", "x".repeat(16_385));
      if (kind === "304") return res.writeHead(304).end();
      res.setHeader("content-type", kind === "html" ? "text/html" : "application/json");
      res.end(
        kind === "body"
          ? "x".repeat(16_385)
          : JSON.stringify({
              ...freshRelease(),
              ...(kind === "timestamp" ? { checked_at: "invalid" } : {}),
            }),
      );
    });
    try {
      const root = await fs.mkdtemp(join(fixture, "invalid-"));
      const updates = new UpdateClient(updateOptions(s.origin, root));
      await assert.rejects(
        updates.check("enabled"),
        (e) => e instanceof UpdateError && !e.message.includes(s.origin),
      );
      assert.equal(await updates.check("enabled"), undefined);
      assert.equal(calls, 1, kind);
    } finally {
      await s.close();
    }
  }
});

test("corrupt, unknown-schema, oversized caches and incomplete temporary files recover", async () => {
  const s = await server((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(freshRelease()));
  });
  try {
    for (const bytes of ["{", "null", '{"schema_version":999}', "x".repeat(65_537)]) {
      const root = await fs.mkdtemp(join(fixture, "corrupt-update-"));
      await writeUpdateState(root, s.origin);
      await fs.writeFile(updatePath(root), bytes, { mode: 0o600 });
      await fs.writeFile(`${updatePath(root)}.interrupted.tmp`, "{private partial", {
        mode: 0o600,
      });
      assert.ok(await new UpdateClient(updateOptions(s.origin, root)).check("enabled"));
      assert.equal(JSON.parse(await fs.readFile(updatePath(root), "utf8")).schema_version, 1);
    }
  } finally {
    await s.close();
  }
});

test(
  "unsafe update cache entries fail the check without blocking or following links",
  { skip: process.platform === "win32" },
  async () => {
    const origin = "http://127.0.0.1:1";
    const unsafe = {
      fifo: (path) => execFileSync("mkfifo", [path]),
      symlink: async (path, root) => {
        await fs.writeFile(join(root, "target"), "unchanged", { mode: 0o600 });
        await fs.symlink(join(root, "target"), path);
      },
      permissive: async (path) => {
        await fs.writeFile(path, "{}", { mode: 0o600 });
        await fs.chmod(path, 0o644);
      },
    };
    for (const [name, plant] of Object.entries(unsafe)) {
      const root = await fs.mkdtemp(join(fixture, `unsafe-update-${name}-`));
      await fs.mkdir(join(root, "node-updates-v1"), { mode: 0o700 });
      await plant(updatePath(root), root);
      const check = new UpdateClient(updateOptions(origin, root)).check("enabled");
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${name} blocked`)), 5_000).unref(),
      );
      await assert.rejects(Promise.race([check, timeout]), { code: "Cache" }, name);
      if (name === "symlink")
        assert.equal(await fs.readFile(join(root, "target"), "utf8"), "unchanged");
    }
  },
);

test(
  "update cache entries owned by another user are not trusted",
  { skip: process.platform === "win32" || !process.geteuid },
  async () => {
    const origin = "http://127.0.0.1:1";
    const root = await fs.mkdtemp(join(fixture, "foreign-update-"));
    await writeUpdateState(root, origin, { next_check: Math.floor(Date.now() / 1000) + 600 });
    const geteuid = process.geteuid;
    const owner = geteuid();
    // The entry is private but belongs to a different user from the client's view.
    process.geteuid = () => owner + 1;
    try {
      await assert.rejects(new UpdateClient(updateOptions(origin, root)).check("enabled"), {
        code: "Cache",
      });
    } finally {
      process.geteuid = geteuid;
    }
    assert.equal(await new UpdateClient(updateOptions(origin, root)).check("enabled"), undefined);
  },
);

test("stalled headers/body use the 200 ms total network budget and retain only the claim", async () => {
  for (const body of [false, true]) {
    let calls = 0;
    const s = await server((req, res) => {
      calls++;
      if (body) {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "999" });
        res.write("{");
      }
    });
    try {
      const root = await fs.mkdtemp(join(fixture, "deadline-"));
      const updates = new UpdateClient(updateOptions(s.origin, root));
      const start = performance.now();
      await assert.rejects(updates.check("enabled"), { code: "Network" });
      const elapsed = performance.now() - start;
      assert.ok(elapsed >= 150 && elapsed < 1500, `${elapsed}ms`);
      const state = JSON.parse(await fs.readFile(updatePath(root), "utf8"));
      assert.equal(state.failures, 1);
      assert.equal(state.release, null);
      assert.equal(await updates.check("enabled"), undefined);
      assert.equal(calls, 1);
    } finally {
      await s.close();
    }
  }
});

test("cancellation settles sockets and leaves no later requests or cache writes", async () => {
  for (const body of [false, true]) {
    const cancellation = new AbortController();
    let calls = 0,
      closed = false;
    const s = await server((req, res) => {
      calls++;
      res.once("close", () => {
        closed = true;
      });
      if (body) {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "999" });
        res.write("{");
      }
      cancellation.abort();
    });
    try {
      const root = await fs.mkdtemp(join(fixture, "cancel-update-"));
      const updates = new UpdateClient(updateOptions(s.origin, root));
      await assert.rejects(updates.check("enabled", { signal: cancellation.signal }), {
        code: "Cancelled",
      });
      const bytes = await fs.readFile(updatePath(root), "utf8");
      const stamp = (await fs.stat(updatePath(root))).mtimeMs;
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(calls, 1);
      assert.equal(closed, true);
      assert.equal(await fs.readFile(updatePath(root), "utf8"), bytes);
      assert.equal((await fs.stat(updatePath(root))).mtimeMs, stamp);
      assert.deepEqual(
        (await fs.readdir(join(root, "node-updates-v1"))).filter(
          (p) => p.endsWith(".tmp") || p.endsWith(".lock"),
        ),
        [],
      );
      const absent = join(root, "already-cancelled");
      await assert.rejects(
        new UpdateClient(updateOptions(s.origin, absent)).check("enabled", {
          signal: cancellation.signal,
        }),
        { code: "Cancelled" },
      );
      await assert.rejects(fs.stat(absent), { code: "ENOENT" });
    } finally {
      await s.close();
    }
  }
});

test("concurrent installed processes share one update request and one offered notice", async () => {
  let calls = 0;
  const s = await server((req, res) => {
    calls++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(freshRelease()));
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "update-race-"));
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        installedProcess(
          `const {UpdateClient}=require(process.argv[1]); new UpdateClient(${JSON.stringify(updateOptions(s.origin, root))}).check('enabled').then(u=>{if(u)process.stdout.write('notice')}).catch(e=>{process.stderr.write(e.code);process.exitCode=1});`,
        ),
      ),
    );
    assert.ok(
      results.every((r) => r.status === 0),
      JSON.stringify(results),
    );
    assert.equal(calls, 1);
    assert.equal(results.filter((r) => r.stdout === "notice").length, 1);
  } finally {
    await s.close();
  }
});

test("killing an installed writer leaves an uncommitted file that is never read", async () => {
  let calls = 0;
  const s = await server((req, res) => {
    calls++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(freshRelease()));
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "interrupted-update-"));
    const code = `const fs=require('node:fs/promises'); fs.rename=async()=>{process.send('before-commit');await new Promise(()=>{});}; setInterval(()=>{},1000); const {UpdateClient}=require(process.argv[1]); new UpdateClient(${JSON.stringify(updateOptions(s.origin, root))}).check('enabled').catch(e=>{process.send(e.code)});`;
    const child = bound(
      spawn(process.execPath, ["-e", code, installed], {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      }),
    );
    const [message] = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(() => {
        throw new Error("writer exited before reaching the commit boundary");
      }),
    ]);
    assert.equal(message, "before-commit");
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    assert.equal(calls, 0);
    await assert.rejects(fs.stat(updatePath(root)), { code: "ENOENT" });
    assert.ok((await fs.readdir(join(root, "node-updates-v1"))).some((p) => p.endsWith(".tmp")));
    // Simulate lease expiry without making this suite wait 30 seconds.
    const expired = new Date(Date.now() - 60_000);
    await fs.utimes(`${updatePath(root)}.lock`, expired, expired);
    assert.ok(await new UpdateClient(updateOptions(s.origin, root)).check("enabled"));
    assert.equal(calls, 1);
  } finally {
    await s.close();
  }
});

test("shared CLI settings scenarios preserve Rust decisions and privacy boundaries", async () => {
  for (const c of settingsContract.scenarios) {
    const root = join(await fs.mkdtemp(join(fixture, "cli-settings-")), "private");
    const cli = new CliClient(cliOptions("http://127.0.0.1:1", root, { policy: c.policy }));
    for (const action of c.actions) {
      if (action === "enable") await cli.enableReporting({ consent: "informed" });
      else if (action === "record") await cli.recordInvocation("build");
      else if (action === "withdraw") await cli.withdrawReporting();
      else if (action === "disable") await cli.disableReporting();
      else if (action === "delete") {
        const deletion = await cli.deleteReporting();
        assert.equal(deletion.deletion, c.pending ? "pending" : "noIdentity");
        assert.equal(deletion.handedOff, false);
      }
    }
    const status = await cli.status();
    assert.equal(status.reporting.decision, c.decision, c.name);
    assert.equal(status.reporting.collectOptIn, c.collect, c.name);
    assert.equal(status.reporting.disabled, c.disabled, c.name);
    assert.equal(status.reporting.deletionPending, c.pending, c.name);
    assert.equal((await cli.preview()).open.length, c.rows, c.name);
    assert.ok(!JSON.stringify(await cli.preview()).includes("token"));
    assert.equal(status.history.decision, "undecided");
    assert.equal(status.publicUsage.decision, "undecided");
    assert.equal(status.profile.decision, "undecided");
  }
});

test("shared CLI settings scenarios match low-level Client behavior", async () => {
  for (const c of settingsContract.scenarios) {
    const root = join(await fs.mkdtemp(join(fixture, "client-settings-")), "private");
    const client = new Client({
      origin: "http://127.0.0.1:1",
      stateRoot: root,
      tool: "ardo",
      version: "1.0.0",
      interaction: "never",
      policy: c.policy,
    });
    for (const action of c.actions) {
      if (action === "enable") {
        await client.setOptIn(true);
        await client.setDisabled(false);
      } else if (action === "record") {
        await client.record("cli.invocation", { command: "build" });
      } else if (action === "withdraw") {
        await client.setOptIn(false);
      } else if (action === "disable") {
        await client.setDisabled(true);
      } else if (action === "delete") {
        await client.delete();
      }
    }
    const status = await client.status();
    assert.equal(status.decision, c.decision, c.name);
    assert.equal(status.collectOptIn, c.collect, c.name);
    assert.equal(status.disabled, c.disabled, c.name);
    assert.equal(status.deletionPending, c.pending, c.name);
    assert.equal((await client.preview()).open.length, c.rows, c.name);
    assert.ok(!JSON.stringify(await client.preview()).includes("token"));
  }
});

test("explicit settings can reconsider a refusal and reject a stale or unsubmitted answer", async () => {
  const stateRoot = join(fixture, "reporting-settings-prompt");
  const options = cliOptions("http://127.0.0.1:1", stateRoot, { interaction: "terminal" });
  const cli = new CliClient(options);
  await cli.withdrawReporting();
  assert.equal(await cli.requestReportingOptIn("Purpose"), "declined");

  async function answer(input, beforeAnswer = async () => {}) {
    const script = `Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true});const {CliClient}=require(${JSON.stringify(installed)});new CliClient(${JSON.stringify(options)}).requestReportingOptInInSettings('Purpose').then(v=>console.log(v)).catch(e=>{console.error(e);process.exitCode=1});`;
    const child = bound(
      spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] }),
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const exited = once(child, "exit");
    try {
      await new Promise((resolve, reject) => {
        let prompt = "";
        child.stderr.on("data", (chunk) => {
          prompt += chunk;
          if (prompt.includes("Allow optional usage reporting?")) resolve();
        });
        child.once("error", reject);
        child.once("exit", () => reject(new Error(`Prompt exited early: ${prompt}`)));
      });
      await beforeAnswer();
      child.stdin.end(input);
      const [code] = await exited;
      assert.equal(code, 0);
      return output.trim();
    } finally {
      child.kill();
    }
  }

  assert.equal(await answer("yes"), "unavailable"); // EOF with no submitted line.
  assert.equal(
    await answer("yes\n", async () => assert.equal(await answer("no\n"), "declined")),
    "unavailable",
  );
  assert.equal(await answer("yes\n", () => cli.withdrawReporting()), "unavailable");
  assert.equal((await cli.status()).reporting.decision, "declined");
  await cli.disableReporting();
  assert.equal(await answer("yes\n"), "granted");
  const { reporting } = await cli.status();
  assert.equal(reporting.collectOptIn, true);
  assert.equal(reporting.disabled, false);
  await cli.deleteReporting();
  assert.equal(await cli.requestReportingOptInInSettings("Purpose"), "unavailable");
});

test("CI root validation and explicit authorization are independent of local reporting", async () => {
  const { validateCiStateRoot, policyFromEnvironment, defaultReportingStateRoot } = require(
    installed,
  );
  const privateJob = await fs.mkdtemp(join(fixture, "cli-private-job-"));
  const personal = join(privateJob, "personal");
  assert.equal(defaultReportingStateRoot("../other"), undefined);
  await assert.rejects(validateCiStateRoot(privateJob, personal), { code: "Configuration" });
  await assert.rejects(validateCiStateRoot("relative"), { code: "Configuration" });
  if (process.platform !== "win32") {
    const alias = join(fixture, "ci-root-symlink");
    await fs.symlink(privateJob, alias);
    await assert.rejects(validateCiStateRoot(alias + "/"), { code: "State" });
  }
  const root = await validateCiStateRoot(privateJob, join(fixture, "personal"));
  const options = cliOptions("http://127.0.0.1:1", root, {
    policy: policyFromEnvironment({
      ci: true,
      offline: true,
      isolatedCiState: true,
      ciRevision: "telemetry-v1",
    }),
  });
  const cli = new CliClient(options);
  assert.deepEqual(await cli.recordInvocation("build"), { ok: true, value: "suppressed" });
  await assert.rejects(cli.enableCiReporting(), { code: "Configuration" });
  assert.equal(
    (await cli.enableCiReporting({ consent: "informed" })).reporting.decision,
    "granted",
  );
  const local = new CliClient(cliOptions("http://127.0.0.1:1", join(fixture, "personal")));
  await assert.rejects(local.enableCiReporting({ consent: "informed" }), { code: "Configuration" });
  assert.equal((await local.status()).reporting.decision, "undecided");
});

test("Git origin lookup returns a single raw local origin or distinguishes absence and uncertainty", async () => {
  const { gitOrigin } = require(installed);
  const root = await fs.mkdtemp(join(fixture, "git-origin-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  assert.equal(await gitOrigin(root), undefined);
  git("init", "--quiet");
  assert.equal(await gitOrigin(root), null);
  const raw = "alias:example/project.git";
  git("config", "--local", "remote.origin.url", raw);
  git("config", "--local", "url.https://example.com/.insteadOf", "alias:");
  assert.equal(await gitOrigin(root), raw);
  git("config", "--local", "--add", "remote.origin.url", "alias:example/other.git");
  assert.equal(await gitOrigin(root), undefined);
});

test("CLI counts only the explicit invocation boundary, once across wrappers/watch calls", async () => {
  let projectCalls = 0;
  const root = join(fixture, "cli-dedup-private");
  const cli = new CliClient(
    cliOptions("http://127.0.0.1:1", root, {
      policy: { offline: true },
      projectContext: () => {
        projectCalls++;
        return { origin: null };
      },
    }),
  );
  assert.equal((await cli.status()).reporting.decision, "undecided");
  assert.equal(projectCalls, 0);
  await assert.rejects(fs.stat(root), { code: "ENOENT" });
  await assert.rejects(cli.enableReporting(), { code: "Configuration" });
  await cli.enableReporting({ consent: "informed" });
  assert.deepEqual(await cli.preview(), { open: [], batches: [] }); // settings/help/version count nothing
  const first = cli.recordInvocation("build"),
    duplicate = cli.recordInvocation("dev");
  assert.deepEqual(await first, { ok: true, value: "counted" });
  assert.deepEqual(await duplicate, { ok: true, value: "alreadyRecorded" });
  assert.equal((await cli.preview()).open[0].count, 1);
  assert.equal(projectCalls, 1);
  const completion = cli.complete();
  assert.equal(cli.complete(), completion);
  assert.deepEqual(await completion, { reporting: { ok: true, value: false } });
  assert.deepEqual(await cli.recordInvocation("build"), { ok: true, value: "completed" });
});

test("CLI deletion reports pending until an authenticated worker acknowledgement", async () => {
  let deleted = false;
  const s = await server((req, res) => {
    assert.equal(req.method, "DELETE");
    assert.match(req.headers.authorization, /^Bearer [a-f0-9]{64}$/);
    assert.equal(req.headers["app-tracking-tool"], "ardo");
    deleted = true;
    res.setHeader("cache-control", "no-store");
    res.writeHead(204).end();
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "cli-deletion-"));
    const cli = new CliClient(cliOptions(s.origin, root));
    await cli.enableReporting({ consent: "informed" });
    const deletion = await cli.deleteReporting();
    assert.equal(deletion.deletion, "pending");
    assert.equal(deletion.handedOff, true);
    await eventually(async () => deleted && !(await cli.status()).reporting.deletionPending);
    const status = await cli.status();
    assert.equal(status.reporting.disabled, true);
    assert.equal(status.reporting.collectOptIn, false);
  } finally {
    await s.close();
  }
});

test("CLI deletion returns its pending snapshot when the launched worker already owns state", async () => {
  const root = await fs.mkdtemp(join(fixture, "cli-deletion-handoff-"));
  const origin = "http://127.0.0.1:1";
  const cli = new CliClient(cliOptions(origin, root));
  await cli.enableReporting({ consent: "informed" });
  const state = join(
    root,
    createHash("sha256").update(origin).digest("hex"),
    "ardo",
    "node-events-v1",
    "state.json",
  );
  const held = `${state}.lock`;
  // Deterministically model the worker acquiring its real state lock at handoff.
  cli.reporting.flushInBackground = async () => {
    await fs.mkdir(held);
    return true;
  };
  try {
    const result = await cli.deleteReporting();
    assert.equal(result.deletion, "pending");
    assert.equal(result.handedOff, true);
    assert.equal(result.status.reporting.deletionPending, true);
    await assert.rejects(cli.reporting.status(), { code: "Busy" });
  } finally {
    await fs.rm(held, { recursive: true, force: true });
  }
  assert.equal((await cli.status()).reporting.deletionPending, true);
});

test("CLI completion cancels and joins updates on successful, failed, and interrupted commands", async () => {
  for (const outcome of ["success", "failure", "interrupted"]) {
    let entered;
    const arrived = new Promise((r) => {
      entered = r;
    });
    const s = await server((req, res) => {
      entered();
    });
    try {
      const root = await fs.mkdtemp(join(fixture, "cli-completion-"));
      const cli = new CliClient(
        cliOptions(s.origin, join(root, "reporting"), {
          updates: { cacheRoot: join(root, "updates"), distribution: "github", mode: "enabled" },
        }),
      );
      const update = cli.checkForUpdates();
      try {
        await Promise.race([
          arrived,
          update.then(() => {
            throw new Error("update settled before reaching the server");
          }),
        ]);
        if (outcome !== "success") throw new Error(outcome);
      } catch (e) {
        assert.equal(e.message, outcome);
      } finally {
        assert.deepEqual(await cli.complete(), { reporting: { ok: true, value: false } });
      }
      const result = await update;
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "Cancelled");
      assert.equal((await cli.checkForUpdates()).error.code, "Cancelled");
      await assert.rejects(fs.stat(join(root, "reporting")), { code: "ENOENT" });
    } finally {
      await s.close();
    }
  }
});

test("synthetic CLI preserves stdout and exit status while updates work without reporting", async () => {
  let updateCalls = 0,
    reportingCalls = 0;
  const s = await server((req, res) => {
    if (!req.url.startsWith("/v1/versions/")) {
      reportingCalls++;
      return res.writeHead(503).end();
    }
    updateCalls++;
    assert.equal(req.headers.dnt, "1");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(freshRelease()));
  });
  try {
    for (const declined of [false, true]) {
      const root = await fs.mkdtemp(join(fixture, "synthetic-cli-"));
      const options = cliOptions(s.origin, join(root, "reporting"), {
        policy: { doNotTrack: true },
        updates: { cacheRoot: join(root, "updates"), distribution: "github", mode: "enabled" },
      });
      const code = `const {CliClient}=require(process.argv[1]); (async()=>{const c=new CliClient(${JSON.stringify(options)}); try {${declined ? "await c.withdrawReporting();" : ""} await c.recordInvocation('build'); process.stdout.write('{"command":"ok"}\\n'); const u=await c.checkForUpdates(); if(u.ok&&u.value)process.stderr.write('Update '+u.value.latestVersion+'; run host guidance\\n'); process.exitCode=7;}finally{await c.complete();}})().catch(()=>{process.exitCode=99;});`;
      const result = await installedProcess(code);
      assert.equal(result.status, 7, result.stderr);
      assert.equal(result.stdout, '{"command":"ok"}\n');
      assert.match(result.stderr, /^Update 1\.2\.3; run host guidance\n$/);
      if (!declined) await assert.rejects(fs.stat(join(root, "reporting")), { code: "ENOENT" });
    }
    assert.equal(updateCalls, 2);
    assert.equal(reportingCalls, 0);
    // Broken reporting storage is advisory in ordinary execution, observable in settings.
    const root = await fs.mkdtemp(join(fixture, "broken-cli-"));
    const cli = new CliClient(cliOptions(s.origin, root));
    await cli.enableReporting({ consent: "informed" });
    const corrupt = join(
      root,
      createHash("sha256").update(s.origin).digest("hex"),
      "ardo",
      "node-events-v1",
      "state.json",
    );
    await fs.writeFile(corrupt, "{synthetic interrupted state", { mode: 0o600 });
    await assert.rejects(cli.enableReporting({ consent: "informed" }), { code: "State" });
    assert.equal((await cli.recordInvocation("build")).ok, false);
    assert.equal((await cli.complete()).reporting.ok, false);
  } finally {
    await s.close();
  }
});

test("CLI offline mode vetoes update traffic; policy opt-outs send DNT without disabling updates", async () => {
  const s = await server((req, res) => {
    assert.equal(req.headers.dnt, "1");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(freshRelease()));
  });
  const previous = process.env.DO_NOT_TRACK;
  try {
    for (const offline of [true, false]) {
      const root = await fs.mkdtemp(join(fixture, "cli-policy-"));
      process.env.DO_NOT_TRACK = "1";
      const cli = new CliClient(
        cliOptions(s.origin, join(root, "reporting"), {
          policy: { offline, doNotTrack: false },
          updates: {
            cacheRoot: join(root, "cache"),
            distribution: "github",
            mode: "enabled",
            serviceMetrics: true,
          },
        }),
      );
      const result = await cli.checkForUpdates();
      assert.equal(result.ok, true);
      assert.equal(!!result.value, !offline);
      await cli.complete();
      await assert.rejects(fs.stat(join(root, "reporting")), { code: "ENOENT" });
      if (offline) await assert.rejects(fs.stat(join(root, "cache")), { code: "ENOENT" });
    }
    const root = join(fixture, "invalid-cli-mapping");
    for (const metric of ["__proto__", "constructor", "unregistered"])
      assert.throws(
        () =>
          new CliClient(
            cliOptions(s.origin, root, {
              invocation: { metric, categories: { build: { command: "build" } } },
            }),
          ),
        { code: "Configuration" },
      );
    assert.throws(
      () =>
        new CliClient(
          cliOptions(s.origin, root, {
            updates: {
              cacheRoot: root,
              distribution: "github",
              mode: "enabled",
              serviceMetrics: "yes",
            },
          }),
        ),
      { code: "Configuration" },
    );
  } finally {
    if (previous === undefined) delete process.env.DO_NOT_TRACK;
    else process.env.DO_NOT_TRACK = previous;
    await s.close();
  }
});

test("hosted client is passive and a separate CI grant is explicit", async () => {
  const stateRoot = join(fixture, "hosted-session");
  const tool = { tool: "ferriki", version: "1.0.0", stateRoot, offline: true };
  const hosted = hostedReportingClient(tool);
  assert.match(HOSTED_REPORTING_ORIGIN, /^https:\/\//);
  assert.equal(await hosted.requestHostedOptInInSettings("fixture"), "unavailable");
  assert.equal((await hosted.status()).decision, "undecided");
  assert.equal(await hosted.flushInBackground(), false);
  await assert.rejects(fs.stat(stateRoot), { code: "ENOENT" });

  const previous = { ci: process.env.CI, revision: process.env.APP_TRACKING_CI };
  process.env.CI = "1";
  process.env.APP_TRACKING_CI = "telemetry-v1";
  try {
    await fs.mkdir(stateRoot, { mode: 0o700 });
    const options = { ...tool, origin: "http://127.0.0.1:1" };
    await assert.rejects(hostedCiReportingClient(options, stateRoot), { code: "Configuration" });
    const ordinary = hostedReportingClient(options);
    await assert.rejects(ordinary.enableCiReporting({ consent: "informed" }), {
      code: "Configuration",
    });
    const session = await hostedCiReportingClient(options);
    assert.equal(await session.recordOnce("resource.download", { kind: "grammar" }), "suppressed");
    assert.deepEqual(await fs.readdir(stateRoot), []);
    await session.enableCiReporting({ consent: "informed" });
    assert.equal(await session.recordOnce("resource.download", { kind: "grammar" }), "counted");
    assert.equal((await ordinary.status()).collectOptIn, false);
    assert.equal(await session.flushInBackground(), false);
  } finally {
    if (previous.ci === undefined) delete process.env.CI;
    else process.env.CI = previous.ci;
    if (previous.revision === undefined) delete process.env.APP_TRACKING_CI;
    else process.env.APP_TRACKING_CI = previous.revision;
  }
});

test("session counts stay eligible after suppression and only consume one successful write", async () => {
  const options = {
    tool: "ferriki",
    version: "1.0.0",
    origin: "http://127.0.0.1:1",
    stateRoot: join(fixture, "observation-session"),
    offline: true,
  };
  const session = hostedReportingClient(options);
  const settings = hostedReportingClient(options);
  const explicit = { language: "rust", source: "explicit" };
  assert.equal(await session.recordOnce("language.use", explicit), "suppressed");
  await assert.rejects(fs.stat(options.stateRoot), { code: "ENOENT" });
  await settings.setOptIn(true);
  assert.deepEqual(
    await Promise.all([
      session.recordOnce("language.use", explicit),
      session.recordOnce("language.use", { source: "explicit", language: "rust" }),
    ]),
    ["counted", "alreadyCounted"],
  );
  assert.equal(await session.requestOptInInSettings("fixture"), "granted");
  assert.equal(await session.recordOnce("language.use", explicit), "alreadyCounted");
  assert.equal(
    await session.recordOnce("language.use", { language: "rust", source: "dependency" }),
    "counted",
  );
  await assert.rejects(session.recordOnce("language.use", { source: "invalid" }), {
    code: "Configuration",
  });
  assert.equal(session.categoryOrOther("language.use", "language", "rust"), "rust");
  assert.equal(session.categoryOrOther("language.use", "language", "fixture"), "other");
  assert.equal(session.categoryOrOther("language.use", "source", "fixture"), undefined);
  assert.equal(session.categoryOrOther("invalid", "language", "rust"), undefined);
  assert.equal(
    await hostedReportingClient(options).recordOnce("language.use", explicit),
    "counted",
  );
  const { open } = await session.preview();
  assert.equal(open.length, 2);
  assert.equal(open.find(({ dimensions }) => dimensions.source === "explicit").count, 2);
});

test(
  "Node git origin discovery never runs a git program planted in the inspected repository",
  { skip: process.platform === "win32" },
  async () => {
    const { discoverGitOrigin } = require(installed);
    const repo = await fs.mkdtemp(join(fixture, "planted-git-"));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
    execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "pipe", env });
    execFileSync(
      "git",
      ["config", "--local", "remote.origin.url", "https://github.com/example-org/real.git"],
      { cwd: repo, stdio: "pipe", env },
    );
    const marker = join(repo, "planted-ran");
    await fs.writeFile(
      join(repo, "git"),
      `#!/bin/sh\ntouch '${marker}'\nprintf 'https://github.com/example-org/planted.git\\0'\n`,
      { mode: 0o755 },
    );
    // A relative PATH entry would resolve against the child's working directory.
    const previous = process.env.PATH;
    process.env.PATH = `.:${previous}`;
    try {
      assert.equal(await discoverGitOrigin(repo), "https://github.com/example-org/real.git");
    } finally {
      process.env.PATH = previous;
    }
    await assert.rejects(fs.access(marker));
  },
);

test("Node git origin discovery isolates git from ambient HOME and global config", async () => {
  const { discoverGitOrigin } = require(installed);
  const repo = await fs.mkdtemp(join(fixture, "isolated-home-repo-"));
  const freshHome = await fs.mkdtemp(join(fixture, "isolated-home-"));
  await fs.writeFile(
    join(freshHome, ".gitconfig"),
    '[remote "origin"]\n\turl = https://github.com/example-org/global-override.git\n',
  );
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "pipe", env });
  execFileSync(
    "git",
    ["config", "--local", "remote.origin.url", "https://github.com/example-org/local-only.git"],
    { cwd: repo, stdio: "pipe", env },
  );
  const previousHome = process.env.HOME;
  const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.HOME = freshHome;
  process.env.GIT_CONFIG_GLOBAL = join(freshHome, ".gitconfig");
  try {
    assert.equal(await discoverGitOrigin(repo), "https://github.com/example-org/local-only.git");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
  }
});

test("Node discoverGitOrigin and discoverRepositoryContext handle worktreeConfig and safe package.json fallback", async () => {
  const { discoverGitOrigin, discoverRepositoryContext } = require(installed);
  const base = await fs.mkdtemp(join(fixture, "discover-repo-"));
  const plain = join(base, "plain");
  const plainNested = join(plain, "nested");
  await fs.mkdir(plainNested, { recursive: true });
  assert.equal(await discoverGitOrigin(plainNested), null);
  await fs.writeFile(
    join(plain, "package.json"),
    JSON.stringify({ name: "example", repository: "github:example-org/fallback-repo" }),
  );
  const fallback = await discoverRepositoryContext(plainNested);
  assert.equal(fallback.origin, null);
  assert.ok(fallback.packageJson && fallback.packageJson.includes("fallback-repo"));

  if (process.platform !== "win32") {
    const symDir = join(base, "sym-pkg");
    await fs.mkdir(symDir);
    await fs.symlink(join(plain, "package.json"), join(symDir, "package.json"));
    const symCtx = await discoverRepositoryContext(symDir);
    assert.equal(symCtx.origin, null);
    assert.equal(symCtx.packageJson, undefined);
  }

  const repo = join(base, "primary");
  await fs.mkdir(repo);
  const git = (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      stdio: "pipe",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
    });
  git(repo, "init", "-b", "main");
  git(
    repo,
    "-c",
    "user.name=Synthetic",
    "-c",
    "user.email=synthetic@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  );
  git(repo, "config", "--local", "extensions.worktreeConfig", "true");
  const wt = join(base, "linked");
  git(repo, "worktree", "add", "-b", "feat", wt);
  const wtNested = join(wt, "sub");
  await fs.mkdir(wtNested);
  assert.equal(await discoverGitOrigin(wtNested), null);
  git(
    wt,
    "config",
    "--worktree",
    "remote.origin.url",
    "https://github.com/example-org/wt-only.git",
  );
  assert.equal(await discoverGitOrigin(wtNested), "https://github.com/example-org/wt-only.git");
  git(repo, "config", "--local", "remote.origin.url", "https://github.com/example-org/wt-only.git");
  assert.equal(await discoverGitOrigin(wtNested), "https://github.com/example-org/wt-only.git");
  git(
    wt,
    "config",
    "--worktree",
    "remote.origin.url",
    "https://github.com/example-org/conflict.git",
  );
  await fs.writeFile(
    join(wt, "package.json"),
    JSON.stringify({ repository: "github:example-org/must-not-use" }),
  );
  const ambiguous = await discoverRepositoryContext(wtNested);
  assert.equal(ambiguous.origin, undefined);
  assert.equal(ambiguous.packageJson, undefined);
});

test("Node OS-idiomatic paths, unified CI detection, service statistics policy, and runTelemetryCommand match Rust", async () => {
  const {
    defaultReportingStateRoot,
    defaultSharedProfileRoot,
    defaultCacheRoot,
    isCiEnvironment,
    serviceStatisticsPolicy,
    runTelemetryCommand,
    hostedReportingReminderMessage,
  } = require(installed);

  assert.equal(
    defaultReportingStateRoot("dalo", { HOME: "/Users/alice" }, "darwin"),
    join("/Users/alice", "Library", "Application Support", "dalo", "app-tracking"),
  );
  assert.equal(
    defaultSharedProfileRoot({ HOME: "/Users/alice" }, "darwin"),
    join("/Users/alice", "Library", "Application Support", "sebastian-software", "app-tracking"),
  );
  assert.equal(
    defaultCacheRoot("dalo", { HOME: "/Users/alice" }, "darwin"),
    join("/Users/alice", "Library", "Caches", "dalo"),
  );
  assert.equal(
    defaultReportingStateRoot(
      "dalo",
      { HOME: "/Users/alice", XDG_STATE_HOME: "/xdg/state" },
      "darwin",
    ),
    join("/xdg/state", "dalo", "app-tracking"),
  );
  assert.equal(
    defaultReportingStateRoot(
      "dalo",
      { HOME: "/Users/alice", APP_TRACKING_STATE_DIR: "/custom/dalo" },
      "darwin",
    ),
    "/custom/dalo",
  );
  assert.equal(
    defaultReportingStateRoot("dalo", { HOME: "/home/alice" }, "linux"),
    join("/home/alice", ".local", "state", "dalo", "app-tracking"),
  );
  assert.equal(
    defaultCacheRoot("dalo", { HOME: "/home/alice" }, "linux"),
    join("/home/alice", ".cache", "dalo"),
  );

  assert.equal(isCiEnvironment({}), false);
  assert.equal(isCiEnvironment({ CONTINUOUS_INTEGRATION: "true" }), true);
  assert.equal(isCiEnvironment({ GITHUB_ACTIONS: "true" }), true);
  assert.equal(isCiEnvironment({ CI: "0", BUILDKITE: "false" }), false);

  const personalDisabled = {
    decision: "undecided",
    disabled: true,
    collectOptIn: false,
    deletionPending: false,
  };
  const activeUndecided = {
    decision: "undecided",
    disabled: false,
    collectOptIn: false,
    deletionPending: false,
  };
  assert.deepEqual(
    serviceStatisticsPolicy({
      env: {},
      personalStatus: personalDisabled,
      activeStatus: activeUndecided,
    }),
    { serviceStatisticsAllowed: false, repositoryDeviceStatisticsAllowed: false },
  );
  assert.deepEqual(serviceStatisticsPolicy({ env: {}, personalStatus: activeUndecided }), {
    serviceStatisticsAllowed: true,
    repositoryDeviceStatisticsAllowed: false,
  });
  assert.deepEqual(
    serviceStatisticsPolicy({
      env: {},
      personalStatus: {
        decision: "declined",
        disabled: false,
        collectOptIn: false,
        deletionPending: false,
      },
    }),
    { serviceStatisticsAllowed: true, repositoryDeviceStatisticsAllowed: false },
  );

  const root = await fs.mkdtemp(join(fixture, "telemetry-cmd-"));
  const cfg = {
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help prioritize Dalo commands and platform support.",
    origin: "http://127.0.0.1:1",
    stateRoot: join(root, "state"),
    sharedProfileRoot: join(root, "profile"),
    offline: true,
    interactive: false,
  };

  const initial = await runTelemetryCommand(cfg, ["status", "--json"]);
  assert.equal(initial.json.tool, "dalo");
  assert.equal(initial.json.usage.decision, "undecided");
  await assert.rejects(fs.stat(cfg.stateRoot), { code: "ENOENT" });

  const dry = await runTelemetryCommand(cfg, ["enable", "--accept", "--dry-run", "--json"]);
  assert.equal(dry.json.dryRun, true);
  await assert.rejects(fs.stat(cfg.stateRoot), { code: "ENOENT" });

  await assert.rejects(runTelemetryCommand(cfg, ["enable"]), /dalo telemetry enable --accept/);

  const enabled = await runTelemetryCommand(cfg, ["enable", "--accept", "--json"]);
  assert.equal(enabled.json.usage.decision, "granted");
  assert.equal(enabled.json.repositoryDeviceStatisticsAllowed, false);

  const hist = await runTelemetryCommand(cfg, ["history", "enable", "--accept", "--json"]);
  assert.equal(hist.json.decision, "granted");
  const pub = await runTelemetryCommand(cfg, ["publication", "enable", "--accept", "--json"]);
  assert.equal(pub.json.decision, "granted");
  const prof = await runTelemetryCommand(cfg, ["profile", "enable", "--accept", "--json"]);
  assert.equal(prof.json.decision, "granted");

  await assert.rejects(runTelemetryCommand(cfg, ["profile", "reset"]), /--all-tools/);
  const reset = await runTelemetryCommand(cfg, ["profile", "reset", "--all-tools", "--json"]);
  assert.equal(reset.json.profileResetPending, true);

  const disabled = await runTelemetryCommand(cfg, ["disable", "--json"]);
  assert.equal(disabled.json.usage.disabled, true);
  assert.equal(disabled.json.serviceStatisticsAllowed, false);
  assert.equal(disabled.json.repositoryDeviceStatisticsAllowed, false);

  const del = await runTelemetryCommand(cfg, ["delete", "--json"]);
  assert.equal(del.json.deletionPending, true);

  const reminder = hostedReportingReminderMessage(cfg.purpose, cfg.commandName);
  assert.ok(reminder.includes("dalo telemetry status"));
  assert.ok(reminder.includes("https://app-tracking.sebastian-software.com/privacy"));
});

const telemetryCommandContract = require("../../../contracts/telemetry-command.json");

function assertTelemetryShape(value, kind, path) {
  const scalar = {
    boolean: (v) => typeof v === "boolean",
    integer: (v) => Number.isInteger(v) && v >= 0,
    string: (v) => typeof v === "string",
    decision: (v) => telemetryCommandContract.decisions.includes(v),
    blocked_by: (v) => v === null || telemetryCommandContract.blocked_by.includes(v),
  }[kind];
  if (scalar) {
    assert.ok(scalar(value), `${path}: expected ${kind}, got ${JSON.stringify(value)}`);
    return;
  }
  const shape = telemetryCommandContract.shapes[kind];
  assert.ok(shape, `unknown contract shape ${kind}`);
  assert.equal(typeof value, "object", `${path}: expected ${kind} object`);
  assert.deepEqual(Object.keys(value).sort(), Object.keys(shape).sort(), `${path}: ${kind} keys`);
  for (const [key, nested] of Object.entries(shape)) {
    assertTelemetryShape(value[key], nested, `${path}.${key}`);
  }
}

test("Node runTelemetryCommand --json output matches the shared Rust contract", async () => {
  const { runTelemetryCommand } = require(installed);
  const root = await fs.mkdtemp(join(fixture, "telemetry-contract-"));
  const config = (online) => ({
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help prioritize Dalo commands and platform support.",
    origin: "http://127.0.0.1:1",
    stateRoot: join(root, "state"),
    sharedProfileRoot: join(root, "profile"),
    offline: !online,
    interactive: false,
  });
  for (const step of telemetryCommandContract.scenario) {
    const label = step.argv.join(" ");
    const result = await runTelemetryCommand(config(step.online === true), [
      ...step.argv,
      "--json",
    ]);
    assertTelemetryShape(JSON.parse(result.output), step.shape, label);
  }
});

function assertTelemetryValues(actual, expected, path) {
  for (const [key, value] of Object.entries(expected)) {
    if (value !== null && typeof value === "object") {
      assertTelemetryValues(actual?.[key], value, `${path}.${key}`);
    } else {
      assert.equal(actual?.[key], value, `${path}.${key}`);
    }
  }
}

test("Node runTelemetryCommand matches the shared value scenarios", async () => {
  const { runTelemetryCommand } = require(installed);
  for (const scenario of telemetryCommandContract.value_scenarios) {
    const root = await fs.mkdtemp(join(fixture, "telemetry-values-"));
    const config = (online) => ({
      tool: "dalo",
      version: "1.4.2",
      commandName: "dalo telemetry",
      purpose: "Help prioritize Dalo commands and platform support.",
      origin: "http://127.0.0.1:1",
      stateRoot: join(root, "state"),
      sharedProfileRoot: join(root, "profile"),
      offline: !online,
      interactive: false,
    });
    for (const step of scenario.steps) {
      const label = `${scenario.name}: ${step.argv.join(" ")}`;
      const result = await runTelemetryCommand(config(step.online === true), [
        ...step.argv,
        "--json",
      ]);
      const value = JSON.parse(result.output);
      assertTelemetryShape(value, step.shape, label);
      assertTelemetryValues(value, step.expect ?? {}, label);
    }
  }
});

test("Node telemetry sync retries a shared-profile reset after this tool unlinked", async () => {
  const { runTelemetryCommand, PROFILE_CONSENT_REVISION } = require(installed);
  const root = await fs.mkdtemp(join(fixture, "telemetry-reset-unlinked-"));
  const deletes = [];
  const service = await server((req, res) => {
    const match = /^\/v1\/shared-profiles\/([^/]+)$/.exec(req.url);
    if (req.method === "DELETE" && match) {
      deletes.push(match[1]);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          schema_version: 1,
          revision: PROFILE_CONSENT_REVISION,
          profile_id: match[1],
          status: "deleted",
        }),
      );
      return;
    }
    res.writeHead(503, { "Cache-Control": "no-store" });
    res.end();
  });
  try {
    const config = (offline) => ({
      tool: "dalo",
      version: "1.4.2",
      commandName: "dalo telemetry",
      purpose: "Help prioritize Dalo commands and platform support.",
      origin: service.origin,
      stateRoot: join(root, "state"),
      sharedProfileRoot: join(root, "profile"),
      offline,
      interactive: false,
    });
    const run = async (offline, argv) =>
      JSON.parse((await runTelemetryCommand(config(offline), [...argv, "--json"])).output);
    await run(true, ["enable", "--accept"]);
    await run(true, ["profile", "enable", "--accept"]);
    await run(true, ["profile", "disable"]);
    assert.equal(
      (await run(true, ["profile", "reset", "--all-tools"])).profile_reset_pending,
      true,
    );
    assert.deepEqual(deletes, []);

    const synced = await run(false, ["sync"]);
    assert.equal(deletes.length, 1);
    assert.equal(synced.profile_reset_synced, true);
    assert.equal(synced.status.profile_reset_pending, false);
    assert.equal((await run(true, ["profile", "status"])).profile_reset_pending, false);
  } finally {
    await service.close();
  }
});

const telemetryMessagesContract = require("../../../contracts/telemetry-command-messages.json");

const telemetryCaseEnvKeys = [
  "CI",
  "CONTINUOUS_INTEGRATION",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "CIRCLECI",
  "JENKINS_URL",
  "TF_BUILD",
  "DO_NOT_TRACK",
  "APP_TRACKING_TELEMETRY",
  "APP_TRACKING_SERVICE_STATISTICS",
  "APP_TRACKING_CI",
  "APP_TRACKING_CI_STATE_DIR",
  "APP_TRACKING_STATE_DIR",
  "APP_TRACKING_CONSENT",
];

test("Node runTelemetryCommand wording matches the shared message cases", async () => {
  const {
    runTelemetryCommand,
    TelemetryCommandError,
    HOSTED_REPORTING_NOTICE,
    HISTORY_NOTICE,
  } = require(installed);
  const caseConfig = telemetryMessagesContract.case_config;
  const placeholders = {
    disclosure: `${caseConfig.purpose}\n\n${HOSTED_REPORTING_NOTICE}`,
    history_notice: HISTORY_NOTICE,
  };
  const expand = (text) =>
    text.replace(/\{(disclosure|history_notice)\}/g, (_, name) => placeholders[name]);
  const saved = Object.fromEntries(telemetryCaseEnvKeys.map((key) => [key, process.env[key]]));
  try {
    for (const c of telemetryMessagesContract.cases) {
      for (const key of telemetryCaseEnvKeys) delete process.env[key];
      Object.assign(process.env, c.env ?? {});
      const root = await fs.mkdtemp(join(fixture, "telemetry-messages-"));
      const config = {
        tool: caseConfig.tool,
        version: caseConfig.version,
        commandName: caseConfig.command,
        purpose: caseConfig.purpose,
        origin: "http://127.0.0.1:1",
        stateRoot: join(root, "state"),
        sharedProfileRoot: join(root, "profile"),
        offline: caseConfig.offline,
        interactive: caseConfig.interactive,
      };
      for (const step of c.steps) {
        const label = `${c.name}: ${step.argv.join(" ")}`;
        if (step.error !== undefined) {
          await assert.rejects(runTelemetryCommand(config, step.argv), (error) => {
            assert.ok(error instanceof TelemetryCommandError, label);
            assert.equal(error.message, expand(step.error), label);
            return true;
          });
          continue;
        }
        const result = await runTelemetryCommand(config, step.argv);
        if (step.output !== undefined) assert.equal(result.output, expand(step.output), label);
        if (step.blocked_by !== undefined)
          assert.equal(JSON.parse(result.output).blocked_by, step.blocked_by, label);
      }
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Node runTelemetryCommand prints shared help and maps library errors", async () => {
  const { runTelemetryCommand, TelemetryCommandError } = require(installed);
  const root = await fs.mkdtemp(join(fixture, "telemetry-help-"));
  const config = {
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help prioritize Dalo commands.",
    origin: "http://127.0.0.1:1",
    stateRoot: join(root, "state"),
    sharedProfileRoot: join(root, "profile"),
    offline: true,
    interactive: false,
  };
  for (const argv of [["help"], ["--help"], ["-h"], ["history", "--help"]]) {
    const result = await runTelemetryCommand(config, argv);
    assert.ok(result.output.startsWith("Manage optional usage reporting for dalo.\n"));
    assert.ok(result.output.includes("Usage: dalo telemetry [COMMAND] [OPTIONS]"));
    for (const { name, about } of telemetryMessagesContract.commands)
      assert.ok(result.output.includes(`  ${name}`.padEnd(16) + about), name);
    assert.equal(result.json, undefined);
  }
  await assert.rejects(fs.stat(join(root, "state")), { code: "ENOENT" });
  await assert.rejects(runTelemetryCommand(config, ["history", "sync"]), (error) => {
    assert.ok(error instanceof TelemetryCommandError);
    assert.equal(error.code, "Offline");
    assert.equal(error.message, telemetryMessagesContract.errors.offline);
    return true;
  });
  await assert.rejects(runTelemetryCommand(config, ["--bogus"]), (error) => {
    assert.ok(error instanceof TelemetryCommandError);
    assert.equal(error.code, "Usage");
    return true;
  });
});

async function withTelemetryEnv(env, action) {
  const keys = [...new Set([...telemetryCaseEnvKeys, ...Object.keys(env)])];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, env);
    return await action();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("Node enable explains an expired identity behind a saved disable or decline", async () => {
  const { runTelemetryCommand, Client } = require(installed);
  const expected = telemetryMessagesContract.enable_blocked.expired.replaceAll(
    "{command}",
    "dalo telemetry",
  );
  await withTelemetryEnv({}, async () => {
    for (const decline of [false, true]) {
      const root = await fs.mkdtemp(join(fixture, "telemetry-expired-"));
      const config = {
        tool: "dalo",
        version: "1.4.2",
        commandName: "dalo telemetry",
        purpose: "Help.",
        origin: "http://127.0.0.1:1",
        stateRoot: join(root, "state"),
        sharedProfileRoot: join(root, "profile"),
        offline: true,
        interactive: false,
      };
      await runTelemetryCommand(config, ["enable", "--accept", "--json"]);
      const path = join(
        config.stateRoot,
        createHash("sha256").update(config.origin).digest("hex"),
        "dalo",
        "node-events-v1",
        "state.json",
      );
      const state = JSON.parse(await fs.readFile(path, "utf8"));
      state.identity.consentedAt = Date.now() - 91 * 86400000;
      state.identity.lastAcceptedAt = state.identity.consentedAt;
      await fs.writeFile(path, JSON.stringify(state), { mode: 0o600 });
      if (decline) {
        await new Client({
          origin: config.origin,
          stateRoot: config.stateRoot,
          tool: "dalo",
          version: "1.4.2",
          interaction: "never",
          policy: { offline: true },
        }).setOptIn(false);
      } else {
        await runTelemetryCommand(config, ["disable", "--json"]);
      }
      const status = await runTelemetryCommand(config, ["status", "--json"]);
      assert.notEqual(JSON.parse(status.output).blocked_by, "expired");
      await assert.rejects(runTelemetryCommand(config, ["enable", "--accept", "--json"]), {
        message: expected,
      });
    }
  });
});

test("Node enable-ci explains vetoes instead of a configuration error", async () => {
  const { runTelemetryCommand } = require(installed);
  const root = await fs.mkdtemp(join(fixture, "telemetry-enable-ci-"));
  const ciRoot = join(root, "ci");
  await fs.mkdir(ciRoot, { mode: 0o700 });
  if (process.platform !== "win32") await fs.chmod(ciRoot, 0o700);
  const expected = telemetryMessagesContract.enable_blocked.do_not_track
    .replaceAll("{command}", "dalo telemetry")
    .replaceAll("{action}", "enable-ci");
  await withTelemetryEnv(
    {
      CI: "1",
      DO_NOT_TRACK: "1",
      APP_TRACKING_CI: "telemetry-v1",
      DALO_TELEMETRY_CI_STATE: ciRoot,
    },
    () =>
      assert.rejects(
        runTelemetryCommand(
          {
            tool: "dalo",
            version: "1.4.2",
            commandName: "dalo telemetry",
            purpose: "Help.",
            origin: "http://127.0.0.1:1",
            stateRoot: join(root, "state"),
            ciStateDirEnvVar: "DALO_TELEMETRY_CI_STATE",
            offline: true,
            interactive: false,
          },
          ["enable-ci"],
        ),
        { message: expected },
      ),
  );
  assert.ok(expected.includes("`dalo telemetry enable-ci`"));
});

test("Node CI and offline explanations win over a missing state root", async () => {
  const { runTelemetryCommand } = require(installed);
  const config = {
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help.",
    origin: "http://127.0.0.1:1",
    offline: true,
    interactive: false,
  };
  const noRoot = Object.fromEntries(
    ["HOME", "XDG_STATE_HOME", "LOCALAPPDATA", "APPDATA", "USERPROFILE"].map((key) => [
      key,
      undefined,
    ]),
  );
  await withTelemetryEnv({ ...noRoot, CI: "1" }, async () => {
    for (const key of Object.keys(noRoot)) delete process.env[key];
    await assert.rejects(runTelemetryCommand(config, ["enable", "--accept"]), (error) => {
      assert.ok(error.message.includes("`dalo telemetry enable-ci`"), error.message);
      return true;
    });
    await assert.rejects(runTelemetryCommand(config, ["profile", "enable", "--accept"]), {
      message: telemetryMessagesContract.messages.profile_ci,
    });
    await assert.rejects(runTelemetryCommand(config, ["status"]), {
      message: telemetryMessagesContract.errors.state_root,
    });
    await assert.rejects(runTelemetryCommand(config, ["sync"]), {
      message: telemetryMessagesContract.errors.offline,
    });
  });
});

test("Node profile commands report a shared reset queued by another personal state", async () => {
  const { runTelemetryCommand } = require(installed);
  const root = await fs.mkdtemp(join(fixture, "telemetry-shared-reset-"));
  const config = (state) => ({
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help.",
    origin: "http://127.0.0.1:1",
    stateRoot: join(root, state),
    sharedProfileRoot: join(root, "shared"),
    offline: true,
    interactive: false,
  });
  await withTelemetryEnv({}, async () => {
    const first = config("first");
    await runTelemetryCommand(first, ["enable", "--accept"]);
    await runTelemetryCommand(first, ["profile", "enable", "--accept"]);
    await runTelemetryCommand(first, ["profile", "reset", "--all-tools"]);
    const fresh = config("fresh");
    await runTelemetryCommand(fresh, ["enable", "--accept"]);
    const profile = await runTelemetryCommand(fresh, ["profile", "status", "--json"]);
    assert.equal(JSON.parse(profile.output).profile_reset_pending, true);
    const status = await runTelemetryCommand(fresh, ["status", "--json"]);
    assert.equal(JSON.parse(status.output).profile_reset_pending, true);
    await assert.rejects(runTelemetryCommand(fresh, ["profile", "enable", "--accept"]), {
      message: telemetryMessagesContract.messages.profile_reset_pending.replaceAll(
        "{command}",
        "dalo telemetry",
      ),
    });
  });
});

test("Node profile enable reports a stale profile lock instead of suggesting --accept", async () => {
  const { runTelemetryCommand } = require(installed);
  const root = await fs.mkdtemp(join(fixture, "telemetry-profile-lock-"));
  const config = {
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help.",
    origin: "http://127.0.0.1:1",
    stateRoot: join(root, "state"),
    sharedProfileRoot: join(root, "shared"),
    offline: true,
    interactive: false,
  };
  await withTelemetryEnv({}, async () => {
    await runTelemetryCommand(config, ["enable", "--accept"]);
    await runTelemetryCommand(config, ["profile", "enable", "--accept"]);
    const lock = join(
      config.sharedProfileRoot,
      "profiles-v2",
      createHash("sha256").update(config.origin).digest("hex"),
      "profile.lock",
    );
    await fs.mkdir(lock);
    try {
      await assert.rejects(runTelemetryCommand(config, ["profile", "enable"]), {
        message: telemetryMessagesContract.errors.busy,
      });
    } finally {
      await fs.rmdir(lock);
    }
  });
});

test("Node runTelemetryCommand never opens a consent dialog for JSON output", async () => {
  const root = await fs.mkdtemp(join(fixture, "telemetry-json-tty-"));
  const config = {
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help.",
    origin: "http://127.0.0.1:1",
    stateRoot: join(root, "state"),
    sharedProfileRoot: join(root, "profile"),
    offline: true,
    interactive: true,
  };
  const { runTelemetryCommand } = require(installed);
  const env = { ...process.env };
  for (const key of telemetryCaseEnvKeys) delete env[key];
  for (const argv of [
    ["enable", "--json"],
    ["history", "enable", "--json"],
    ["publication", "enable", "--json"],
    ["profile", "enable", "--json"],
  ]) {
    // Scopes need their prerequisites before they ask.
    const prerequisites = { history: ["enable"], publication: ["enable", "history enable"] };
    for (const step of prerequisites[argv[0]] ?? (argv[0] === "enable" ? [] : ["enable"]))
      await withTelemetryEnv({}, () =>
        runTelemetryCommand({ ...config, interactive: false }, [
          ...step.split(" "),
          "--accept",
          "--json",
        ]),
      );
    const script = `Object.defineProperty(process.stdin,'isTTY',{value:true});Object.defineProperty(process.stderr,'isTTY',{value:true});const {runTelemetryCommand}=require(${JSON.stringify(installed)});runTelemetryCommand(${JSON.stringify(config)},${JSON.stringify(argv)}).then(()=>{console.log('unexpected success');process.exitCode=1}).catch(e=>console.log(e.message.split('\\n')[0]));`;
    const output = execFileSync(process.execPath, ["-e", script], {
      env,
      input: "y\n",
      encoding: "utf8",
    });
    assert.match(output, /^Confirmation needs an interactive terminal\./, argv.join(" "));
  }
});

test("Node runTelemetryCommand respects personal disabled veto in CI with and without isolated CI state", async () => {
  await installedFixture;
  const { runTelemetryCommand } = await import(pathToFileURL(join(installed, "dist/index.mjs")));
  const root = await fs.mkdtemp(join(fixture, "ci-personal-veto-"));
  const disabledRoot = join(root, "personal-disabled");
  const declinedRoot = join(root, "personal-declined");
  const optedInRoot = join(root, "personal-opted-in");
  const ciRoot = join(root, "ci-state");
  await fs.mkdir(ciRoot, { mode: 0o700 });
  if (process.platform !== "win32") await fs.chmod(ciRoot, 0o700);

  const baseCfg = (stateRoot) => ({
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help prioritize Dalo.",
    origin: "http://127.0.0.1:1",
    stateRoot,
    ciStateDirEnvVar: "DALO_TELEMETRY_CI_STATE",
    offline: true,
    interactive: false,
  });

  // Persist personal choices locally (outside CI).
  await runTelemetryCommand(baseCfg(disabledRoot), ["disable", "--json"]);
  await new Client({
    origin: "http://127.0.0.1:1",
    stateRoot: declinedRoot,
    tool: "dalo",
    version: "1.4.2",
    interaction: "never",
    policy: { offline: true },
  }).setOptIn(false);
  await runTelemetryCommand(baseCfg(optedInRoot), ["enable", "--accept", "--json"]);

  const pkgUrl = pathToFileURL(join(installed, "dist/index.mjs")).href;
  const probe = `
    import assert from "node:assert/strict";
    const { runTelemetryCommand } = await import(${JSON.stringify(pkgUrl)});
    const mode = process.env.PROBE_MODE;
    const mk = (stateRoot) => ({
      tool: "dalo",
      version: "1.4.2",
      commandName: "dalo telemetry",
      purpose: "Help prioritize Dalo.",
      origin: "http://127.0.0.1:1",
      stateRoot,
      ciStateDirEnvVar: "DALO_TELEMETRY_CI_STATE",
      offline: true,
      interactive: false,
    });
    const disabledStatus = await runTelemetryCommand(mk(process.env.DISABLED_ROOT), ["status", "--json"]);
    assert.equal(disabledStatus.json.ci, true);
    assert.equal(disabledStatus.json.serviceStatisticsAllowed, false);
    assert.equal(disabledStatus.json.repositoryDeviceStatisticsAllowed, false);

    if (mode === "no-ci-root") {
      // Ordinary CI run without an isolated CI root must never reuse personal usage consent.
      const optedInStatus = await runTelemetryCommand(mk(process.env.OPTED_IN_ROOT), ["status", "--json"]);
      assert.equal(optedInStatus.json.usage.optIn, false);
      assert.equal(optedInStatus.json.usage.collectOptIn, false);
      assert.equal(optedInStatus.json.serviceStatisticsAllowed, true);
      assert.equal(optedInStatus.json.repositoryDeviceStatisticsAllowed, false);
    } else if (mode === "with-ci-root") {
      const declinedStatus = await runTelemetryCommand(mk(process.env.DECLINED_ROOT), ["status", "--json"]);
      assert.equal(declinedStatus.json.serviceStatisticsAllowed, true);
      assert.equal(declinedStatus.json.repositoryDeviceStatisticsAllowed, false);

      await runTelemetryCommand(mk(process.env.DISABLED_ROOT), ["enable-ci", "--json"]);
      const afterEnableCi = await runTelemetryCommand(mk(process.env.DISABLED_ROOT), ["status", "--json"]);
      assert.equal(afterEnableCi.json.serviceStatisticsAllowed, false);
      assert.equal(afterEnableCi.json.repositoryDeviceStatisticsAllowed, false);
    } else {
      throw new Error("unexpected mode: " + mode);
    }
  `;

  for (const [mode, extra] of [
    ["no-ci-root", {}],
    [
      "with-ci-root",
      {
        APP_TRACKING_CI: "telemetry-v1",
        DALO_TELEMETRY_CI_STATE: ciRoot,
      },
    ],
  ]) {
    execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
      env: {
        ...process.env,
        CI: "1",
        PROBE_MODE: mode,
        DISABLED_ROOT: disabledRoot,
        DECLINED_ROOT: declinedRoot,
        OPTED_IN_ROOT: optedInRoot,
        ...extra,
      },
      stdio: "pipe",
    });
  }
});

test("Node personal controls act on personal state when CI is detected but not configured", async () => {
  await installedFixture;
  const pkgUrl = pathToFileURL(join(installed, "dist/index.mjs")).href;
  const { runTelemetryCommand } = await import(pkgUrl);
  const base = await fs.mkdtemp(join(fixture, "ci-personal-controls-"));
  const config = (stateRoot) => ({
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help prioritize Dalo.",
    origin: "http://127.0.0.1:1",
    stateRoot,
    ciStateDirEnvVar: "DALO_TELEMETRY_CI_STATE",
    offline: true,
    interactive: false,
  });
  const scenarios = settingsContract.personalControlsInUnconfiguredCi;
  for (const [index, scenario] of scenarios.entries())
    for (const args of scenario.local)
      await runTelemetryCommand(config(join(base, String(index))), args);

  const probe = `
    const { runTelemetryCommand } = await import(${JSON.stringify(pkgUrl)});
    const scenarios = JSON.parse(process.env.SCENARIOS);
    for (const [index, scenario] of scenarios.entries())
      for (const args of scenario.ci)
        await runTelemetryCommand(
          {
            tool: "dalo",
            version: "1.4.2",
            commandName: "dalo telemetry",
            purpose: "Help prioritize Dalo.",
            origin: "http://127.0.0.1:1",
            stateRoot: process.env.BASE + "/" + index,
            ciStateDirEnvVar: "DALO_TELEMETRY_CI_STATE",
            offline: true,
            interactive: false,
          },
          args,
        );
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
    env: { ...process.env, CI: "1", BASE: base, SCENARIOS: JSON.stringify(scenarios) },
    stdio: "pipe",
  });

  for (const [index, scenario] of scenarios.entries()) {
    const root = join(base, String(index));
    const personal = new Client({
      origin: "http://127.0.0.1:1",
      stateRoot: root,
      tool: "dalo",
      version: "1.4.2",
      interaction: "never",
      policy: { offline: true },
    });
    const status = await personal.status();
    assert.equal(status.decision, scenario.decision, scenario.name);
    assert.equal(status.collectOptIn, scenario.collect, scenario.name);
    assert.equal(status.disabled, scenario.disabled, scenario.name);
    assert.equal(status.deletionPending, scenario.pending, scenario.name);
    assert.equal((await personal.historyStatus()).decision, scenario.history, scenario.name);
    assert.equal(
      (await personal.publicUsageStatus()).decision,
      scenario.publication,
      scenario.name,
    );
    // No command may create an unused CI namespace beside the personal state.
    const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
    assert.ok(
      entries.every((entry) => !(entry.isDirectory() && entry.name === "ci")),
      scenario.name,
    );
  }
});

test("Node CliClient applies saved and shared service-statistics vetoes to update checks", async () => {
  const requests = [];
  const s = await server((req, res) => {
    requests.push({ userAgent: req.headers["user-agent"], dnt: req.headers.dnt });
    res.statusCode = 404;
    res.end();
  });
  try {
    for (const scenario of settingsContract.updateServiceStatistics) {
      const root = await fs.mkdtemp(join(fixture, "cli-update-statistics-"));
      const previous = {};
      for (const [key, value] of Object.entries(scenario.env)) {
        previous[key] = process.env[key];
        process.env[key] = value;
      }
      try {
        const options = cliOptions(s.origin, join(root, "reporting"), {
          tool: "dalo",
          version: "1.4.2",
          invocation: { metric: "cli.invocation", categories: { status: { command: "status" } } },
          updates: { cacheRoot: join(root, "cache"), distribution: "github", mode: "enabled" },
        });
        for (const action of scenario.actions) {
          assert.equal(action, "disable");
          await new CliClient(options).disableReporting();
        }
        const cli = new CliClient(options);
        requests.length = 0;
        await cli.checkForUpdates();
        await cli.complete();
      } finally {
        for (const [key, value] of Object.entries(previous))
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
      }
      assert.equal(requests.length, 1, scenario.name);
      const [{ userAgent, dnt }] = requests;
      if (scenario.userAgent === "app-tracking-update-client")
        assert.equal(userAgent, scenario.userAgent, scenario.name);
      else
        assert.ok(
          userAgent.startsWith(`${scenario.userAgent} (`),
          `${scenario.name}: ${userAgent}`,
        );
      assert.equal(dnt, scenario.dnt ? "1" : undefined, scenario.name);
    }
  } finally {
    await s.close();
  }
});

test("multi-page 202 deletion, withdrawal confirmation, and clock rollback", async () => {
  await installedFixture;

  // End-to-end worker test: 503 Retry-After -> 202 pending -> 204 confirms all withdrawals.
  const responses = [
    {
      status: 503,
      headers: { "Cache-Control": "no-store", "Retry-After": "600" },
      body: JSON.stringify({ error: { code: "service_unavailable" } }),
    },
    {
      status: 202,
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({ status: "pending" }),
    },
    {
      status: 204,
      headers: { "Cache-Control": "no-store" },
      body: "",
    },
  ];
  let callIndex = 0;
  const s = await server((req, res) => {
    assert.equal(req.method, "DELETE");
    const next = responses[callIndex++] ?? responses.at(-1);
    res.writeHead(next.status, next.headers);
    res.end(next.body);
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "delete-retry-"));
    const profileRoot = await fs.mkdtemp(join(fixture, "delete-profile-"));
    const c = new Client({
      origin: s.origin,
      stateRoot: root,
      sharedProfileRoot: profileRoot,
      tool: "ferriki",
      version: "1.0.0",
    });
    await c.setOptIn(true);
    await c.setHistoryOptIn(true);
    await c.setPublicUsageOptIn(true);
    await c.setProfileLinking(true);

    // Verify clock rollback keeps future consentedAt grant effective and clamps nextAttempt.
    const stateFile = join(
      root,
      createHash("sha256").update(s.origin).digest("hex"),
      "ferriki",
      "node-events-v1",
      "state.json",
    );
    const future = Date.now() + 10 * 86_400_000;
    const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
    saved.identity.consentedAt = future;
    saved.nextAttempt = future;
    await fs.writeFile(stateFile, JSON.stringify(saved));
    const rolledBackStatus = await c.status();
    assert.equal(rolledBackStatus.optIn, true);
    assert.equal(rolledBackStatus.collectOptIn, true);
    assert.equal(
      await c.record("language.use", { language: "rust", source: "explicit" }),
      "counted",
    );
    const beforeClamp = Date.now();
    assert.equal(await c.flushInBackground(), false);
    const clamped = JSON.parse(await fs.readFile(stateFile, "utf8"));
    assert.ok(clamped.nextAttempt <= beforeClamp + 86_400_000 + 5_000);
    assert.ok(clamped.nextAttempt >= beforeClamp + 86_400_000 - 5_000);

    // Queue deletion and verify all three additional choices start pending sync.
    await c.delete();
    assert.equal((await c.historyStatus()).pending, true);
    assert.equal((await c.publicUsageStatus()).pending, true);
    assert.equal((await c.profileStatus()).pending, true);

    const runStep = async () => {
      const current = JSON.parse(await fs.readFile(stateFile, "utf8"));
      current.nextAttempt = 0;
      await fs.writeFile(stateFile, JSON.stringify(current));
      const nonce = createHash("sha256").update(`step-${callIndex}`).digest("hex");
      const withJob = JSON.parse(await fs.readFile(stateFile, "utf8"));
      withJob.job = {
        nonce,
        generation: withJob.generation,
        created: Date.now(),
        batch: "delete",
      };
      await fs.writeFile(stateFile, JSON.stringify(withJob));
      return c.runBackgroundWorker(nonce);
    };

    // 1. 503 with Retry-After: 600 increments failures and honors 600s.
    const before503 = Date.now();
    assert.equal(await runStep(), false);
    const after503 = JSON.parse(await fs.readFile(stateFile, "utf8"));
    assert.equal(after503.failures, 1);
    assert.ok(after503.nextAttempt >= before503 + 600_000);

    // 2. 202 pending resets failures and schedules ~60s.
    const before202 = Date.now();
    assert.equal(await runStep(), false);
    const after202 = JSON.parse(await fs.readFile(stateFile, "utf8"));
    assert.equal(after202.failures, 0);
    assert.ok(after202.nextAttempt >= before202 + 60_000);
    assert.ok(after202.nextAttempt <= before202 + 120_000);

    // 3. 204 completes deletion and clears pending on history, publicUsage, and profile.
    assert.equal(await runStep(), true);
    assert.equal((await c.status()).deletionPending, false);
    assert.equal((await c.historyStatus()).pending, false);
    assert.equal((await c.publicUsageStatus()).pending, false);
    assert.equal((await c.profileStatus()).pending, false);
  } finally {
    await s.close();
  }
});

test("invalid open rows are dropped on load and privacy controls recover corrupt state while preserving identity for delete", async () => {
  await installedFixture;
  const root = await fs.mkdtemp(join(fixture, "corrupt-recovery-"));
  const origin = "https://updates.example.com";
  const c = new Client({
    origin,
    stateRoot: root,
    tool: "ferriki",
    version: "1.0.0",
  });
  await c.setOptIn(true);
  await c.record("language.use", { language: "rust", source: "explicit" });
  const stateDir = join(
    root,
    createHash("sha256").update(origin).digest("hex"),
    "ferriki",
    "node-events-v1",
  );
  const stateFile = join(stateDir, "state.json");
  const queueFile = join(stateDir, "queue.json");

  // 1. An invalid open row is dropped instead of breaking load/status.
  const withBadRow = JSON.parse(await fs.readFile(queueFile, "utf8"));
  withBadRow.open["stale-row-key"] = {
    day: Math.floor(Date.now() / 86_400_000),
    metric: "unknown.metric",
    collection: "opt_in",
    tool_version: "1.0.0",
    dimensions: { kind: "obsolete" },
    count: 7,
  };
  await fs.writeFile(queueFile, JSON.stringify(withBadRow), { mode: 0o600 });
  const afterDrop = await c.status();
  assert.equal(afterDrop.openDimensions, 1);
  assert.equal(afterDrop.dropped, 7);

  // 2. Corrupt/incompatible state blocks opt-in enable, but delete() salvages identity.
  const original = JSON.parse(await fs.readFile(stateFile, "utf8"));
  const savedId = original.identity.id;
  const futureSchema = { ...original, schemaVersion: 99, unknownFutureField: true };
  await fs.writeFile(stateFile, JSON.stringify(futureSchema), { mode: 0o600 });
  await assert.rejects(c.setOptIn(true), { code: "State" });
  await assert.rejects(c.setDisabled(false), { code: "State" });
  await c.delete();
  const afterDelete = await c.status();
  assert.equal(afterDelete.disabled, true);
  assert.equal(afterDelete.deletionPending, true);
  assert.equal(JSON.parse(await fs.readFile(stateFile, "utf8")).identity.id, savedId);

  // 3. Truncated corrupt JSON still lets setDisabled(true) and setOptIn(false) succeed.
  await fs.writeFile(stateFile, "{not-valid-json", { mode: 0o600 });
  await c.setDisabled(true);
  assert.equal((await c.status()).disabled, true);

  await fs.writeFile(stateFile, "{not-valid-json", { mode: 0o600 });
  await c.setOptIn(false);
  assert.equal((await c.status()).decision, "declined");
});

test("importing the Node client installs no signal handlers and does not patch fs or process", async () => {
  await installedFixture;
  const check = (mode) => {
    const entry =
      mode === "cjs"
        ? `require(${JSON.stringify(installed)})`
        : `await import(${JSON.stringify(pathToFileURL(join(installed, "dist/index.mjs")).href)})`;
    const script = `
      const fs = require("node:fs");
      const signals = ["SIGINT", "SIGTERM", "SIGHUP", "exit"];
      const beforeCounts = Object.fromEntries(signals.map((s) => [s, process.listenerCount(s)]));
      const beforeEmit = process.emit;
      const beforeReallyExit = process.reallyExit;
      const beforeClose = fs.close;
      const beforeCloseSync = fs.closeSync;
      (async () => {
        ${entry};
        const afterCounts = Object.fromEntries(signals.map((s) => [s, process.listenerCount(s)]));
        console.log(JSON.stringify({
          beforeCounts,
          afterCounts,
          sameEmit: process.emit === beforeEmit,
          sameReallyExit: process.reallyExit === beforeReallyExit,
          sameClose: fs.close === beforeClose,
          sameCloseSync: fs.closeSync === beforeCloseSync,
        }));
      })();
    `;
    const out = execFileSync(process.execPath, ["-e", script], { encoding: "utf8" });
    const result = JSON.parse(out);
    assert.deepEqual(result.afterCounts, result.beforeCounts, mode);
    assert.equal(result.sameEmit, true, mode);
    assert.equal(result.sameReallyExit, true, mode);
    assert.equal(result.sameClose, true, mode);
    assert.equal(result.sameCloseSync, true, mode);
  };
  check("cjs");
  check("esm");
});

test("missing worker.cjs fails fast with Background without leaving a claimed job", async () => {
  await installedFixture;
  const copyDir = await fs.mkdtemp(join(fixture, "bundled-missing-worker-"));
  await fs.copyFile(join(installed, "dist/index.cjs"), join(copyDir, "index.cjs"));
  const stateRoot = await fs.mkdtemp(join(fixture, "bundled-state-"));
  const { Client: BundledClient } = require(join(copyDir, "index.cjs"));
  const c = new BundledClient({
    origin: "https://updates.example.com",
    stateRoot,
    tool: "ferriki",
    version: "1.0.0",
  });
  await c.setOptIn(true);
  await c.record("language.use", { language: "rust", source: "explicit" });
  await assert.rejects(c.flushInBackground(), { code: "Background" });
  const stateFile = join(
    stateRoot,
    createHash("sha256").update("https://updates.example.com").digest("hex"),
    "ferriki",
    "node-events-v1",
    "state.json",
  );
  const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
  assert.equal(saved.job, null);
  assert.equal(saved.nextAttempt, 0);
});

test("Node update check enforces a single 200 ms budget even when repositoryOrigin stalls", async () => {
  await installedFixture;
  const root = await fs.mkdtemp(join(fixture, "update-budget-"));
  const updates = new UpdateClient({
    origin: "http://127.0.0.1:1",
    cacheRoot: root,
    tool: "dalo",
    version: "1.0.0",
    distribution: "npm",
  });
  const start = performance.now();
  await assert.rejects(
    updates.check("enabled", {
      repositoryOrigin: () => new Promise(() => {}),
    }),
    { code: "Network" },
  );
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 150 && elapsed < 1000, `expected bounded timeout, got ${elapsed}ms`);
});

test("split queue voids stale counts on withdrawal, heals truncation, and caches projectDirectory", async () => {
  const root = await fs.mkdtemp(join(fixture, "split-and-cache-"));
  const repo = join(root, "secret-local-node-repo");
  await fs.mkdir(repo, { recursive: true });
  const git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      stdio: "pipe",
    });
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://github.com/example-org/node-cached-one.git");

  const stateRoot = join(root, "state");
  const c = await client({ stateRoot, projectDirectory: repo, policy: { offline: true } });

  // No project discovery or cache file before opt-in.
  assert.equal(await c.record("language.use", dimensions), "suppressed");
  const dir = resolve(stateFile(stateRoot), "..");
  await assert.rejects(fs.stat(join(dir, "project-cache.json")), { code: "ENOENT" });

  await c.setOptIn(true);
  assert.equal(await c.record("language.use", dimensions), "counted");
  const firstPreview = await c.preview();
  assert.equal(firstPreview.open.length, 1);
  const firstProjectId = firstPreview.open[0].project_id;
  assert.match(firstProjectId, /^[a-f0-9]{64}$/);

  // Cache file stores only hashed keys and project_id, never raw URLs or local paths.
  const cachePath = join(dir, "project-cache.json");
  const rawCache = await fs.readFile(cachePath, "utf8");
  for (const forbidden of [
    "node-cached-one",
    "example-org",
    "github.com",
    "secret-local-node-repo",
  ]) {
    assert.ok(!rawCache.includes(forbidden), `cache leaked ${forbidden}`);
  }
  assert.ok(rawCache.includes(firstProjectId));

  // Changing remote.origin.url invalidates the stat-validated cache on the next client.
  git("remote", "set-url", "origin", "https://github.com/example-org/node-cached-two.git");
  const c2 = await client({ stateRoot, projectDirectory: repo, policy: { offline: true } });
  assert.equal(await c2.record("language.use", dimensions), "counted");
  const secondPreview = await c2.preview();
  assert.equal(secondPreview.open.length, 2);
  const projectIds = new Set(secondPreview.open.map((r) => r.project_id));
  assert.equal(projectIds.size, 2);

  // Stale queue.json surviving withdrawal is permanently voided by the generation bump.
  const qPath = join(dir, "queue.json");
  const savedQueue = await fs.readFile(qPath);
  await c2.setOptIn(false);
  await assert.rejects(fs.stat(qPath), { code: "ENOENT" });
  await assert.rejects(fs.stat(cachePath), { code: "ENOENT" });
  await fs.writeFile(qPath, savedQueue, { mode: 0o600 });
  assert.equal((await c2.status()).openDimensions, 0);

  // Truncated queue.json heals cleanly without damaging durable state.json authority.
  await c2.setOptIn(true);
  assert.equal(await c2.record("language.use", dimensions), "counted");
  await fs.writeFile(qPath, "{truncated", { mode: 0o600 });
  const afterCorruption = await c2.status();
  assert.equal(afterCorruption.optIn, true);
  assert.equal(afterCorruption.openDimensions, 0);
});

test("CJS and ESM share error classes (no dual-package hazard) and strip @internal declarations", async () => {
  const imported = await import(pathToFileURL(join(installed, "dist/index.mjs")).href);
  assert.equal(imported.Client, Client);
  assert.equal(imported.TrackingError, TrackingError);
  assert.equal(imported.UpdateError, UpdateError);

  assert.throws(
    () =>
      new Client({
        origin: "http://127.1:8787",
        stateRoot: "/synthetic/private",
        tool: "ferriki",
        version: "1.2.3",
      }),
    (err) => err instanceof TrackingError && err instanceof imported.TrackingError,
  );
  assert.throws(
    () =>
      new imported.Client({
        origin: "http://127.1:8787",
        stateRoot: "/synthetic/private",
        tool: "ferriki",
        version: "1.2.3",
      }),
    (err) => err instanceof TrackingError && err instanceof imported.TrackingError,
  );
  assert.throws(
    () =>
      new UpdateClient({
        origin: "http://127.1:8787",
        cacheRoot: "/synthetic/cache",
        tool: "dalo",
        version: "1.0.0",
        distribution: "npm",
      }),
    (err) => err instanceof UpdateError && err instanceof imported.UpdateError,
  );
  assert.throws(
    () =>
      new imported.UpdateClient({
        origin: "http://127.1:8787",
        cacheRoot: "/synthetic/cache",
        tool: "dalo",
        version: "1.0.0",
        distribution: "npm",
      }),
    (err) => err instanceof UpdateError && err instanceof imported.UpdateError,
  );

  const clientDts = await fs.readFile(join(installed, "dist/types/client.d.ts"), "utf8");
  for (const internalName of [
    "runBackgroundWorker",
    "buildWorkerEnvironment",
    "observedFlushDue",
    "personalStateClient",
    "inspectPersonalStatus",
    "inspectClientStatusReadOnly",
    "inspectClientPreviewReadOnly",
  ]) {
    assert.ok(!clientDts.includes(internalName), `public client.d.ts leaked ${internalName}`);
  }
  assert.ok(clientDts.includes("requestHostedOptInReminder"));
});

test("dry-run status and preview never mutate, prune, or discard local state under veto or expiry", async () => {
  const { runTelemetryCommand } = require(installed);
  const root = await fs.mkdtemp(join(fixture, "dry-run-ro-"));
  const stateRoot = join(root, "state");
  const c = new Client({
    origin: "http://127.0.0.1:1",
    stateRoot,
    tool: "dalo",
    version: "1.4.2",
    interaction: "never",
    policy: { offline: true },
  });
  await c.setOptIn(true);
  assert.equal(await c.record("cli.invocation", { command: "status" }), "counted");

  const sFile = (await fs.readdir(stateRoot, { recursive: true }))
    .map((name) => join(stateRoot, name))
    .find((name) => name.endsWith("state.json"));
  const dir = resolve(sFile, "..");
  const qFile = join(dir, "queue.json");
  const pFile = join(dir, "project-cache.json");

  // Inject an expired row into queue.json and a private project-cache.json file.
  const queueJson = JSON.parse(await fs.readFile(qFile, "utf8"));
  const existingRow = Object.values(queueJson.open)[0];
  const expiredRow = { ...existingRow, day: 1 };
  queueJson.open["expired-key"] = expiredRow;
  await fs.writeFile(qFile, JSON.stringify(queueJson), { mode: 0o600 });
  await fs.writeFile(
    pFile,
    JSON.stringify({ schema_version: 1, salt: "0".repeat(64), entries: {} }),
    { mode: 0o600 },
  );

  const stateBefore = await fs.readFile(sFile, "utf8");
  const queueBefore = await fs.readFile(qFile, "utf8");
  const cacheBefore = await fs.readFile(pFile, "utf8");

  const cfg = {
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help prioritize Dalo commands.",
    origin: "http://127.0.0.1:1",
    stateRoot,
    sharedProfileRoot: join(root, "profile"),
    offline: true,
    hostTelemetryDisabled: true,
    interactive: false,
  };

  process.env.DO_NOT_TRACK = "1";
  try {
    const statusRes = await runTelemetryCommand(cfg, ["--dry-run", "status", "--json"]);
    assert.equal(JSON.parse(statusRes.output).usage.open_dimensions, 0);
    assert.equal(await fs.readFile(sFile, "utf8"), stateBefore);
    assert.equal(await fs.readFile(qFile, "utf8"), queueBefore);
    assert.equal(await fs.readFile(pFile, "utf8"), cacheBefore);

    const previewRes = await runTelemetryCommand(cfg, ["--dry-run", "preview", "--json"]);
    assert.deepEqual(JSON.parse(previewRes.output).open, []);
    assert.equal(await fs.readFile(sFile, "utf8"), stateBefore);
    assert.equal(await fs.readFile(qFile, "utf8"), queueBefore);
    assert.equal(await fs.readFile(pFile, "utf8"), cacheBefore);

    const optDryRun = await runTelemetryCommand(cfg, ["status", "--json"], { dryRun: true });
    assert.equal(JSON.parse(optDryRun.output).usage.open_dimensions, 0);
    assert.equal(await fs.readFile(sFile, "utf8"), stateBefore);
    assert.equal(await fs.readFile(qFile, "utf8"), queueBefore);
    assert.equal(await fs.readFile(pFile, "utf8"), cacheBefore);
  } finally {
    delete process.env.DO_NOT_TRACK;
  }
});

test("parity hardening: endpoints, C1 controls, telemetry CLI parsing, download errors, hosted reminder, and case-insensitive DNT", async () => {
  const { runTelemetryCommand } = require(installed);

  // 1. Shortened/encoded IPv4 loopback forms are rejected everywhere.
  for (const badOrigin of [
    "http://127.1:8787",
    "http://0177.0.0.1:8787",
    "http://2130706433:8787",
    "http://localhost:8787",
  ]) {
    assert.throws(
      () =>
        new Client({
          origin: badOrigin,
          stateRoot: "/synthetic/private",
          tool: "ferriki",
          version: "1.2.3",
        }),
      { code: "Configuration" },
    );
  }

  // 2. C1 control characters (U+0080-U+009F) are rejected in permission reasons.
  const c = await client({ policy: { offline: true } });
  for (const bad of ["Help\u0080improve", "Help\u0085improve", "Help\u009fimprove"]) {
    await assert.rejects(c.requestOptIn(bad), { code: "Configuration" });
    await assert.rejects(c.requestOptInReminder(bad), { code: "Configuration" });
    await assert.rejects(c.requestHistoryOptIn(bad), { code: "Configuration" });
    await assert.rejects(c.requestPublicUsageOptIn(bad), { code: "Configuration" });
    await assert.rejects(c.requestProfileLinking(bad), { code: "Configuration" });
  }

  // 3. Client.requestHostedOptInReminder validates origin and non-empty inputs.
  await assert.rejects(c.requestHostedOptInReminder("Help improve.", "dalo telemetry"), {
    code: "Configuration",
  });
  const hosted = hostedReportingClient({
    tool: "dalo",
    version: "1.4.2",
    stateRoot: join(await fs.mkdtemp(join(fixture, "hosted-rem-")), "private"),
    offline: true,
    interaction: "never",
  });
  await assert.rejects(hosted.requestHostedOptInReminder("   ", "dalo telemetry"), {
    code: "Configuration",
  });
  await assert.rejects(hosted.requestHostedOptInReminder("Help improve.", "   "), {
    code: "Configuration",
  });
  assert.equal(
    await hosted.requestHostedOptInReminder("Help improve.", "dalo telemetry"),
    "unavailable",
  );

  // 4. runTelemetryCommand rejects unknown flags, misplaced flags, extra positionals, and invalid commands with --dry-run.
  const cfg = {
    tool: "dalo",
    version: "1.4.2",
    commandName: "dalo telemetry",
    purpose: "Help prioritize Dalo commands.",
    origin: "http://127.0.0.1:1",
    stateRoot: join(await fs.mkdtemp(join(fixture, "cmd-parse-")), "private"),
    offline: true,
    interactive: false,
  };
  for (const badArgs of [
    ["status", "--unknown"],
    ["status", "--accept"],
    ["status", "--all-tools"],
    ["disable", "--accept"],
    ["profile", "disable", "--all-tools"],
    ["status", "extra"],
    ["preview", "extra"],
    ["history", "status", "extra"],
    ["profile", "reset", "--all-tools", "extra"],
    ["bogus", "--dry-run"],
    ["history", "bogus", "--dry-run"],
  ]) {
    await assert.rejects(runTelemetryCommand(cfg, badArgs), Error, JSON.stringify(badArgs));
  }

  // 5. Download HttpStatus carries numeric status and aligns resource-vs-offline-vs-options order.
  const s = await server((_req, res) => {
    res.writeHead(404);
    res.end("missing");
  });
  try {
    const online = await client();
    const offline = await client({ policy: { offline: true } });
    await assert.rejects(online.download(resource(s.origin)), (err) => {
      assert.ok(err instanceof TrackingError);
      assert.equal(err.code, "HttpStatus");
      assert.equal(err.status, 404);
      return true;
    });
    // Invalid resource fails with Configuration even when offline.
    await assert.rejects(offline.download({ ...resource(s.origin), id: "../bad" }), {
      code: "Configuration",
    });
    // Valid resource with invalid options fails with Offline when offline (matching Rust).
    await assert.rejects(offline.download(resource(s.origin), { timeoutMs: 0 }), {
      code: "Offline",
    });
    // Shortened IPv4 download URL is rejected.
    await assert.rejects(online.download({ ...resource(s.origin), url: "http://127.1:8787/res" }), {
      code: "Configuration",
    });
  } finally {
    await s.close();
  }

  // 6. UpdateClient parses DO_NOT_TRACK case-insensitively.
  const versionBody = JSON.stringify({
    schema_version: 1,
    tool_id: "dalo",
    distribution: "npm",
    channel: "stable",
    latest_version: "2.0.0",
    published_at: new Date().toISOString(),
    release_url: "https://example.com/releases/v2.0.0",
    checked_at: new Date().toISOString(),
    stale: false,
  });
  let seenHeaders;
  const updateServer = await server((req, res) => {
    seenHeaders = req.headers;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(versionBody);
  });
  try {
    process.env.DO_NOT_TRACK = "FALSE";
    const allowUpdates = new UpdateClient({
      origin: updateServer.origin,
      cacheRoot: await fs.mkdtemp(join(fixture, "dnt-false-")),
      tool: "dalo",
      version: "1.0.0",
      distribution: "npm",
    });
    await allowUpdates.check("enabled");
    assert.equal(seenHeaders.dnt, undefined);
    assert.match(seenHeaders["user-agent"], /^Dalo\/1\.0\.0 /);

    process.env.DO_NOT_TRACK = "TRUE";
    const blockUpdates = new UpdateClient({
      origin: updateServer.origin,
      cacheRoot: await fs.mkdtemp(join(fixture, "dnt-true-")),
      tool: "dalo",
      version: "1.0.0",
      distribution: "npm",
    });
    await blockUpdates.check("enabled");
    assert.equal(seenHeaders.dnt, "1");
    assert.equal(seenHeaders["user-agent"], "app-tracking-update-client");
  } finally {
    delete process.env.DO_NOT_TRACK;
    await updateServer.close();
  }
});

test("queueEpoch prevents double counting after failed queue removal or replacement", async () => {
  await installedFixture;

  const statePathFor = (root, origin, tool = "ferriki") =>
    join(
      root,
      createHash("sha256").update(origin).digest("hex"),
      tool,
      "node-events-v1",
      "state.json",
    );
  const lockGone = (p) =>
    fs.stat(p).then(
      () => false,
      (e) => e.code === "ENOENT",
    );
  const workerIdle = (sFile, predicate) => {
    const dir = resolve(sFile, "..");
    return eventually(async () => {
      if (!(await lockGone(join(dir, "network.lock")))) return false;
      if (!(await lockGone(`${sFile}.lock`))) return false;
      const saved = JSON.parse(await fs.readFile(sFile, "utf8"));
      return saved.job === null && predicate(saved);
    });
  };

  // 1. Failed queue.json removal after sealing a full batch.
  let mode = "fail";
  const deliveredCounts = [];
  const s = await server((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (mode === "fail") {
        res.writeHead(503, { "Cache-Control": "no-store" });
        res.end(JSON.stringify({ schema_version: 1, error: { code: "service_unavailable" } }));
        return;
      }
      const parsed = JSON.parse(body);
      for (const row of parsed.rows) deliveredCounts.push(row.count);
      res.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          batch_id: parsed.batch_id,
          payload_sha256: createHash("sha256").update(body).digest("hex"),
        }),
      );
    });
  });

  try {
    const root1 = await fs.mkdtemp(join(fixture, "queue-epoch-rm-"));
    const c1 = new Client({
      origin: s.origin,
      stateRoot: root1,
      tool: "ferriki",
      version: "1.0.0",
    });
    await c1.setOptIn(true);
    const sFile1 = statePathFor(root1, s.origin);
    const qFile1 = join(resolve(sFile1, ".."), "queue.json");
    const statBefore = await fs.stat(sFile1);

    // Ordinary increments must not rewrite durable state.json.
    assert.equal(
      await c1.record("language.use", { language: "rust", source: "explicit" }),
      "counted",
    );
    assert.equal(
      await c1.record("language.use", { language: "rust", source: "explicit" }),
      "counted",
    );
    const statAfter = await fs.stat(sFile1);
    assert.equal(statAfter.ino, statBefore.ino);
    assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);

    // Snapshot queue.json before flush seals the batch.
    const staleQueue = await fs.readFile(qFile1);
    assert.equal(await c1.flushInBackground(), true);
    await workerIdle(sFile1, (saved) => saved.failures === 1);
    await assert.rejects(fs.stat(qFile1), { code: "ENOENT" });

    // Simulate failed queue.json removal by restoring the pre-seal queue file.
    await fs.writeFile(qFile1, staleQueue, { mode: 0o600 });

    // Reopen: preview/status must contain ONLY the sealed batch, zero open duplicates.
    const reopened1 = new Client({
      origin: s.origin,
      stateRoot: root1,
      tool: "ferriki",
      version: "1.0.0",
    });
    const st1 = await reopened1.status();
    assert.equal(st1.queuedBatches, 1);
    assert.equal(st1.openDimensions, 0);
    const prev1 = await reopened1.preview();
    assert.equal(prev1.open.length, 0);
    assert.equal(prev1.batches.length, 1);
    assert.equal(prev1.batches[0].rows[0].count, 2);

    // Retry delivery succeeds at most once and leaves nothing else to send.
    mode = "accept";
    const saved1 = JSON.parse(await fs.readFile(sFile1, "utf8"));
    saved1.nextAttempt = 0;
    await fs.writeFile(sFile1, JSON.stringify(saved1));
    assert.equal(await reopened1.flushInBackground(), true);
    await workerIdle(sFile1, (saved) => saved.batches.length === 0);
    assert.deepEqual(deliveredCounts, [2]);
    const afterDeliver1 = JSON.parse(await fs.readFile(sFile1, "utf8"));
    afterDeliver1.nextAttempt = 0;
    await fs.writeFile(sFile1, JSON.stringify(afterDeliver1));
    assert.equal(await reopened1.flushInBackground(), false);
    assert.equal((await reopened1.status()).openDimensions, 0);

    // 2. Partial batch (>10M cap leaving 1 leftover row): test failed AND successful replacement.
    const languages = [
      "rust",
      "javascript",
      "typescript",
      "tsx",
      "json",
      "html",
      "css",
      "python",
      "go",
      "java",
      "c",
    ];
    const seedEleven = async (root) => {
      const c = new Client({
        origin: s.origin,
        stateRoot: root,
        tool: "ferriki",
        version: "1.0.0",
      });
      await c.setOptIn(true);
      for (const language of languages) {
        assert.equal(await c.record("language.use", { language, source: "explicit" }), "counted");
      }
      const sFile = statePathFor(root, s.origin);
      const qFile = join(resolve(sFile, ".."), "queue.json");
      const q = JSON.parse(await fs.readFile(qFile, "utf8"));
      for (const row of Object.values(q.open)) row.count = 1_000_000;
      await fs.writeFile(qFile, JSON.stringify(q), { mode: 0o600 });
      return { c, sFile, qFile };
    };

    // 2a. Failed replacement on a partial batch must not double-count sealed rows.
    mode = "fail";
    const root2 = await fs.mkdtemp(join(fixture, "queue-epoch-partial-fail-"));
    const { c: c2, sFile: sFile2, qFile: qFile2 } = await seedEleven(root2);
    const preSealQ2 = await fs.readFile(qFile2);
    assert.equal(await c2.flushInBackground(), true);
    await workerIdle(sFile2, (saved) => saved.failures === 1);
    // Restore old queue.json (old epoch) to simulate failed replacement.
    await fs.writeFile(qFile2, preSealQ2, { mode: 0o600 });
    const reopened2 = new Client({
      origin: s.origin,
      stateRoot: root2,
      tool: "ferriki",
      version: "1.0.0",
    });
    const st2 = await reopened2.status();
    assert.equal(st2.queuedBatches, 1);
    assert.equal(st2.openDimensions, 0);

    // 2b. Successful replacement preserves leftover row with bumped queueEpoch.
    const root3 = await fs.mkdtemp(join(fixture, "queue-epoch-partial-ok-"));
    const { c: c3, sFile: sFile3, qFile: qFile3 } = await seedEleven(root3);
    assert.equal(await c3.flushInBackground(), true);
    await workerIdle(sFile3, (saved) => saved.failures === 1);
    const reopened3 = new Client({
      origin: s.origin,
      stateRoot: root3,
      tool: "ferriki",
      version: "1.0.0",
    });
    const st3 = await reopened3.status();
    assert.equal(st3.queuedBatches, 1);
    assert.equal(st3.openDimensions, 1);
    assert.equal(JSON.parse(await fs.readFile(sFile3, "utf8")).queueEpoch, 1);
    assert.equal(JSON.parse(await fs.readFile(qFile3, "utf8")).queueEpoch, 1);

    // Ordinary increment after seal still avoids rewriting durable state.json.
    const stat3Before = await fs.stat(sFile3);
    assert.equal(
      await reopened3.record("language.use", { language: "markdown", source: "explicit" }),
      "counted",
    );
    const stat3After = await fs.stat(sFile3);
    assert.equal(stat3After.ino, stat3Before.ino);
    assert.equal(stat3After.mtimeMs, stat3Before.mtimeMs);
  } finally {
    await s.close();
  }
});

test("permanent 400 count_limit drops single-day batch and allows next UTC day while ambiguous errors retry", async () => {
  await installedFixture;

  const canonical = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
        .join(",")}}`;
    }
    return JSON.stringify(value);
  };

  const responses = [
    // 1. Ambiguous 400 without Cache-Control: no-store -> retry
    {
      status: 400,
      headers: {},
      body: JSON.stringify({ schema_version: 1, error: { code: "count_limit" } }),
    },
    // 2. 400 invalid_request with Cache-Control: no-store -> retry
    {
      status: 400,
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({ schema_version: 1, error: { code: "invalid_request" } }),
    },
    // 3. 429 rate_limited -> retry
    {
      status: 429,
      headers: { "Cache-Control": "no-store", "Retry-After": "60" },
      body: JSON.stringify({ schema_version: 1, error: { code: "rate_limited" } }),
    },
    // 4. 503 service_unavailable -> retry
    {
      status: 503,
      headers: { "Cache-Control": "no-store", "Retry-After": "60" },
      body: JSON.stringify({ schema_version: 1, error: { code: "service_unavailable" } }),
    },
    // 5. Permanent 400 count_limit with Cache-Control: no-store -> drop_batch
    {
      status: 400,
      headers: { "Cache-Control": "no-store" },
      body: JSON.stringify({ schema_version: 1, error: { code: "count_limit" } }),
    },
    // 6. Day 2 batch accepted with 200 receipt
    "accept",
  ];
  let step = 0;
  const receivedBatches = [];
  const s = await server((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(body);
      receivedBatches.push(parsed);
      const next = responses[step++];
      if (next === "accept") {
        res.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            batch_id: parsed.batch_id,
            payload_sha256: createHash("sha256").update(body).digest("hex"),
          }),
        );
        return;
      }
      res.writeHead(next.status, next.headers);
      res.end(next.body);
    });
  });

  try {
    const root = await fs.mkdtemp(join(fixture, "quota-drop-"));
    const c = new Client({ origin: s.origin, stateRoot: root, tool: "ferriki", version: "1.0.0" });
    await c.setOptIn(true);
    assert.equal(
      await c.record("language.use", { language: "rust", source: "explicit" }),
      "counted",
    );
    assert.equal(
      await c.record("language.use", { language: "python", source: "explicit" }),
      "counted",
    );

    const dir = join(
      root,
      createHash("sha256").update(s.origin).digest("hex"),
      "ferriki",
      "node-events-v1",
    );
    const sFile = join(dir, "state.json");
    const qFile = join(dir, "queue.json");
    const today = Math.floor(Date.now() / 86_400_000);
    const yesterday = today - 1;

    // Rewrite queue.json so rust is on yesterday (count 3) and python is on today (count 2).
    const q = JSON.parse(await fs.readFile(qFile, "utf8"));
    const newOpen = {};
    for (const row of Object.values(q.open)) {
      const updated = {
        ...row,
        day: row.dimensions.language === "rust" ? yesterday : today,
        count: row.dimensions.language === "rust" ? 3 : 2,
      };
      const { count: _count, ...dims } = updated;
      const key = createHash("sha256").update(canonical(dims)).digest("hex");
      newOpen[key] = updated;
    }
    q.open = newOpen;
    await fs.writeFile(qFile, JSON.stringify(q), { mode: 0o600 });

    const lockGone = (p) =>
      fs.stat(p).then(
        () => false,
        (e) => e.code === "ENOENT",
      );
    const runOneAttempt = async (predicate) => {
      const prevLen = receivedBatches.length;
      assert.equal(await c.flushInBackground(), true);
      await eventually(async () => {
        if (receivedBatches.length <= prevLen) return false;
        if (!(await lockGone(join(dir, "network.lock")))) return false;
        if (!(await lockGone(`${sFile}.lock`))) return false;
        const saved = JSON.parse(await fs.readFile(sFile, "utf8"));
        return saved.job === null && predicate(saved);
      });
    };

    // 1..4: Ambiguous / retryable failures keep batch 1 (yesterday only) immutable.
    let day1BatchId;
    for (let expectedFailures = 1; expectedFailures <= 4; expectedFailures++) {
      await runOneAttempt((saved) => saved.failures === expectedFailures);
      const saved = JSON.parse(await fs.readFile(sFile, "utf8"));
      assert.equal(saved.batches.length, 1);
      assert.equal(saved.batches[0].day, yesterday);
      day1BatchId ??= saved.batches[0].id;
      assert.equal(saved.batches[0].id, day1BatchId);
      assert.equal(saved.dropped, 0);
      assert.equal(saved.failures, expectedFailures);
      assert.equal(receivedBatches.at(-1).rows.length, 1);
      assert.equal(receivedBatches.at(-1).rows[0].day, yesterday);
      saved.nextAttempt = 0;
      await fs.writeFile(sFile, JSON.stringify(saved));
    }

    // 5: Permanent 400 count_limit (no-store) drops batch 1, adds 3 to dropped, resets backoff.
    await runOneAttempt((saved) => saved.batches.length === 0 && saved.dropped === 3);
    const afterDrop = JSON.parse(await fs.readFile(sFile, "utf8"));
    assert.equal(afterDrop.batches.length, 0);
    assert.equal(afterDrop.dropped, 3);
    assert.equal(afterDrop.failures, 0);
    assert.equal(afterDrop.job, null);
    assert.equal(afterDrop.nextAttempt, 0);

    // 6: Next flush immediately seals today's row (count 2) and uploads cleanly without editing nextAttempt.
    await runOneAttempt((saved) => saved.batches.length === 0);
    const lastBatch = receivedBatches.at(-1);
    assert.equal(lastBatch.rows.length, 1);
    assert.equal(lastBatch.rows[0].day, today);
    assert.equal(lastBatch.rows[0].count, 2);

    const finalStatus = await c.status();
    assert.equal(finalStatus.queuedBatches, 0);
    assert.equal(finalStatus.openDimensions, 0);
    assert.equal(finalStatus.dropped, 3);
  } finally {
    await s.close();
  }
});

test("CliClient clamps future retry deadlines before skipping flush and preserves ordinary backoff", async () => {
  await installedFixture;
  const DAY = 86_400_000;
  let requests = 0;
  const s = await server((_req, res) => {
    requests++;
    res.writeHead(200, { "Cache-Control": "no-store" });
    res.end("{}");
  });

  const makeCli = (root) =>
    new CliClient({
      origin: s.origin,
      stateRoot: root,
      tool: "ardo",
      version: "1.0.0",
      invocation: {
        metric: "cli.invocation",
        categories: { build: { command: "build" } },
      },
    });
  const stateFileFor = (root) =>
    join(
      root,
      createHash("sha256").update(s.origin).digest("hex"),
      "ardo",
      "node-events-v1",
      "state.json",
    );

  try {
    // 1. Pending deletion + 30-day-future deadline -> repaired to ~24h, no worker launched.
    {
      const root = await fs.mkdtemp(join(fixture, "cli-clamp-del-"));
      const setup = makeCli(root);
      await setup.enableReporting({ consent: "informed" });
      await setup.reporting.delete();
      const sFile = stateFileFor(root);
      const saved = JSON.parse(await fs.readFile(sFile, "utf8"));
      saved.nextAttempt = Date.now() + 30 * DAY;
      await fs.writeFile(sFile, JSON.stringify(saved));

      const before = Date.now();
      const cli = makeCli(root);
      const rec = await cli.recordInvocation("build");
      assert.deepEqual(rec, { ok: true, value: "suppressed" });
      const done = await cli.complete();
      assert.deepEqual(done.reporting, { ok: true, value: false });

      const repaired = JSON.parse(await fs.readFile(sFile, "utf8"));
      assert.equal(repaired.deleting, true);
      assert.equal(repaired.job, null);
      assert.ok(repaired.nextAttempt <= before + DAY + 5_000);
      assert.ok(repaired.nextAttempt >= before + DAY - 5_000);
    }

    // 2. Queued usage + 30-day-future deadline -> repaired to ~24h, no worker launched.
    {
      const root = await fs.mkdtemp(join(fixture, "cli-clamp-usage-"));
      const setup = makeCli(root);
      await setup.enableReporting({ consent: "informed" });
      const sFile = stateFileFor(root);
      const saved = JSON.parse(await fs.readFile(sFile, "utf8"));
      saved.nextAttempt = Date.now() + 30 * DAY;
      await fs.writeFile(sFile, JSON.stringify(saved));

      const before = Date.now();
      const cli = makeCli(root);
      const rec = await cli.recordInvocation("build");
      assert.deepEqual(rec, { ok: true, value: "counted" });
      const done = await cli.complete();
      assert.deepEqual(done.reporting, { ok: true, value: false });

      const repaired = JSON.parse(await fs.readFile(sFile, "utf8"));
      assert.equal(repaired.job, null);
      assert.ok(repaired.nextAttempt <= before + DAY + 5_000);
      assert.ok(repaired.nextAttempt >= before + DAY - 5_000);
      assert.equal((await makeCli(root).status()).reporting.openDimensions, 1);
    }

    // 3. Ordinary backoff (+2h) -> deadline untouched, no worker launched.
    for (const pendingDeletion of [false, true]) {
      const root = await fs.mkdtemp(join(fixture, "cli-clamp-backoff-"));
      const setup = makeCli(root);
      await setup.enableReporting({ consent: "informed" });
      if (pendingDeletion) await setup.reporting.delete();
      const sFile = stateFileFor(root);
      const twoHours = Date.now() + 2 * 3_600_000;
      const saved = JSON.parse(await fs.readFile(sFile, "utf8"));
      saved.nextAttempt = twoHours;
      await fs.writeFile(sFile, JSON.stringify(saved));

      const cli = makeCli(root);
      await cli.recordInvocation("build");
      const done = await cli.complete();
      assert.deepEqual(done.reporting, { ok: true, value: false });

      const after = JSON.parse(await fs.readFile(sFile, "utf8"));
      assert.equal(after.nextAttempt, twoHours);
      assert.equal(after.job, null);
    }

    assert.equal(requests, 0);
  } finally {
    await s.close();
  }
});

test("a concurrent CliClient update check neither loses the invocation count nor its service statistics", async () => {
  const userAgents = [];
  const s = await server((req, res) => {
    userAgents.push(req.headers["user-agent"]);
    res.statusCode = 404;
    res.end();
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "cli-concurrent-check-"));
    const stateRoot = join(root, "reporting");
    await new CliClient(cliOptions(s.origin, stateRoot)).enableReporting({ consent: "informed" });
    const runs = 12;
    for (let run = 0; run < runs; run++) {
      const cli = new CliClient(
        cliOptions(s.origin, stateRoot, {
          updates: {
            cacheRoot: join(root, `cache-${run}`),
            distribution: "github",
            mode: "enabled",
          },
        }),
      );
      // The README pattern: start the check early, record, await the check.
      const check = cli.checkForUpdates();
      assert.deepEqual(await cli.recordInvocation("build"), { ok: true, value: "counted" });
      // The stub service answers 404, so the advisory result reports `HttpStatus`.
      assert.equal((await check).error?.code, "HttpStatus");
    }
    const reporting = new CliClient(cliOptions(s.origin, stateRoot)).reporting;
    const open = (await reporting.preview()).open;
    assert.equal(
      open.reduce((total, row) => total + row.count, 0),
      runs,
    );
    assert.equal(userAgents.length, runs);
    for (const userAgent of userAgents) assert.match(userAgent, /^Ardo\/1\.0\.0 \(/);

    // A saved disable still vetoes statistics when the check reuses the observation.
    await new CliClient(cliOptions(s.origin, stateRoot)).disableReporting();
    userAgents.length = 0;
    const cli = new CliClient(
      cliOptions(s.origin, stateRoot, {
        updates: {
          cacheRoot: join(root, "cache-disabled"),
          distribution: "github",
          mode: "enabled",
        },
      }),
    );
    const check = cli.checkForUpdates();
    assert.deepEqual(await cli.recordInvocation("build"), { ok: true, value: "suppressed" });
    await check;
    assert.deepEqual(userAgents, ["app-tracking-update-client"]);
  } finally {
    await s.close();
  }
});

test("CliClient settings methods resolve after the local change when synchronization or handoff fails", async () => {
  const root = await fs.mkdtemp(join(fixture, "cli-settings-best-effort-"));
  const origin = "http://127.0.0.1:1";
  const cli = new CliClient(cliOptions(origin, root));
  await cli.enableReporting({ consent: "informed" });

  // A transient failure while synchronizing withdrawals keeps them pending.
  const publicUsageStatus = cli.reporting.publicUsageStatus.bind(cli.reporting);
  let failures = 0;
  cli.reporting.publicUsageStatus = async () => {
    if (failures++ === 0) throw new TrackingError("Busy");
    return publicUsageStatus();
  };
  const withdrawn = await cli.withdrawReporting();
  assert.equal(withdrawn.reporting.decision, "declined");
  assert.ok(failures >= 1);
  let syncs = 0;
  cli.reporting.historyStatus = async () => ({ decision: "declined", pending: true });
  cli.reporting.syncHistoryPermission = async () => {
    syncs++;
    throw new TrackingError("Busy");
  };
  const disabled = await cli.disableReporting();
  assert.equal(syncs, 1);
  assert.equal(disabled.reporting.disabled, true);
  assert.equal(disabled.history.pending, true);

  // Offline, withdrawal synchronization is skipped entirely.
  const offline = new CliClient(cliOptions(origin, root, { policy: { offline: true } }));
  let offlineSyncs = 0;
  const countSync = async () => {
    offlineSyncs++;
    return false;
  };
  offline.reporting.syncHistoryPermission = countSync;
  offline.reporting.syncPublicUsagePermission = countSync;
  offline.reporting.syncProfileLinking = countSync;
  offline.reporting.historyStatus = async () => ({ decision: "declined", pending: true });
  assert.equal((await offline.disableReporting()).reporting.disabled, true);
  assert.equal(offlineSyncs, 0);

  // A failed worker handoff (for example under Node SEA) reports, not rejects.
  const deleting = new CliClient(cliOptions(origin, await fs.mkdtemp(join(fixture, "cli-sea-"))));
  await deleting.enableReporting({ consent: "informed" });
  deleting.reporting.flushInBackground = async () => {
    throw new TrackingError("Background");
  };
  const deletion = await deleting.deleteReporting();
  assert.equal(deletion.deletion, "pending");
  assert.equal(deletion.handedOff, false);
  assert.equal(deletion.handoffError.code, "Background");
  assert.equal(deletion.status.reporting.deletionPending, true);
  assert.equal((await deleting.status()).reporting.deletionPending, true);
});

test("CliClient under a veto discards unsent usage like Rust and flushes only a due deletion", async () => {
  const origin = "http://127.0.0.1:1";
  const vetoed = (stateRoot) =>
    new CliClient(cliOptions(origin, stateRoot, { policy: { doNotTrack: true } }));

  // Queued usage and nothing due: no handoff, and the veto discards unsent usage.
  const root = await fs.mkdtemp(join(fixture, "cli-veto-usage-"));
  const setup = new CliClient(cliOptions(origin, root));
  await setup.enableReporting({ consent: "informed" });
  assert.deepEqual(await setup.recordInvocation("build"), { ok: true, value: "counted" });
  const cli = vetoed(root);
  let flushes = 0;
  cli.reporting.flushInBackground = async () => {
    flushes++;
    return true;
  };
  assert.deepEqual(await cli.recordInvocation("build"), { ok: true, value: "suppressed" });
  assert.deepEqual((await cli.complete()).reporting, { ok: true, value: false });
  assert.equal(flushes, 0);
  const preview = await new CliClient(cliOptions(origin, root)).reporting.preview();
  assert.deepEqual(preview.open, []);

  // A due pending deletion is still handed off under the veto.
  const deletingRoot = await fs.mkdtemp(join(fixture, "cli-veto-deletion-"));
  const deleting = new CliClient(cliOptions(origin, deletingRoot));
  await deleting.enableReporting({ consent: "informed" });
  await deleting.reporting.delete();
  const due = vetoed(deletingRoot);
  due.reporting.flushInBackground = async () => {
    flushes++;
    return true;
  };
  assert.deepEqual(await due.recordInvocation("build"), { ok: true, value: "suppressed" });
  assert.deepEqual((await due.complete()).reporting, { ok: true, value: true });
  assert.equal(flushes, 1);
});

test("a lock directory left with a future mtime by a clock rollback is stale", async () => {
  const origin = "http://127.0.0.1:1";
  const root = await fs.mkdtemp(join(fixture, "future-lock-"));
  const c = new Client({
    origin,
    stateRoot: root,
    tool: "ferriki",
    version: "1.2.3",
    interaction: "never",
  });
  await c.setOptIn(true);
  const held = `${stateFile(root, origin)}.lock`;
  await fs.mkdir(held);
  try {
    // Recently renewed by a live holder: still busy.
    await assert.rejects(c.status(), { code: "Busy" });
    // Renewed just before the clock moved back by an hour.
    const future = new Date(Date.now() + 60 * 60 * 1000);
    await fs.utimes(held, future, future);
    assert.equal((await c.status()).optIn, true);
  } finally {
    await fs.rm(held, { recursive: true, force: true });
  }
});

test("a CliClient update check cannot deadlock with a project callback that awaits it", async () => {
  const userAgents = [];
  const s = await server((req, res) => {
    userAgents.push(req.headers["user-agent"]);
    res.statusCode = 404;
    res.end();
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "cli-check-deadlock-"));
    const stateRoot = join(root, "reporting");
    await new CliClient(cliOptions(s.origin, stateRoot)).enableReporting({ consent: "informed" });
    let check;
    const cli = new CliClient(
      cliOptions(s.origin, stateRoot, {
        updates: { cacheRoot: join(root, "cache"), distribution: "github", mode: "enabled" },
        // The host's callback waits for the update check that waits for recording.
        projectContext: async () => {
          await check;
          return { origin: null };
        },
      }),
    );
    check = cli.checkForUpdates();
    const recorded = cli.recordInvocation("build");
    let timer;
    const settled = await Promise.race([
      Promise.all([check, recorded]).then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), 10_000);
      }),
    ]);
    clearTimeout(timer);
    assert.equal(settled, true);
    assert.deepEqual(await recorded, { ok: true, value: "counted" });
    // The gate could not decide in time, so the request failed closed.
    assert.deepEqual(userAgents, ["app-tracking-update-client"]);
    await cli.complete();
  } finally {
    await s.close();
  }
});

test("a CliClient invocation started during the update-check probe still counts", async () => {
  const s = await server((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const fsp = require("node:fs/promises");
  const mkdir = fsp.mkdir;
  try {
    const root = await fs.mkdtemp(join(fixture, "cli-probe-order-"));
    const stateRoot = join(root, "reporting");
    await new CliClient(cliOptions(s.origin, stateRoot)).enableReporting({ consent: "informed" });
    const cli = new CliClient(
      cliOptions(s.origin, stateRoot, {
        updates: { cacheRoot: join(root, "cache"), distribution: "github", mode: "enabled" },
      }),
    );
    // Start recording exactly while the probe holds the reporting state lock.
    let recorded;
    fsp.mkdir = async function (path, ...rest) {
      const result = await mkdir.call(this, path, ...rest);
      if (!recorded && String(path).endsWith("state.json.lock"))
        recorded = cli.recordInvocation("build");
      return result;
    };
    const check = cli.checkForUpdates();
    await check;
    assert.ok(recorded, "the due check probed reporting state");
    assert.deepEqual(await recorded, { ok: true, value: "counted" });
  } finally {
    fsp.mkdir = mkdir;
    await s.close();
  }
});

test("a future-dated lock is reclaimed only after it stops being renewed", async () => {
  const origin = "http://127.0.0.1:1";
  const root = await fs.mkdtemp(join(fixture, "future-live-lock-"));
  const c = new Client({
    origin,
    stateRoot: root,
    tool: "ferriki",
    version: "1.2.3",
    interaction: "never",
  });
  await c.setOptIn(true);
  const held = `${stateFile(root, origin)}.lock`;
  await fs.mkdir(held);
  try {
    // A live holder renews with the corrected clock while a contender watches.
    const future = new Date(Date.now() + 60 * 60 * 1000);
    await fs.utimes(held, future, future);
    const renew = setTimeout(() => {
      const now = new Date();
      fs.utimes(held, now, now).catch(() => {});
    }, 1_000);
    try {
      await assert.rejects(c.status(), { code: "Busy" });
    } finally {
      clearTimeout(renew);
    }
    await fs.access(held);
  } finally {
    await fs.rm(held, { recursive: true, force: true });
  }
});

test("a due update check after a settings change never reuses the earlier observation", async () => {
  const requests = [];
  const s = await server((req, res) => {
    requests.push({ userAgent: req.headers["user-agent"], dnt: req.headers.dnt });
    res.statusCode = 404;
    res.end();
  });
  try {
    const root = await fs.mkdtemp(join(fixture, "cli-stale-observation-"));
    const stateRoot = join(root, "reporting");
    await new CliClient(cliOptions(s.origin, stateRoot)).enableReporting({ consent: "informed" });
    const cli = new CliClient(
      cliOptions(s.origin, stateRoot, {
        updates: { cacheRoot: join(root, "cache"), distribution: "github", mode: "enabled" },
      }),
    );
    assert.deepEqual(await cli.recordInvocation("build"), { ok: true, value: "counted" });
    const disabling = cli.disableReporting();
    const check = cli.checkForUpdates();
    await disabling;
    await check;
    assert.deepEqual(requests, [{ userAgent: "app-tracking-update-client", dnt: "1" }]);

    // A recording still pending when the change is requested cannot store its
    // earlier status afterward.
    await new CliClient(cliOptions(s.origin, stateRoot)).enableReporting({ consent: "informed" });
    requests.length = 0;
    const pending = new CliClient(
      cliOptions(s.origin, stateRoot, {
        updates: {
          cacheRoot: join(root, "cache-pending"),
          distribution: "github",
          mode: "enabled",
        },
      }),
    );
    const recording = pending.recordInvocation("build");
    const disablingPending = pending.disableReporting();
    const pendingCheck = pending.checkForUpdates();
    await Promise.all([recording, disablingPending, pendingCheck]);
    assert.deepEqual(requests, [{ userAgent: "app-tracking-update-client", dnt: "1" }]);
  } finally {
    await s.close();
  }
});

test("two contenders cannot both reclaim one abandoned future-dated lock", async () => {
  const origin = "http://127.0.0.1:1";
  const root = await fs.mkdtemp(join(fixture, "future-lock-race-"));
  const options = (projectContext) => ({
    origin,
    stateRoot: root,
    tool: "ardo",
    version: "1.0.0",
    interaction: "never",
    projectContext,
  });
  await new Client(options()).setOptIn(true);
  const held = join(
    root,
    createHash("sha256").update(origin).digest("hex"),
    "ardo",
    "node-events-v1",
    "state.json.lock",
  );
  await fs.mkdir(held);
  const future = new Date(Date.now() + 60 * 60 * 1000);
  await fs.utimes(held, future, future);
  const fsp = require("node:fs/promises");
  const rename = fsp.rename;
  // Let both contenders finish observing before either claims the lock.
  let claims = 0;
  fsp.rename = async function (from, to, ...rest) {
    if (String(to).endsWith(".stale")) await delay(++claims === 1 ? 300 : 900);
    return rename.call(this, from, to, ...rest);
  };
  let inside = 0;
  let overlapped = false;
  const holder = async () => {
    if (++inside > 1) overlapped = true;
    await delay(1_500);
    inside--;
    return { origin: null };
  };
  try {
    const results = await Promise.allSettled(
      [new Client(options(holder)), new Client(options(holder))].map((c) =>
        c.record("cli.invocation", { command: "build" }),
      ),
    );
    assert.equal(overlapped, false);
    assert.ok(results.some((r) => r.status === "fulfilled" && r.value === "counted"));
    for (const r of results) if (r.status === "rejected") assert.equal(r.reason.code, "Busy");
  } finally {
    fsp.rename = rename;
    await fs.rm(held, { recursive: true, force: true });
  }
});

test("cancelling an update check stops waiting on a future-dated cache lock", async () => {
  const root = await fs.mkdtemp(join(fixture, "future-cache-lock-"));
  const origin = "http://127.0.0.1:1";
  await fs.mkdir(join(root, "node-updates-v1"), { recursive: true, mode: 0o700 });
  const held = `${updatePath(root)}.lock`;
  await fs.mkdir(held);
  const future = new Date(Date.now() + 60 * 60 * 1000);
  await fs.utimes(held, future, future);
  try {
    const started = performance.now();
    await assert.rejects(
      new UpdateClient(updateOptions(origin, root)).check("enabled", {
        signal: AbortSignal.timeout(150),
      }),
      { code: "Cancelled" },
    );
    assert.ok(performance.now() - started < 3_000);
  } finally {
    await fs.rm(held, { recursive: true, force: true });
  }
});

test("a vetoed CliClient invocation does not wait for the state lock", async () => {
  const origin = "http://127.0.0.1:1";
  const root = await fs.mkdtemp(join(fixture, "cli-veto-nowait-"));
  await new CliClient(cliOptions(origin, root)).enableReporting({ consent: "informed" });
  const held = join(
    root,
    createHash("sha256").update(origin).digest("hex"),
    "ardo",
    "node-events-v1",
    "state.json.lock",
  );
  await fs.mkdir(held);
  try {
    const cli = new CliClient(cliOptions(origin, root, { policy: { doNotTrack: true } }));
    const result = await cli.recordInvocation("build");
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "Busy");
  } finally {
    await fs.rm(held, { recursive: true, force: true });
  }
});

test("three contenders on one expired lock never hold it at the same time", async () => {
  const origin = "http://127.0.0.1:1";
  const root = await fs.mkdtemp(join(fixture, "expired-lock-race-"));
  const options = (projectContext) => ({
    origin,
    stateRoot: root,
    tool: "ardo",
    version: "1.0.0",
    interaction: "never",
    projectContext,
  });
  await new Client(options()).setOptIn(true);
  const held = join(
    root,
    createHash("sha256").update(origin).digest("hex"),
    "ardo",
    "node-events-v1",
    "state.json.lock",
  );
  await fs.mkdir(held);
  const past = new Date(Date.now() - 60 * 60 * 1000);
  await fs.utimes(held, past, past);
  const fsp = require("node:fs/promises");
  const rename = fsp.rename;
  // The first claim lands at once; a slower second claim then hits the
  // winner's fresh lock, and a third contender arrives while that claim is
  // being handed back.
  let claims = 0;
  fsp.rename = async function (from, to, ...rest) {
    if (String(to).endsWith(".stale") && ++claims === 2) await delay(400);
    if (String(from).endsWith(".stale")) await delay(400);
    return rename.call(this, from, to, ...rest);
  };
  let inside = 0;
  let overlapped = false;
  const holder = async () => {
    if (++inside > 1) overlapped = true;
    await delay(1_500);
    inside--;
    return { origin: null };
  };
  try {
    const clients = [0, 1, 2].map(() => new Client(options(holder)));
    const results = await Promise.allSettled(
      clients.map(async (c, index) => {
        if (index === 2) await delay(600);
        return c.record("cli.invocation", { command: "build" });
      }),
    );
    assert.equal(overlapped, false);
    assert.ok(results.some((r) => r.status === "fulfilled" && r.value === "counted"));
    for (const r of results) if (r.status === "rejected") assert.equal(r.reason.code, "Busy");
  } finally {
    fsp.rename = rename;
    await fs.rm(held, { recursive: true, force: true });
  }
});

async function servicesDialog(config, input, settings = false) {
  const script = `
    Object.defineProperty(process.stdin,"isTTY",{value:true});
    Object.defineProperty(process.stderr,"isTTY",{value:true});
    const sdk = require(process.argv[1]);
    const config = JSON.parse(process.argv[2]);
    const action = ${settings} ? sdk.runTelemetryCommand(config,["services"]) : sdk.offerHostedOptInReminder(config);
    action.then(result => console.log(result.output ?? result));
  `;
  const child = bound(spawn(process.execPath, ["-e", script, installed, JSON.stringify(config)]));
  let output = "",
    prompt = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (prompt += chunk));
  child.stdin.end(input);
  const [code] = await once(child, "close");
  assert.equal(code, 0, prompt);
  return { output: output.trim(), prompt };
}

test("online services share dialog cases, persist per tool and discard incomplete choices", async () => {
  const { runTelemetryCommand } = require(installed);
  for (const { input, expected } of require("../../../contracts/online-services.json").cases) {
    const stateRoot = await fs.mkdtemp(join(fixture, "online-"));
    const config = {
      tool: "ardo",
      version: "1.0.0",
      origin: "http://127.0.0.1:1",
      purpose: "Improve Ardo.",
      commandName: "ardo telemetry",
      onlineServices: true,
      stateRoot,
      sharedProfileRoot: join(stateRoot, "profiles"),
    };
    const { output, prompt } = await servicesDialog(config, input);
    assert.match(prompt, /ardo telemetry services/);
    const status = JSON.parse((await runTelemetryCommand(config, ["status", "--json"])).output);
    const saved = status.usage.online_services;
    if (!expected) {
      assert.equal(output, "unavailable");
      assert.equal(saved, undefined);
      assert.equal(status.usage.decision, "undecided");
      assert.equal(status.service_statistics_allowed, false);
      continue;
    }
    assert.deepEqual(
      [
        saved.updates,
        saved.downloads,
        saved.statistics,
        saved.repository_device,
        status.usage.opt_in,
      ],
      expected,
    );
    assert.equal(status.service_statistics_allowed, expected[2]);
    assert.equal(status.repository_device_statistics_allowed, expected[3]);
    const inCi = require(installed).serviceStatisticsPolicy({
      env: { CI: "1" },
      personalStatus: await new Client(config).status(),
    });
    assert.equal(inCi.repositoryDeviceStatisticsAllowed, false);
    assert.equal(output, expected[4] ? "granted" : "declined");
    for (const scope of ["history", "publication", "profile"])
      assert.notEqual(status[scope].decision, "granted");
    assert.equal((await servicesDialog(config, "")).prompt, "");
  }
});

test("online services gate managed downloads, cached notices and lazy Git lookup independently", async () => {
  const { runTelemetryCommand } = require(installed);
  const requests = [];
  const s = await server((req, res) => {
    requests.push(req.headers);
    if (req.url === "/resource") return res.end(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(freshRelease()));
  });
  try {
    const stateRoot = await fs.mkdtemp(join(fixture, "online-network-"));
    const config = cliOptions(s.origin, stateRoot, {
      onlineServices: true,
      purpose: "Improve Ardo.",
      commandName: "ardo telemetry",
      sharedProfileRoot: join(stateRoot, "profiles"),
      updates: { cacheRoot: join(stateRoot, "cache"), distribution: "github", mode: "enabled" },
    });
    const cli = new CliClient(config);
    let lookups = 0;
    const repositoryOrigin = () => {
      lookups++;
      return null;
    };
    await cli.enableReporting({ consent: "informed" });
    assert.equal(await cli.updates.check("enabled", { repositoryOrigin }), undefined);
    await assert.rejects(cli.reporting.download(resource(s.origin)), { code: "Offline" });
    await assert.rejects(runTelemetryCommand(config, ["services", "--accept"]), { code: "Usage" });
    await assert.rejects(runTelemetryCommand(config, ["services", "--json"]), { code: "Usage" });
    assert.equal((await runTelemetryCommand(config, ["services", "--dry-run"])).json.dryRun, true);
    assert.equal(requests.length, 0);
    const customized = await servicesDialog(config, "c\ny\ny\nn\nn\n", true);
    assert.match(customized.output, /update notices true, managed downloads true/);
    await cli.checkForUpdates({ repositoryOrigin });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].dnt, "1");
    assert.equal(requests[0]["user-agent"], "app-tracking-update-client");
    assert.equal(lookups, 0);
    const download = await cli.reporting.download(resource(s.origin));
    await download.close();
    assert.equal(requests.length, 2);
    await servicesDialog(config, "y\n", true);
    const enabled = new CliClient({
      ...config,
      updates: { ...config.updates, cacheRoot: join(stateRoot, "next") },
    });
    await enabled.checkForUpdates({ repositoryOrigin });
    assert.equal(lookups, 1);
    assert.equal(requests.length, 3);
    await servicesDialog(config, "n\n", true);
    assert.equal(await enabled.updates.check("enabled", { repositoryOrigin }), undefined);
    await assert.rejects(enabled.reporting.download(resource(s.origin)), { code: "Offline" });
    assert.equal(requests.length, 3);
  } finally {
    await s.close();
  }
});
