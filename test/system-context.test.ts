import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import os from "node:os";
import { test } from "node:test";
import {
  cpuFamily,
  formatUpdatePlatform,
  numericVersion,
  parseLinuxRelease,
  parseSystemVersionPlist,
  systemContext,
} from "../packages/node-client/src/context.ts";

interface SystemContextContract {
  numeric_version: { name: string; input: string; expected: string }[];
  cpu_family: { name: string; input: string; expected: string }[];
  os_release: {
    name: string;
    content: string;
    kernel: string;
    expected: {
      distribution: string;
      distribution_version: string;
      kernel_version: string;
    };
  }[];
  update_platform: {
    name: string;
    os: string;
    version: string;
    linux_distribution: string | null;
    expected: string;
  }[];
}

test("shared system-context contract fixtures match Node helpers", async () => {
  const contract = JSON.parse(
    await readFile("contracts/system-context.json", "utf8"),
  ) as SystemContextContract;

  for (const c of contract.numeric_version) {
    assert.equal(numericVersion(c.input), c.expected, `numeric_version: ${c.name}`);
  }

  for (const c of contract.cpu_family) {
    assert.equal(cpuFamily(c.input), c.expected, `cpu_family: ${c.name}`);
  }

  for (const c of contract.os_release) {
    const parsed = parseLinuxRelease(c.content);
    assert.deepEqual(
      {
        distribution: parsed.distribution,
        distribution_version: parsed.version,
        kernel_version: numericVersion(c.kernel),
      },
      c.expected,
      `os_release: ${c.name}`,
    );
  }

  for (const c of contract.update_platform) {
    assert.equal(
      formatUpdatePlatform(c.os, c.version, c.linux_distribution ?? undefined),
      c.expected,
      `update_platform: ${c.name}`,
    );
  }
});

test("Node numericVersion, parseLinuxRelease, and cpuFamily enforce bounded categories", () => {
  // numericVersion rejects oversized segments, non-numeric prefixes, and strips suffixes.
  assert.equal(numericVersion("99999"), "99999");
  assert.equal(numericVersion("100000"), "unknown");
  assert.equal(numericVersion("01.02.03.04.05"), "1.2.3.4");
  assert.equal(numericVersion("14.7.1-beta.2+build123"), "14.7.1");
  assert.equal(numericVersion("000"), "0");

  // parseLinuxRelease ignores comments and private host identifiers.
  assert.deepEqual(
    parseLinuxRelease(
      '# comment\nPRETTY_NAME="Secret Corp Linux 99"\nID="ubuntu"\nVERSION_ID="24.04.1"\nBUILD_ID=abc123\n',
    ),
    { distribution: "ubuntu", version: "24.4.1" },
  );
  assert.deepEqual(parseLinuxRelease("ID='debian'\nVERSION_ID=invalid\n"), {
    distribution: "debian",
    version: "unknown",
  });

  // cpuFamily covers all Apple M1..M9 tiers and rejects unknown suffixes.
  for (let gen = 1; gen <= 9; gen++) {
    for (const tier of ["", " Pro", " Max", " Ultra"]) {
      assert.equal(cpuFamily(`Apple M${gen}${tier}`), `apple_m${gen}`);
    }
    assert.equal(cpuFamily(`Apple M${gen} Extreme`), "other");
  }
});

test("parseSystemVersionPlist reads only a bounded ProductVersion string", () => {
  const plist = (body: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${body}</dict>\n</plist>\n`;
  assert.equal(
    parseSystemVersionPlist(
      plist(
        "\t<key>ProductBuildVersion</key>\n\t<string>25C56</string>\n\t<key>ProductVersion</key>\n\t<string>26.2</string>\n",
      ),
    ),
    "26.2",
  );
  assert.equal(numericVersion(parseSystemVersionPlist(plist(""))), "unknown");
  assert.equal(
    parseSystemVersionPlist(plist(`<key>ProductVersion</key><string>${"1".repeat(65)}</string>`)),
    "",
  );
  assert.equal(parseSystemVersionPlist(""), "");
});

test("systemContext returns bounded categories for none, platform, and full profiles", async () => {
  assert.equal(await systemContext("none"), undefined);

  const platform = await systemContext("platform");
  assert.ok(platform);
  assert.ok(["macos", "linux", "windows", "other"].includes(String(platform.os)));
  assert.ok(["aarch64", "x86_64", "x86", "arm", "other"].includes(String(platform.arch)));
  assert.equal(platform.os_version, "unknown");
  assert.equal(platform.cpu_family, "unknown");
  assert.equal("linux" in platform, false);

  const full = await systemContext("full");
  assert.ok(full);
  assert.equal(full.os, platform.os);
  assert.equal(full.arch, platform.arch);
  assert.ok(
    [
      "apple_m1",
      "apple_m2",
      "apple_m3",
      "apple_m4",
      "apple_m5",
      "apple_m6",
      "apple_m7",
      "apple_m8",
      "apple_m9",
      "intel",
      "amd",
      "other",
      "unknown",
    ].includes(String(full.cpu_family)),
  );
  if (full.os === "macos") {
    // The bounded `sw_vers` lookup reports the product version, as Rust's
    // `kern.osproductversion` does; it never reports the Darwin kernel release.
    assert.match(String(full.os_version), /^(?:\d{1,5}(?:\.\d{1,5}){0,3}|unknown)$/);
    assert.notEqual(full.os_version, numericVersion(os.release()));
    assert.equal("linux" in full, false);
  }
});
