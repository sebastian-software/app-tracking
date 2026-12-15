import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  formatAdditionalPrompt,
  formatUsageReportingPrompt,
  promptTerminalAnswer,
} from "../packages/node-client/src/permissions.ts";

test("shared consent prompt text and terminal answer handling match Rust", async () => {
  const contract = JSON.parse(await readFile("contracts/consent-prompts.json", "utf8"));
  const catalog = JSON.parse(await readFile("contracts/event-catalog.json", "utf8"));
  for (const c of contract.prompts) {
    if (c.kind === "usage") {
      assert.equal(
        formatUsageReportingPrompt(c.tool, c.reason, catalog.tools[c.tool]),
        c.expected,
        c.name,
      );
    } else if (c.kind === "reminder") {
      assert.equal(
        formatUsageReportingPrompt(c.tool, c.reason, catalog.tools[c.tool], c.delay_days),
        c.expected,
        c.name,
      );
    } else {
      const kind = c.kind === "public_usage" ? "publicUsage" : c.kind;
      const text = formatAdditionalPrompt(kind, c.tool, c.reason);
      assert.ok(text.startsWith(c.expected_prefix), c.name);
      assert.ok(text.endsWith(c.expected_suffix), c.name);
    }
  }
  for (const c of contract.answer_cases) {
    const input = Object.assign(new EventEmitter(), {
      resume() {
        queueMicrotask(() => {
          if (c.input.length) input.emit("data", Buffer.from(c.input));
          input.emit("end");
        });
      },
      pause() {},
    });
    let written = "";
    const output = {
      write(chunk: string) {
        written += chunk;
      },
    };
    const answer = await promptTerminalAnswer("PROMPT: ", c.mode, input, output);
    const actual =
      answer === true
        ? "yes"
        : answer === false
          ? "no"
          : c.mode === "reminder" && c.input.includes("\n")
            ? "later"
            : "eof";
    assert.equal(actual, c.outcome, JSON.stringify(c));
    const needle = c.mode === "yes_no" ? contract.reprompt_yes_no : contract.reprompt_reminder;
    assert.equal(written.split(needle).length - 1, c.reprompts, JSON.stringify(c));
  }
  for (const mode of ["yes_no", "reminder"] as const) {
    const input = Object.assign(new EventEmitter(), {
      resume() {
        queueMicrotask(() => {
          input.emit("data", Buffer.from("a".repeat(300) + "\n"));
          input.emit("end");
        });
      },
      pause() {},
    });
    await assert.rejects(promptTerminalAnswer("PROMPT: ", mode, input, { write() {} }), {
      code: "Interaction",
    });
  }
});
