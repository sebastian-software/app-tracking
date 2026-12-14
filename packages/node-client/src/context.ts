import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import * as os from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import type { ProjectContext } from "./types.ts";

const MAX_PACKAGE_BYTES = 1_048_576;
const MAX_URL_BYTES = 8192;
// Git reads a `.git` file of at most this size; the same bound keeps a
// configuration read small.
const MAX_GIT_FILE_BYTES = 1_048_576;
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

/** One origin from the shared and the per-worktree configuration. Two
 *  different origins are ambiguous. */
function combineOrigins(local: string | null, worktree: string | null): ProjectContext["origin"] {
  if (local === null) return worktree;
  if (worktree === null) return local;
  return local === worktree ? worktree : undefined;
}

async function gitOriginFromProcess(directory: string): Promise<ProjectContext["origin"]> {
  const deadlineMs = Date.now() + GIT_ORIGIN_BUDGET_MS;
  const worktreeEnabled = await worktreeConfigEnabled(directory, deadlineMs);
  if (worktreeEnabled === undefined) return undefined;
  const local = await readOriginScope(directory, "--local", deadlineMs);
  if (local === undefined) return undefined;
  if (!worktreeEnabled) return local;
  const worktree = await readOriginScope(directory, "--worktree", deadlineMs);
  if (worktree === undefined) return undefined;
  return combineOrigins(local, worktree);
}

// The variables this client reads from a Git configuration file, in file
// order. A valueless variable (`name` without `=`) is `null`.
interface ConfigScan {
  urls: (Buffer | null)[];
  worktreeConfig: (Buffer | null)[];
  formatVersion: (Buffer | null)[];
}

const LF = 0x0a;
const isConfigSpace = (byte: number) =>
  byte === 0x20 || byte === 0x09 || byte === LF || byte === 0x0d;
const isConfigAlpha = (byte: number) =>
  (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
const isConfigKeyByte = (byte: number) =>
  isConfigAlpha(byte) || (byte >= 0x30 && byte <= 0x39) || byte === 0x2d;
const lowerConfigByte = (byte: number) => (byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte);

/** Parse a Git configuration file with Git's own state machine (`config.c`).
 *  Returns `undefined` for a file Git would reject as a whole. Includes are
 *  never followed. */
function scanGitConfig(bytes: Uint8Array): ConfigScan | undefined {
  const scan: ConfigScan = { urls: [], worktreeConfig: [], formatVersion: [] };
  let at = 0;
  let eof = false;
  // Git's get_next_char: CRLF reads as a newline, and the end of the input
  // reads as one final newline.
  const next = (): number => {
    if (at >= bytes.length) {
      eof = true;
      return LF;
    }
    const byte = bytes[at++]!;
    if (byte === 0x0d && bytes[at] === LF) {
      at += 1;
      return LF;
    }
    return byte;
  };
  // Names are kept as one character per byte, so a comparison is exact.
  let name = "";
  let stem = 0;
  // `[section]`, `[section.subsection]` (all lowercase), or `[section "subsection"]`.
  const section = (): boolean => {
    let byte: number;
    for (;;) {
      byte = next();
      if (eof) return false;
      if (byte === 0x5d) return true;
      if (isConfigSpace(byte)) break;
      if (!isConfigKeyByte(byte) && byte !== 0x2e) return false;
      name += String.fromCharCode(lowerConfigByte(byte));
    }
    do {
      if (byte === LF) return false;
      byte = next();
    } while (isConfigSpace(byte));
    if (byte !== 0x22) return false;
    name += ".";
    for (;;) {
      byte = next();
      if (byte === LF) return false;
      if (byte === 0x22) break;
      if (byte === 0x5c) {
        byte = next();
        if (byte === LF) return false;
      }
      name += String.fromCharCode(byte);
    }
    return next() === 0x5d;
  };
  // Quotes, escapes, comments, line continuation, and trimming of unquoted
  // trailing whitespace.
  const value = (): Buffer | undefined => {
    const out: number[] = [];
    let quote = false;
    let comment = false;
    let trim = 0;
    for (;;) {
      let byte = next();
      if (byte === LF) {
        if (quote) return undefined;
        if (trim !== 0) out.length = trim;
        return Buffer.from(out);
      }
      if (comment) continue;
      if (isConfigSpace(byte) && !quote) {
        if (trim === 0) trim = out.length;
        if (out.length) out.push(byte);
        continue;
      }
      if (!quote && (byte === 0x3b || byte === 0x23)) {
        comment = true;
        continue;
      }
      trim = 0;
      if (byte === 0x5c) {
        byte = next();
        if (byte === LF) continue;
        if (byte === 0x74) byte = 0x09;
        else if (byte === 0x62) byte = 0x08;
        else if (byte === 0x6e) byte = LF;
        else if (byte !== 0x5c && byte !== 0x22) return undefined;
        out.push(byte);
        continue;
      }
      if (byte === 0x22) {
        quote = !quote;
        continue;
      }
      out.push(byte);
    }
  };
  const bom = [0xef, 0xbb, 0xbf];
  let matched: number | undefined = 0;
  let comment = false;
  for (;;) {
    let byte = next();
    if (matched !== undefined && matched < bom.length) {
      if (!eof && byte === bom[matched]) {
        matched += 1;
        continue;
      }
      // A partial byte order mark is not tolerated.
      if (matched !== 0) return undefined;
      matched = undefined;
    }
    if (byte === LF) {
      if (eof) return scan;
      comment = false;
      continue;
    }
    if (comment || isConfigSpace(byte)) continue;
    if (byte === 0x23 || byte === 0x3b) {
      comment = true;
      continue;
    }
    if (byte === 0x5b) {
      name = "";
      if (!section() || name.length === 0) return undefined;
      name += ".";
      stem = name.length;
      continue;
    }
    if (!isConfigAlpha(byte)) return undefined;
    name = name.slice(0, stem) + String.fromCharCode(lowerConfigByte(byte));
    for (;;) {
      byte = next();
      if (eof || !isConfigKeyByte(byte)) break;
      name += String.fromCharCode(lowerConfigByte(byte));
    }
    while (byte === 0x20 || byte === 0x09) byte = next();
    let parsed: Buffer | null = null;
    if (byte !== LF) {
      if (byte !== 0x3d) return undefined;
      const read = value();
      if (read === undefined) return undefined;
      parsed = read;
    }
    // Git reports a variable before the first section as an error.
    if (stem === 0) return undefined;
    if (name === "remote.origin.url") scan.urls.push(parsed);
    else if (name === "extensions.worktreeconfig") scan.worktreeConfig.push(parsed);
    else if (name === "core.repositoryformatversion") scan.formatVersion.push(parsed);
  }
}

/** One usable value is present, none is absent, anything else is `undefined`:
 *  several values, an empty or valueless one, an oversized one, or bytes that
 *  are not UTF-8. */
function scannedOrigin(scan: ConfigScan): ProjectContext["origin"] {
  if (scan.urls.length === 0) return null;
  const url = scan.urls[0];
  if (
    scan.urls.length !== 1 ||
    !url ||
    url.length === 0 ||
    url.length > MAX_URL_BYTES ||
    url.includes(0)
  )
    return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(url);
  } catch {
    return undefined;
  }
}

/** A plain decimal `int`, the one integer form read the same way by every Git
 *  release. */
function configInteger(text: string): number | undefined {
  if (!/^[+-]?(0|[1-9][0-9]*)$/.test(text)) return undefined;
  const value = Number(text);
  return value >= -2_147_483_648 && value <= 2_147_483_647 ? value : undefined;
}

/** `true`/`yes`/`on` and a valueless variable are true; `false`/`no`/`off` and
 *  an empty value are false. Git also accepts integers; only plain decimal
 *  ones are accepted here, so octal, hexadecimal, and unit suffixes are not
 *  valid here. */
function configBoolean(value: Buffer | null): boolean | undefined {
  if (value === null) return true;
  const text = value.toString("latin1");
  if (text === "") return false;
  const word = text.toLowerCase();
  if (word === "true" || word === "yes" || word === "on") return true;
  if (word === "false" || word === "no" || word === "off") return false;
  const number = configInteger(text);
  return number === undefined ? undefined : number !== 0;
}

/** Whether the shared configuration turns on `config.worktree`, read the way
 *  Git reads a repository's format: every value must be valid and the last one
 *  wins. Git ignores extensions while `core.repositoryformatversion` is unset
 *  and refuses a repository whose version it does not know, which is
 *  `undefined` here. */
function scannedWorktreeConfig(scan: ConfigScan): boolean | undefined {
  let version: number | undefined;
  for (const value of scan.formatVersion) {
    version = value === null ? undefined : configInteger(value.toString("latin1"));
    if (version === undefined) return undefined;
  }
  let enabled = false;
  for (const value of scan.worktreeConfig) {
    const parsed = configBoolean(value);
    if (parsed === undefined) return undefined;
    enabled = parsed;
  }
  // Git itself uses -1 for "no version".
  if (version === undefined || version === -1) return false;
  return version > 1 ? undefined : enabled;
}

/** Git's rule for a repository it trusts: owned by the effective user, or,
 *  when running as root, by root or by the `sudo` caller. */
function trustedOwner(owner: number): boolean {
  const effective = process.geteuid!();
  if (owner === effective) return true;
  const sudo = process.env.SUDO_UID;
  return effective === 0 && sudo !== undefined && /^[0-9]+$/.test(sudo) && Number(sudo) === owner;
}

/** Like Git, judge the path itself, not what a symlink points to. */
async function trustedPath(path: string): Promise<boolean> {
  return trustedOwner((await lstat(path)).uid);
}

/** A missing file is `null`. A symlink, a special file, a foreign owner, an
 *  oversized file, or a failed read is `undefined`. */
async function readGitFile(path: string): Promise<Buffer | null | undefined> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const meta = await file.stat();
    if (!meta.isFile() || !trustedOwner(meta.uid) || meta.size > MAX_GIT_FILE_BYTES)
      return undefined;
    const buffer = Buffer.alloc(meta.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const part = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!part.bytesRead) break;
      offset += part.bytesRead;
    }
    // The file grew while it was read.
    return offset > meta.size ? undefined : buffer.subarray(0, offset);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  } finally {
    await file?.close();
  }
}

// Paths below a Git directory are joined without lexical normalization, so
// that `..` in a pointer resolves the way the file system (and Git) resolves it.
const under = (directory: string, name: string) => `${directory}/${name}`;

/** The path a `.git` or `commondir` file names, relative to `base`. */
function gitPointer(bytes: Uint8Array, base: string): string | undefined {
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === LF || bytes[end - 1] === 0x0d)) end -= 1;
  if (end === 0) return undefined;
  try {
    const path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, end),
    );
    if (path.includes("\0")) return undefined;
    return isAbsolute(path) ? path : under(base, path);
  } catch {
    return undefined;
  }
}

async function scanGitConfigFile(path: string): Promise<ConfigScan | undefined> {
  const bytes = await readGitFile(path);
  if (bytes === undefined) return undefined;
  return bytes === null
    ? { urls: [], worktreeConfig: [], formatVersion: [] }
    : scanGitConfig(bytes);
}

function validHead(bytes: Buffer): boolean {
  const head = bytes.toString("utf8").replace(/^[\t-\r ]+|[\t-\r ]+$/g, "");
  return (
    /^ref:[\t-\r ]*refs\/[^\x00-\x1f\x7f]+$/.test(head) ||
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(head)
  );
}

/** The origin of the checkout or bare repository rooted at `root`, read from
 *  the repository's own files the way `git config --local --no-includes` and
 *  `--worktree` answer. */
async function gitOriginFromFiles(root: string): Promise<ProjectContext["origin"]> {
  try {
    if (!(await trustedPath(root))) return undefined;
    let dotGit = under(root, ".git");
    try {
      await lstat(dotGit);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      dotGit = root;
    }
    if (!(await trustedPath(dotGit))) return undefined;
    let gitDir = dotGit;
    if (!(await stat(dotGit)).isDirectory()) {
      const bytes = await readGitFile(dotGit);
      const prefix = Buffer.from("gitdir: ");
      if (!bytes || !bytes.subarray(0, prefix.length).equals(prefix)) return undefined;
      const target = gitPointer(bytes.subarray(prefix.length), root);
      if (target === undefined || !(await trustedPath(target))) return undefined;
      gitDir = target;
    }
    let common = gitDir;
    const commonPointer = await readGitFile(under(gitDir, "commondir"));
    if (commonPointer === undefined) return undefined;
    if (commonPointer !== null) {
      const target = gitPointer(commonPointer, gitDir);
      if (target === undefined || !(await trustedPath(target))) return undefined;
      common = target;
    }
    // Git ignores a `.git` that is not a repository.
    const head = await readGitFile(under(gitDir, "HEAD"));
    if (
      !head ||
      !validHead(head) ||
      !(await stat(under(common, "objects"))).isDirectory() ||
      !(await stat(under(common, "refs"))).isDirectory()
    )
      return undefined;
    const local = await scanGitConfigFile(under(common, "config"));
    if (!local) return undefined;
    const origin = scannedOrigin(local);
    const worktreeEnabled = scannedWorktreeConfig(local);
    if (origin === undefined || worktreeEnabled === undefined) return undefined;
    if (!worktreeEnabled) return origin;
    const worktree = await scanGitConfigFile(under(gitDir, "config.worktree"));
    if (!worktree) return undefined;
    const worktreeOrigin = scannedOrigin(worktree);
    return worktreeOrigin === undefined ? undefined : combineOrigins(origin, worktreeOrigin);
  } catch {
    return undefined;
  }
}

/** Read one raw local Git origin inside the consent-gated project callback.
 *  Respects `extensions.worktreeConfig` without applying config includes or URL rewrites.
 *
 *  Outside Windows this reads the repository's own `config` (and
 *  `config.worktree`) without starting a process. A checkout, Git directory,
 *  or configuration file that the current user does not own, a symlinked or
 *  special configuration file, and anything Git would not parse are
 *  `undefined`. On Windows the installed Git answers within a 200 ms budget. */
export async function gitOrigin(directory: string): Promise<ProjectContext["origin"]> {
  if (process.platform === "win32") return gitOriginFromProcess(directory);
  try {
    const physicalDirectory = await realpath(directory);
    if (!(await stat(physicalDirectory)).isDirectory()) return undefined;
    const root = await findGitRoot(physicalDirectory);
    // Outside a checkout Git cannot answer either.
    return root ? gitOriginFromFiles(root) : undefined;
  } catch {
    return undefined;
  }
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
    // A nested bare repository is its own boundary.
    try {
      await lstat(join(current, "HEAD"));
      if (
        (await stat(join(current, "objects"))).isDirectory() &&
        (await stat(join(current, "refs"))).isDirectory()
      )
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
