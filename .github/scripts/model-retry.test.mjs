import assert from "node:assert/strict";
import test from "node:test";
import { withModelRetry, modelHttpError } from "./model-retry.mjs";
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


test("HTTP 429 obeys bounded Retry-After and preserves only safe classifications", async (t) => {
  const warnings=[]; t.mock.method(console,"warn",v=>warnings.push(v));
  const error=await modelHttpError(Response.json({error:{code:"rate_limit_exceeded",message:"fixture-private-token"}},
    {status:429,headers:{"Retry-After":"120"}}));
  let calls=0; const delays=[];
  assert.equal(await withModelRetry(async()=>{if(++calls===1)throw error;return "ok";},
    {sleep:async ms=>delays.push(ms)}),"ok");
  assert.deepEqual(delays,[120000]);
  assert.doesNotMatch(warnings.join(),/fixture-private/);
  const capped=await modelHttpError(new Response("",{status:429,headers:{"Retry-After":"999999"}}));
  assert.equal(capped.failure.retryAfterMs,300000);
  const dated=await modelHttpError(new Response("",{status:429,headers:{"Retry-After":"Tue, 22 Dec 2026 12:01:00 GMT"}}),Date.parse("2026-12-22T12:00:00Z"));
  assert.equal(dated.failure.retryAfterMs,60000);
});

test("quota exhaustion and authentication errors never trigger paid retries", async (t) => {
  t.mock.method(console,"warn",()=>{});
  for (const status of [429,401]) {
    const error=await modelHttpError(Response.json({error:{code:"insufficient_quota",message:"fixture-private"}},{status}));
    let calls=0;
    await assert.rejects(withModelRetry(async()=>{calls++;throw error;},{sleep:async()=>{throw new Error("must not sleep");}}));
    assert.equal(calls,1);
    assert.doesNotMatch(error.message,/fixture-private/);
  }
});

test("terminated connections retry once without exposing upstream diagnostics", async (t) => {
  t.mock.method(console,"warn",()=>{});
  for (const error of [new TypeError("terminated"), Object.assign(new TypeError("fetch failed"),{cause:{code:"UND_ERR_SOCKET"}})]) {
    let calls=0;
    await assert.rejects(withModelRetry(async()=>{calls++;throw error;},{sleep:async()=>{}}),e=>{
      assert.equal(e.modelRetryable,true);
      assert.equal(e.modelFailureCode,"stream_truncated");
      return true;
    });
    assert.equal(calls,2);
  }
});

test("transient gateway HTTP 408 and 5xx errors retry once and retain retryable classification for run recovery", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const status of [408, 500, 502, 503, 504, 524]) {
    let calls = 0;
    const delays = [];
    const recovered = await withModelRetry(async () => {
      if (++calls === 1) throw await modelHttpError(new Response("private-gateway-trace", { status, headers: { "Retry-After": "15" } }));
      return "ok-" + status;
    }, { sleep: async (ms) => delays.push(ms) });
    assert.equal(recovered, "ok-" + status);
    assert.equal(calls, 2);
    assert.deepEqual(delays, [15_000]);

    let failCalls = 0;
    await assert.rejects(withModelRetry(async () => {
      failCalls++;
      throw await modelHttpError(new Response("private-gateway-trace", { status }));
    }, { sleep: async () => {} }), (err) => {
      assert.equal(err.modelRetryable, true);
      assert.equal(err.modelFailureCode, "upstream_error");
      assert.doesNotMatch(err.message, /private-gateway-trace/);
      return true;
    });
    assert.equal(failCalls, 2);
  }
});
