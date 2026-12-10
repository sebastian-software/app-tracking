import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import * as os from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import type { ProjectContext } from "./types.ts";

const MAX_PACKAGE_BYTES = 1_048_576;
const GIT_ORIGIN_BUDGET_MS = 200;

function scrubbedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const key of [
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_WORK_TREE",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
  ] as const)
    delete env[key];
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
        maxBuffer: 8193,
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

async function worktreeConfigEnabled(
  directory: string,
  deadlineMs: number,
): Promise<boolean | undefined> {
  const result = await runGitConfig(
    directory,
    ["config", "--local", "--no-includes", "--bool", "--get", "extensions.worktreeConfig"],
    deadlineMs,
  );
  if (!result) return undefined;
  if (!result.ok) {
    return result.code === 1 && result.stdout.length === 0 && result.stderr.length === 0
      ? false
      : undefined;
  }
  const value = result.stdout.toString("utf8").trim();
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

/** Read one raw local Git origin inside the consent-gated project callback.
 *  Respects `extensions.worktreeConfig` without applying config includes or URL rewrites. */
export async function gitOrigin(directory: string): Promise<ProjectContext["origin"]> {
  const deadlineMs = Date.now() + GIT_ORIGIN_BUDGET_MS;
  const worktreeEnabled = await worktreeConfigEnabled(directory, deadlineMs);
  if (worktreeEnabled === undefined) return undefined;
  const local = await readOriginScope(directory, "--local", deadlineMs);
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

export const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export function projectIdentity(context: ProjectContext): string | undefined {
  let input = context.origin;
  if (input === undefined) return;
  if (input === null) {
    if (!context.packageJson || Buffer.byteLength(context.packageJson) > 1_048_576) return;
    try {
      const repository = JSON.parse(context.packageJson).repository;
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
async function linuxRelease() {
  const release = await boundedFile("/etc/os-release");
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

/** Read the product release only when an eligible update request is due. */
export async function updatePlatform(signal?: AbortSignal): Promise<string> {
  const platform = os.platform();
  let label = "other",
    version = "";
  if (platform === "darwin") {
    label = "macos";
    version = await new Promise<string>((resolve) => {
      execFile(
        "/usr/bin/sw_vers",
        ["-productVersion"],
        { timeout: 100, maxBuffer: 128, signal },
        (error, stdout) => resolve(error ? "" : stdout),
      );
    });
  } else if (platform === "win32") {
    label = "windows";
    version = os.release();
  } else if (platform === "linux") {
    label = "linux";
    const release = await linuxRelease();
    if (release.distribution !== "other" && release.distribution !== "unknown") {
      label += "-" + release.distribution;
      version = release.version;
    }
  }
  return label + "/" + numericVersion(version).split(".").slice(0, 3).join(".");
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
  const model = os.cpus()[0]?.model.trim() ?? "";
  const apple = /^Apple M([1-9])(?: (?:Pro|Max|Ultra))?$/.exec(model);
  result.cpu_family = apple
    ? `apple_m${apple[1]}`
    : model.includes("Intel") || model === "GenuineIntel"
      ? "intel"
      : model.includes("AMD") || model === "AuthenticAMD"
        ? "amd"
        : model
          ? "other"
          : "unknown";
  // Node exposes the macOS kernel release, not the product version; keep that
  // product value unknown rather than labeling Darwin as a macOS version.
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
