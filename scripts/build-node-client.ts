import { spawnSync } from "node:child_process";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const directory = join(root, "packages/node-client");
const dist = join(directory, "dist");
await mkdir(join(dist, "types"), { recursive: true });
const cjsResult = await build({
  entryPoints: [join(directory, "src/index.ts")],
  outfile: join(dist, "index.cjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  define: { __WORKER_PATH__: "__appWorkerPath" },
  banner: {
    js: "const __appWorkerPath = require('node:path').join(__dirname, 'worker.cjs');",
  },
  metafile: true,
});
const builtins = ["fs", "path", "assert", "util", "os", "events", "stream", "constants", "net"];
if (
  Object.values(cjsResult.metafile.outputs).some((output) =>
    output.imports.some((item) => !item.path.startsWith("node:") && !builtins.includes(item.path)),
  )
)
  throw new Error("Node client contains a non-built-in runtime dependency");

// Emit a thin ESM wrapper over index.cjs so dual CJS/ESM consumers share the
// exact same error classes and in-process registries without a dual-package hazard.
const requireCjs = createRequire(import.meta.url);
const cjsExports = Object.keys(requireCjs(join(dist, "index.cjs")) as Record<string, unknown>)
  .filter((name) => name !== "default" && name !== "__esModule")
  .sort();
const esmWrapper = [
  'import cjs from "./index.cjs";',
  `export const {\n${cjsExports.map((name) => `  ${name},`).join("\n")}\n} = cjs;`,
  "export default cjs;",
  "",
].join("\n");
await writeFile(join(dist, "index.mjs"), esmWrapper);
await build({
  entryPoints: [join(directory, "src/worker.ts")],
  outfile: join(dist, "worker.cjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  define: { __WORKER_PATH__: "''" },
});
// Consumer tests use the real receiver contract without native TypeScript support.
// Keep this fixture outside the published package.
await build({
  entryPoints: [join(root, "test/fixtures/node-event-validator.ts")],
  outfile: join(root, "dist/node-client-test/event-validator.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
});
await build({
  entryPoints: [join(root, "test/fixtures/node-update-contract.ts")],
  outfile: join(root, "dist/node-client-test/update-contract.mjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
});
const declarations = spawnSync(
  process.execPath,
  [
    join(root, "node_modules/typescript/bin/tsc"),
    "-p",
    join(directory, "tsconfig.json"),
    "--stripInternal",
  ],
  { cwd: root, stdio: "inherit" },
);
if (declarations.status !== 0) throw new Error("Node client declaration build failed");
for (const name of [
  "index",
  "client",
  "types",
  "download",
  "permissions",
  "context",
  "policy",
  "update",
  "update-contract",
  "cli",
  "telemetry-command",
])
  await copyFile(
    join(dist, "declarations/packages/node-client/src", `${name}.d.ts`),
    join(dist, "types", `${name}.d.ts`),
  );
await rm(join(dist, "declarations"), { recursive: true });
for (const license of ["LICENSE-MIT", "LICENSE-APACHE"])
  await copyFile(join(root, license), join(directory, license));
const notices =
  "# Bundled JavaScript dependency notices\n\nThis package bundles no third-party runtime dependencies; it uses only Node.js built-in modules.\n";
await writeFile(join(directory, "THIRD_PARTY_NOTICES.md"), notices);
