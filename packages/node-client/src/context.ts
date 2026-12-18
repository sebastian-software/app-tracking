import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import * as os from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import type { ProjectContext } from "./types.ts";

const MAX_URL_BYTES = 8_192;
const MAX_GIT_CONFIG_OUTPUT_BYTES = MAX_URL_BYTES + 512;
const MAX_PACKAGE_BYTES = 1_048_576;
const MAX_POINTER_BYTES = 4_096;
const MAX_PROJECT_CACHE_BYTES = 64 * 1024;
const MAX_PROJECT_CACHE_ENTRIES = 64;
const PROJECT_CACHE_TTL_MS = 86_400_000;
const PROJECT_CACHE_FILE = "project-cache.json";
const GIT_ORIGIN_BUDGET_MS = 200;

// Forward only the minimal process-execution environment. Clearing HOME and
// ambient Git/XDG variables prevents global config leakage and avoids a macOS
// per-HOME Git shim initialization pause when callers isolate HOME.
function scrubbedGitEnv(): NodeJS.ProcessEnv {
  const allowed =
    process.platform === "win32"
      ? new Set(["path", "systemroot", "windir", "comspec", "pathext"])
      : new Set(["path"]);
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && allowed.has(key.toLowerCase())) {
      env[key] = value;
    }
  }
  return env;
}

// On Windows, libuv searches the child's working directory before PATH, so a
// `git.exe` planted in an inspected repository would run instead of Git. Git
// therefore starts from a system directory and addresses the repository with -C.
function neutralGitDirectory(): string {
  if (process.platform !== "win32") return "/";
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  return systemRoot && /^[A-Za-z]:\\/.test(systemRoot) ? systemRoot : dirname(process.execPath);
}

function runGitConfig(
  directory: string,
  args: string[],
  deadlineMs: number,
): Promise<
  { ok: boolean; code: number | string | null; stdout: Buffer; stderr: Buffer } | undefined
> {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", resolvePath(directory), ...args],
      {
        cwd: neutralGitDirectory(),
        env: scrubbedGitEnv(),
        timeout: remaining,
        maxBuffer: MAX_GIT_CONFIG_OUTPUT_BYTES + 2,
        killSignal: "SIGKILL",
        encoding: "buffer",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            code: (error as NodeJS.ErrnoException & { code?: number | string }).code ?? null,
            stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0),
            stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.alloc(0),
          });
          return;
        }
        resolve({ ok: true, code: 0, stdout, stderr });
      },
    );
  });
}

async function readOriginScope(
  directory: string,
  scopeFlag: "--local" | "--worktree",
  deadlineMs: number,
): Promise<ProjectContext["origin"]> {
  const result = await runGitConfig(
    directory,
    ["config", scopeFlag, "--no-includes", "--null", "--get-all", "remote.origin.url"],
    deadlineMs,
  );
  if (!result) return undefined;
  if (!result.ok) {
    return result.code === 1 && result.stdout.length === 0 && result.stderr.length === 0
      ? null
      : undefined;
  }
  if (result.stdout.length <= 1 || result.stdout.indexOf(0) !== result.stdout.length - 1) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      result.stdout.subarray(0, -1),
    );
  } catch {
    return undefined;
  }
}

function parseGitBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return true;
  const trimmed = raw.trim();
  if (trimmed === "") return false;
  const lower = trimmed.toLowerCase();
  if (lower === "true" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "no" || lower === "off") return false;
  const match = /^([+-]?\d+)[kmg]?$/.exec(lower);
  if (!match) return undefined;
  return BigInt(match[1]) !== 0n;
}

async function readLocalConfig(
  directory: string,
  deadlineMs: number,
): Promise<{ worktreeEnabled: boolean; local: ProjectContext["origin"] } | undefined> {
  const result = await runGitConfig(
    directory,
    [
      "config",
      "--local",
      "--no-includes",
      "--null",
      "--get-regexp",
      "^(extensions\\.worktreeconfig|remote\\.origin\\.url)$",
    ],
    deadlineMs,
  );
  if (!result) return undefined;
  if (!result.ok) {
    return result.code === 1 && result.stdout.length === 0 && result.stderr.length === 0
      ? { worktreeEnabled: false, local: null }
      : undefined;
  }
  if (result.stdout.length === 0 || result.stdout[result.stdout.length - 1] !== 0) {
    return undefined;
  }
  const body = result.stdout.subarray(0, -1);
  let worktreeEnabled = false;
  let origin: string | null | undefined = null;
  let originCount = 0;
  let start = 0;
  while (start <= body.length) {
    let end = body.indexOf(0, start);
    if (end < 0) end = body.length;
    const entry = body.subarray(start, end);
    start = end + 1;
    const nl = entry.indexOf(10);
    const keyBuf = nl >= 0 ? entry.subarray(0, nl) : entry;
    const valueBuf = nl >= 0 ? entry.subarray(nl + 1) : undefined;
    let key: string;
    try {
      key = new TextDecoder("utf-8", { fatal: true }).decode(keyBuf);
    } catch {
      return undefined;
    }
    if (key === "extensions.worktreeconfig") {
      let value: string | undefined;
      if (valueBuf !== undefined) {
        try {
          value = new TextDecoder("utf-8", { fatal: true }).decode(valueBuf);
        } catch {
          return undefined;
        }
      }
      const parsed = parseGitBool(value);
      if (parsed === undefined) return undefined;
      worktreeEnabled = parsed;
    } else if (key === "remote.origin.url") {
      originCount++;
      if (originCount > 1) {
        origin = undefined;
        continue;
      }
      if (!valueBuf || valueBuf.length === 0 || valueBuf.length > MAX_URL_BYTES) return undefined;
      try {
        origin = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(valueBuf);
      } catch {
        return undefined;
      }
    }
  }
  return { worktreeEnabled, local: origin };
}

/** Read one raw local Git origin inside the consent-gated project callback.
 *  Respects `extensions.worktreeConfig` without applying config includes or URL rewrites. */
export async function gitOrigin(directory: string): Promise<ProjectContext["origin"]> {
  const deadlineMs = Date.now() + GIT_ORIGIN_BUDGET_MS;
  const parsed = await readLocalConfig(directory, deadlineMs);
  if (!parsed) return undefined;
  const { worktreeEnabled, local } = parsed;
  if (local === undefined) return undefined;
  if (!worktreeEnabled) return local;
  const worktree = await readOriginScope(directory, "--worktree", deadlineMs);
  if (worktree === undefined) return undefined;
  if (local === null && worktree === null) return null;
  if (local === null) return worktree;
  if (worktree === null) return local;
  return local === worktree ? worktree : undefined;
}

async function findGitRoot(directory: string): Promise<string | null | undefined> {
  let current = directory;
  for (;;) {
    try {
      await lstat(join(current, ".git"));
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function readBoundedPackageJson(path: string): Promise<string | undefined> {
  let file;
  try {
    const meta = await lstat(path);
    if (meta.isSymbolicLink() || !meta.isFile() || meta.size > MAX_PACKAGE_BYTES) return undefined;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    file = await open(path, flags);
    const actual = await file.stat();
    if (!actual.isFile() || actual.size > MAX_PACKAGE_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_PACKAGE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const part = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!part.bytesRead) break;
      offset += part.bytesRead;
    }
    if (offset > MAX_PACKAGE_BYTES) return undefined;
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
  } catch {
    return undefined;
  } finally {
    await file?.close();
  }
}

async function findPackageJson(
  directory: string,
  stopAt: string | null,
): Promise<string | undefined> {
  let current = directory;
  for (;;) {
    const candidate = join(current, "package.json");
    try {
      const meta = await lstat(candidate);
      return !meta.isSymbolicLink() && meta.isFile()
        ? await readBoundedPackageJson(candidate)
        : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    if (stopAt !== null && current === stopAt) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Walk ancestors for `.git` and read one worktree-safe raw origin.
 *  Returns `null` when no `.git` ancestor exists or origin is absent,
 *  and `undefined` on lookup failure or ambiguity. */
export async function discoverGitOrigin(directory: string): Promise<ProjectContext["origin"]> {
  const root = await findGitRoot(directory);
  if (root === undefined) return undefined;
  if (root === null) return null;
  return gitOrigin(root);
}

/** Discover Git origin and bounded, non-symlink `package.json` fallback for `directory`. */
export async function discoverRepositoryContext(directory: string): Promise<ProjectContext> {
  const root = await findGitRoot(directory);
  if (root === undefined) return { origin: undefined };
  const origin = root === null ? null : await gitOrigin(root);
  if (origin !== null) return { origin };
  const packageJson = await findPackageJson(directory, root);
  return { origin: null, ...(packageJson === undefined ? {} : { packageJson }) };
}

interface ProjectCacheEntry {
  fingerprint: string;
  project_id: string | null;
  checked_at: number;
}
interface ProjectCacheFile {
  schema_version: 1;
  salt: string;
  entries: Record<string, ProjectCacheEntry>;
}
const hex64 = /^[a-f0-9]{64}$/;

async function readSmallPointer(path: string): Promise<string | undefined> {
  let file;
  try {
    const meta = await lstat(path);
    if (meta.isSymbolicLink() || !meta.isFile() || meta.size > MAX_POINTER_BYTES) return undefined;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    file = await open(path, flags);
    const actual = await file.stat();
    if (!actual.isFile() || actual.size > MAX_POINTER_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_POINTER_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_POINTER_BYTES) return undefined;
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await file?.close();
  }
}

async function resolveGitDirs(
  repoRoot: string,
): Promise<{ gitdir: string; commondir: string } | undefined> {
  const dotGit = join(repoRoot, ".git");
  let meta;
  try {
    meta = await lstat(dotGit);
  } catch {
    return undefined;
  }
  let gitdir: string;
  if (meta.isDirectory()) {
    gitdir = dotGit;
  } else if (meta.isFile()) {
    const text = await readSmallPointer(dotGit);
    const firstLine = text?.split(/\r?\n/, 1)[0];
    if (!firstLine || !firstLine.startsWith("gitdir:")) return undefined;
    const raw = firstLine.slice("gitdir:".length).trim();
    if (!raw) return undefined;
    gitdir = isAbsolute(raw) ? raw : join(repoRoot, raw);
  } else {
    return undefined;
  }
  const commondirFile = join(gitdir, "commondir");
  let commondir = gitdir;
  try {
    const cm = await lstat(commondirFile);
    if (!cm.isFile()) return undefined;
    const text = await readSmallPointer(commondirFile);
    const raw = text?.split(/\r?\n/, 1)[0]?.trim();
    if (!raw) return undefined;
    commondir = isAbsolute(raw) ? raw : join(gitdir, raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  return { gitdir, commondir };
}

async function findNearestPackagePath(
  directory: string,
  stopAt: string | null,
): Promise<string | undefined> {
  let current = directory;
  for (;;) {
    const candidate = join(current, "package.json");
    try {
      await lstat(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    if (stopAt !== null && current === stopAt) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function hashMetadata(
  hasher: ReturnType<typeof createHash>,
  tag: string,
  path: string,
): Promise<void> {
  hasher.update(tag);
  try {
    const meta = await lstat(path, { bigint: true });
    hasher.update(
      `1:${meta.isFile() ? 1 : 0}:${meta.isDirectory() ? 1 : 0}:${meta.isSymbolicLink() ? 1 : 0}:${meta.size}:${meta.mtimeNs}:${meta.dev}:${meta.ino}:${meta.uid}:${meta.mode}\0`,
    );
  } catch (error) {
    hasher.update((error as NodeJS.ErrnoException).code === "ENOENT" ? "0\0" : "2\0");
  }
}

async function isPrivateRegular(path: string): Promise<boolean | undefined> {
  try {
    const meta = await lstat(path);
    if (!meta.isFile() || meta.isSymbolicLink()) return undefined;
    if (process.platform !== "win32" && (meta.mode & 0o077) !== 0) return undefined;
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined;
  }
}

async function loadProjectCache(cacheDir: string): Promise<ProjectCacheFile | undefined> {
  const path = join(cacheDir, PROJECT_CACHE_FILE);
  if ((await isPrivateRegular(path)) !== true) return undefined;
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_PROJECT_CACHE_BYTES) return undefined;
    const parsed = JSON.parse(await file.readFile("utf8")) as Partial<ProjectCacheFile>;
    if (
      parsed.schema_version !== 1 ||
      typeof parsed.salt !== "string" ||
      !hex64.test(parsed.salt) ||
      !parsed.entries ||
      typeof parsed.entries !== "object" ||
      Array.isArray(parsed.entries)
    )
      return undefined;
    return parsed as ProjectCacheFile;
  } catch {
    return undefined;
  } finally {
    await file?.close();
  }
}

async function saveProjectCache(cacheDir: string, cache: ProjectCacheFile): Promise<void> {
  const keys = Object.keys(cache.entries);
  if (keys.length > MAX_PROJECT_CACHE_ENTRIES) {
    keys.sort((a, b) => (cache.entries[a]?.checked_at ?? 0) - (cache.entries[b]?.checked_at ?? 0));
    for (const old of keys.slice(0, keys.length - MAX_PROJECT_CACHE_ENTRIES)) {
      delete cache.entries[old];
    }
  }
  const body = JSON.stringify(cache);
  if (Buffer.byteLength(body) > MAX_PROJECT_CACHE_BYTES) return;
  const target = join(cacheDir, PROJECT_CACHE_FILE);
  if ((await isPrivateRegular(target)) === undefined) return;
  const temp = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  let file;
  try {
    file = await open(temp, "wx", 0o600);
    await file.writeFile(body);
    await file.close();
    file = undefined;
    await rename(temp, target);
  } catch {
    /* Advisory cache write failure never breaks reporting. */
  } finally {
    await file?.close();
    await rm(temp, { force: true }).catch(() => {});
  }
}

/** Resolve project identity for `directory` using a private, stat-validated cache
 *  of hashed project IDs in `cacheDir`. Call only after effective opt-in consent. */
export async function cachedProjectIdentity(
  cacheDir: string,
  directory: string,
): Promise<string | undefined> {
  const gitRoot = await findGitRoot(directory);
  if (gitRoot === undefined) return projectIdentity(await discoverRepositoryContext(directory));
  const pkgPath = await findNearestPackagePath(directory, gitRoot);
  if (gitRoot === null && pkgPath === undefined) return undefined;

  const hasher = createHash("sha256");
  hasher.update("project-cache-v1\0");
  let keyMaterial: string;
  if (gitRoot !== null) {
    await hashMetadata(hasher, "dotgit", join(gitRoot, ".git"));
    const dirs = await resolveGitDirs(gitRoot);
    if (!dirs) return projectIdentity(await discoverRepositoryContext(directory));
    await hashMetadata(hasher, "gitdir", dirs.gitdir);
    await hashMetadata(hasher, "commondir", dirs.commondir);
    await hashMetadata(hasher, "config", join(dirs.commondir, "config"));
    await hashMetadata(hasher, "worktree_config", join(dirs.gitdir, "config.worktree"));
    if (pkgPath !== undefined) {
      await hashMetadata(hasher, "pkg", pkgPath);
      hasher.update(pkgPath);
    } else {
      hasher.update("nopkg");
    }
    keyMaterial = `${dirs.gitdir}\0${pkgPath ?? ""}`;
  } else {
    await hashMetadata(hasher, "pkgonly", pkgPath!);
    keyMaterial = pkgPath!;
  }
  const fingerprint = hasher.digest("hex");
  const at = Date.now();
  const loaded = await loadProjectCache(cacheDir);
  if (loaded) {
    const key = hash(`${loaded.salt}\0${keyMaterial}`);
    const entry = loaded.entries[key];
    if (
      entry &&
      entry.fingerprint === fingerprint &&
      at >= entry.checked_at &&
      at - entry.checked_at < PROJECT_CACHE_TTL_MS
    ) {
      return typeof entry.project_id === "string" && hex64.test(entry.project_id)
        ? entry.project_id
        : undefined;
    }
  }
  const ctx = await discoverRepositoryContext(directory);
  const id = projectIdentity(ctx);
  if (ctx.origin === undefined) return id;
  const cache: ProjectCacheFile = loaded ?? {
    schema_version: 1,
    salt: randomBytes(32).toString("hex"),
    entries: {},
  };
  cache.entries[hash(`${cache.salt}\0${keyMaterial}`)] = {
    fingerprint,
    project_id: id ?? null,
    checked_at: at,
  };
  try {
    const dirMeta = await lstat(cacheDir);
    if (dirMeta.isDirectory() && !dirMeta.isSymbolicLink()) {
      await saveProjectCache(cacheDir, cache);
    }
  } catch {
    /* Ignore if state directory is unavailable. */
  }
  return id;
}

/** Remove the private project cache file if present (e.g. on withdrawal or deletion). */
export async function removeProjectCache(cacheDir: string): Promise<void> {
  const path = join(cacheDir, PROJECT_CACHE_FILE);
  if ((await isPrivateRegular(path)) === true) {
    await rm(path, { force: true }).catch(() => {});
  }
}

export const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export function projectIdentity(context: ProjectContext): string | undefined {
  let input = context.origin;
  if (input === undefined) return;
  if (input === null) {
    if (!context.packageJson || Buffer.byteLength(context.packageJson) > 1_048_576) return;
    try {
      const rawPackage = context.packageJson.startsWith("\uFEFF")
        ? context.packageJson.slice(1)
        : context.packageJson;
      const repository = JSON.parse(rawPackage).repository;
      if (typeof repository === "string") input = repository;
      else if (
        repository &&
        (repository.type === undefined || repository.type === "git") &&
        typeof repository.url === "string"
      )
        input = repository.url;
      else return;
      if (typeof input !== "string") return;
      const shorthand = /^(github|gitlab|bitbucket):(.+)$/.exec(input);
      if (shorthand)
        input = `https://${{ github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" }[shorthand[1]]}/${shorthand[2]}`;
      else if (!input.includes(":") && input.split("/").length === 2)
        input = `https://github.com/${input}`;
    } catch {
      return;
    }
  }
  const canonical = canonicalGitOrigin(input);
  return canonical === undefined ? undefined : hash(canonical);
}

export function canonicalGitOrigin(input: string): string | undefined {
  if (!input || input.length > 8192 || /[^\x21-\x7e]|[\\?#]/.test(input)) return;
  let transport: string, authority: string, path: string;
  const url = /^([^:]+):\/\/([^/]+)\/(.*)$/.exec(input);
  if (url) {
    transport = url[1].toLowerCase().replace(/^git\+/, "");
    if (transport !== "https" && transport !== "ssh") return;
    [, , authority, path] = url;
  } else {
    const scp = /^([^:]+):(.*)$/.exec(input);
    if (!scp || scp[2].startsWith("/")) return;
    [, authority, path] = scp;
    transport = "ssh";
  }
  const user = authority.split("@");
  if (user.length > 2 || (user.length === 2 && !user[0])) return;
  authority = user.at(-1)!;
  const parts = authority.split(":");
  if (parts.length > 2 || (parts.length === 2 && !/^\d+$/.test(parts[1]))) return;
  let host = parts[0].toLowerCase();
  const port = parts.length === 2 ? Number(parts[1]) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return;
  if (
    host.length > 253 ||
    !host.includes(".") ||
    !/[a-z]/.test(host.split(".").at(-1)!) ||
    host.split(".").some((p) => p.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(p))
  )
    return;
  const alias = host === "ssh.github.com";
  if (alias) {
    if (transport !== "ssh" || port !== 443) return;
    host = "github.com";
  }
  const validPath = (value: string) =>
    value.split("/").every((p) => p !== "." && p !== ".." && /^[a-zA-Z0-9._-]+$/.test(p));
  if (["github.com", "gitlab.com", "bitbucket.org"].includes(host)) {
    if (!alias && port !== undefined && port !== (transport === "ssh" ? 22 : 443)) return;
    path = path.replace(/\/$/, "").replace(/\.git$/, "");
    if (
      !validPath(path) ||
      path.split("/").length < 2 ||
      (host !== "gitlab.com" && path.split("/").length !== 2)
    )
      return;
    return `${host}/${host === "github.com" ? path.toLowerCase() : path}`;
  }
  if (transport !== "https" || !validPath(path.replace(/\/$/, ""))) return;
  return `https://${host}${port !== undefined && port !== 443 ? `:${port}` : ""}/${path}`;
}

export function numericVersion(raw: string): string {
  const prefix = /^[\d.]*/.exec(raw.trim())![0].replace(/\.+$/, "");
  const parts = prefix.split(".").slice(0, 4);
  return parts.some((p) => !/^\d{1,5}$/.test(p)) ? "unknown" : parts.map(Number).join(".");
}
async function boundedFile(path: string): Promise<string> {
  try {
    const file = await open(path, "r");
    try {
      const buffer = Buffer.alloc(16_384);
      const { bytesRead } = await file.read(buffer);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return "";
  }
}
/** @internal */
export function parseLinuxRelease(release: string): { distribution: string; version: string } {
  const field = (name: string) =>
    new RegExp("^" + name + "=(.*)$", "m")
      .exec(release)?.[1]
      .trim()
      .replace(/^["']|["']$/g, "") ?? "";
  const id = field("ID");
  const distribution = [
    "ubuntu",
    "debian",
    "fedora",
    "arch",
    "alpine",
    "nixos",
    "rhel",
    "centos",
    "rocky",
    "opensuse",
    "linuxmint",
    "pop",
  ].includes(id)
    ? id
    : id
      ? "other"
      : "unknown";
  return { distribution, version: numericVersion(field("VERSION_ID")) };
}

async function linuxRelease() {
  return parseLinuxRelease(await boundedFile("/etc/os-release"));
}

/** @internal */
export function formatUpdatePlatform(
  osName: string,
  version: string,
  linuxDistribution?: string,
): string {
  let label = "other",
    rawVersion = "";
  if (osName === "macos") {
    label = "macos";
    rawVersion = version;
  } else if (osName === "windows") {
    label = "windows";
    rawVersion = version;
  } else if (osName === "linux") {
    label = "linux";
    if (linuxDistribution && linuxDistribution !== "other" && linuxDistribution !== "unknown") {
      label += "-" + linuxDistribution;
      rawVersion = version;
    }
  }
  return label + "/" + numericVersion(rawVersion).split(".").slice(0, 3).join(".");
}

let macosVersion: string | undefined;

/** @internal Extract `ProductVersion` from a bounded `SystemVersion.plist` text. */
export function parseSystemVersionPlist(content: string): string {
  return /<key>ProductVersion<\/key>\s*<string>([^<]{1,64})<\/string>/.exec(content)?.[1] ?? "";
}

/** Node exposes only the Darwin kernel release, so read the macOS product
 * version that Rust takes from `kern.osproductversion`. A bounded file read is
 * deterministic under load; `sw_vers -productVersion` (100 ms) is the fallback.
 * Cached per process once it succeeds. Returns `""` when unavailable. */
async function macosProductVersion(signal?: AbortSignal): Promise<string> {
  if (macosVersion !== undefined) return macosVersion;
  let version = parseSystemVersionPlist(
    await boundedFile("/System/Library/CoreServices/SystemVersion.plist"),
  );
  if (!version.trim())
    version = await new Promise<string>((resolve) => {
      execFile(
        "/usr/bin/sw_vers",
        ["-productVersion"],
        { timeout: 100, maxBuffer: 128, signal },
        (error, stdout) => resolve(error ? "" : stdout),
      );
    });
  if (version.trim()) macosVersion = version;
  return version;
}

/** Read the product release only when an eligible update request is due. */
export async function updatePlatform(signal?: AbortSignal): Promise<string> {
  const platform = os.platform();
  if (platform === "darwin") {
    return formatUpdatePlatform("macos", await macosProductVersion(signal));
  }
  if (platform === "win32") {
    return formatUpdatePlatform("windows", os.release());
  }
  if (platform === "linux") {
    const release = await linuxRelease();
    return formatUpdatePlatform("linux", release.version, release.distribution);
  }
  return formatUpdatePlatform("other", "");
}

/** @internal */
export function cpuFamily(raw: string): string {
  const model = raw.trim();
  const apple = /^Apple M([1-9])(?: (?:Pro|Max|Ultra))?$/.exec(model);
  if (apple) return `apple_m${apple[1]}`;
  if (model.includes("Intel") || model === "GenuineIntel") return "intel";
  if (model.includes("AMD") || model === "AuthenticAMD") return "amd";
  if (!model || model.toLowerCase() === "unknown") return "unknown";
  return "other";
}

export async function systemContext(profile: string): Promise<Record<string, unknown> | undefined> {
  if (profile === "none") return;
  const platform = os.platform();
  const arch = process.arch;
  const result: Record<string, unknown> = {
    os:
      ({ darwin: "macos", linux: "linux", win32: "windows" } as Record<string, string>)[platform] ??
      "other",
    arch:
      ({ arm64: "aarch64", x64: "x86_64", ia32: "x86", arm: "arm" } as Record<string, string>)[
        arch
      ] ?? "other",
    os_version: "unknown",
    cpu_family: "unknown",
  };
  if (profile !== "full") return result;
  result.cpu_family = cpuFamily(os.cpus()[0]?.model ?? "");
  if (platform === "darwin") result.os_version = numericVersion(await macosProductVersion());
  if (platform === "win32") result.os_version = numericVersion(os.release());
  if (platform === "linux") {
    const { distribution, version } = await linuxRelease();
    result.os_version = version;
    result.linux = {
      distribution,
      distribution_version: version,
      kernel_version: numericVersion(os.release()),
    };
  }
  return result;
}
