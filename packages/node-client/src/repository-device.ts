import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { canonicalGitOrigin, hash } from "./context.ts";

export async function repositoryDevicePair(
  tool: string,
  origin: string | null | undefined,
  readMachineId: () => Promise<string | undefined>,
): Promise<string | undefined> {
  if (typeof tool !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(tool)) return;
  const repository = typeof origin === "string" ? canonicalGitOrigin(origin) : undefined;
  if (!repository) return;
  const raw = (await readMachineId())?.replace(/^[\x09-\x0d ]+|[\x09-\x0d ]+$/g, "");
  if (
    !raw ||
    /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(raw)?.[0] !== raw
  )
    return;
  const machine = raw.replaceAll("-", "").toLowerCase();
  if (machine === "0".repeat(32)) return;
  return hash(`${tool}-repository-device-v1\0${machine}\0${repository}`);
}

function machineCommand(executable: string, args: string[], signal?: AbortSignal) {
  return new Promise<string | undefined>((resolve) => {
    execFile(
      executable,
      args,
      { timeout: 100, maxBuffer: 16_384, windowsHide: true, signal },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

let cachedMachineId: string | undefined;
let machineIdCached = false;

export async function machineId(signal?: AbortSignal): Promise<string | undefined> {
  if (machineIdCached) return cachedMachineId;
  if (signal?.aborted) return;
  let value: string | undefined;
  if (process.platform === "linux") {
    const file = await open("/etc/machine-id", constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return;
      const buffer = Buffer.alloc(65);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead <= 64) value = buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } else if (process.platform === "darwin") {
    const output = await machineCommand(
      "/usr/sbin/ioreg",
      ["-rd1", "-c", "IOPlatformExpertDevice"],
      signal,
    );
    value = /"IOPlatformUUID" = "([^"\r\n]+)"/.exec(output ?? "")?.[1];
  } else if (process.platform === "win32") {
    const root = process.env.SystemRoot;
    if (!root || !isAbsolute(root)) return;
    const output = await machineCommand(
      join(root, "System32", "reg.exe"),
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"],
      signal,
    );
    value = /^\s*MachineGuid[ \t]+REG_SZ[ \t]+([^\s]+)[ \t]*$/im.exec(output ?? "")?.[1];
  }
  if (!signal?.aborted) {
    cachedMachineId = value;
    machineIdCached = true;
  }
  return value;
}
