import assert from "node:assert/strict";
import test from "node:test";
import { withModelRetry } from "./model-retry.mjs";
import { readResponsesCompletion } from "./responses-client.mjs";

function failed(code) {
  return new Response('data: ' + JSON.stringify({ type: "error", error: { code,
    message: "private diagnostic fixture-token-123456" } }) + '\n\n',
  { headers: { "Content-Type": "text/event-stream" } });
}

test("a transient upstream failure retries once and can recover without disclosing diagnostics", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(line));
  let calls = 0;
  const delays = [];
  const result = await withModelRetry(async () => {
    if (++calls === 1) return readResponsesCompletion(failed("server_error"));
    return "completed";
  }, { sleep: async (ms) => delays.push(ms) });
  assert.equal(result, "completed");
  assert.equal(calls, 2);
  assert.deepEqual(delays, [2000]);
  assert.doesNotMatch(warnings.join(), /private diagnostic|fixture-token/);
});

test("repeated failures stop after two attempts and permanent errors never retry", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const [code, count] of [["upstream_error", 2], ["insufficient_quota", 1], ["invalid_api_key", 1],
    ["private-diagnostic-code", 2], ["context_length_exceeded", 1]]) {
    let calls = 0;
    await assert.rejects(withModelRetry(() => { calls++; return readResponsesCompletion(failed(code)); },
      { sleep: async () => {} }), (error) => {
      assert.match(error.message, /模型调用失败/);
      assert.doesNotMatch(error.message, /private|fixture-token/);
      assert.ok(error.modelFailureCode);
      return true;
    });
    assert.equal(calls, count);
  }
});

test("budget and parsing errors are not retried", async () => {
  let calls = 0;
  await assert.rejects(withModelRetry(() => { calls++; throw new Error("budget exceeded"); }), /budget exceeded/);
  assert.equal(calls, 1);
});
