import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  applyFailureDelay,
  classifyDeletionResponse,
  classifyUploadResponse,
  parseRetryAfterMs,
} from "../packages/node-client/src/state.ts";

test("shared worker retry contract fixtures match Node retry logic", async () => {
  const workerRetry = JSON.parse(await readFile("contracts/worker-retry.json", "utf8"));
  for (const c of workerRetry.retry_after_cases) {
    assert.equal(parseRetryAfterMs(c.status, c.header ?? undefined) ?? null, c.expected_ms, c.name);
  }
  const ts = 1_800_000_000_000;
  for (const c of workerRetry.delete_cases) {
    const outcome = classifyDeletionResponse(
      c.status,
      c.cache_control ?? undefined,
      c.retry_after ?? undefined,
      c.body,
    );
    assert.equal(outcome.kind, c.outcome, c.name);
    const state = { failures: c.prior_failures, nextAttempt: 0 };
    if (outcome.kind === "complete") {
      state.failures = 0;
      state.nextAttempt = ts + 86_400_000;
    } else if (outcome.kind === "pending") {
      state.failures = 0;
      state.nextAttempt = ts + Math.max(60_000, outcome.retryAfterMs ?? 60_000);
    } else {
      applyFailureDelay(state, ts, outcome.retryAfterMs);
    }
    assert.equal(state.failures, c.next_failures, c.name);
    assert.equal(state.nextAttempt - ts, c.delay_ms, c.name);
  }
  for (const c of workerRetry.upload_cases) {
    const outcome = classifyUploadResponse(
      c.status ?? undefined,
      c.cache_control ?? undefined,
      c.retry_after ?? undefined,
      c.body,
      "0".repeat(64),
      "1".repeat(64),
    );
    assert.equal(outcome.kind, c.outcome, c.name);
    const state = { failures: c.prior_failures, nextAttempt: 0 };
    if (outcome.kind === "drop_batch") {
      state.failures = 0;
      state.nextAttempt = ts;
    } else if (outcome.kind === "retry") {
      applyFailureDelay(state, ts, outcome.retryAfterMs);
    }
    assert.equal(state.failures, c.next_failures, c.name);
    assert.equal(state.nextAttempt - ts, c.delay_ms, c.name);
  }
});
