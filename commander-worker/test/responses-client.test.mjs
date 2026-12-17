import assert from "node:assert/strict";
import test from "node:test";
import { readResponsesCompletion, ResponsesProtocolError } from "../src/responses-client.mjs";
import { fetchModelCompletion, fetchResponsesCompletion } from "../src/model-usage.mjs";

const encoder = new TextEncoder();
const reply = JSON.stringify({ reply: "你好，雨窗边的橘猫。", proposal: null });

function completed(text = reply, extra = {}) {
  return {
    status: "completed", model: "gpt-6.1-sol",
    output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30,
      output_tokens_details: { reasoning_tokens: 4 } },
    ...extra,
  };
}

function event(type, value = {}) { return { type, ...value }; }

function stream(events, { chunkSize = 70000, crlf = false, multiline = false, finish = true, onCancel,
  contentType = "text/event-stream; charset=utf-8" } = {}) {
  const eol = crlf ? "\r\n" : "\n";
  const text = events.map((value) => {
    if (typeof value === "string") return "data: " + value + eol + eol;
    const json = JSON.stringify(value, null, multiline ? 2 : undefined);
    return ": keepalive" + eol + "event: " + value.type + eol +
      json.split("\n").map((line) => "data: " + line).join(eol) + eol + eol;
  }).join("");
  const bytes = encoder.encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
      if (finish) controller.close();
    },
    cancel() { onCancel?.(); },
  }), { headers: { "Content-Type": contentType } });
}

function delayedStream(chunks, { delayMs = 0, contentType = "text/event-stream; charset=utf-8", onCancel } = {}) {
  let index = 0;
  let cancelled = false;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  return new Response(new ReadableStream({
    async pull(controller) {
      if (cancelled) return;
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const waitMs = typeof delayMs === "function" ? delayMs(index) : delayMs;
      if (waitMs) await wait(waitMs);
      if (cancelled) return;
      controller.enqueue(typeof chunks[index] === "string" ? encoder.encode(chunks[index]) : chunks[index]);
      index++;
    },
    cancel() {
      cancelled = true;
      onCancel?.();
    },
  }), { headers: { "Content-Type": contentType } });
}

function protocol(code) {
  return (error) => error instanceof ResponsesProtocolError && error.code === code && error.message === code;
}

test("SSE handles Chinese UTF-8 split at every byte and CRLF multiline data", async () => {
  const response = stream([
    event("response.created", { response: { status: "in_progress" } }),
    event("response.output_text.delta", { delta: "中文字符" }),
    event("response.completed", { response: completed() }),
  ], { chunkSize: 1, crlf: true, multiline: true });
  const data = await readResponsesCompletion(response);
  assert.equal(data.choices[0].message.content, reply);
  assert.equal(data.choices[0].finish_reason, "stop");
  assert.equal(data.model, "gpt-6.1-sol");
});

test("terminal output is authoritative and reasoning/tool content is ignored", async () => {
  const data = await readResponsesCompletion(stream([
    event("response.reasoning_text.delta", { delta: "private reasoning" }),
    event("response.output_text.delta", { delta: "stale draft fragment" }),
    event("response.function_call_arguments.delta", { delta: '{"execute":true}' }),
    event("response.completed", { response: completed(reply, { output: [
      { type: "reasoning", summary: [{ text: "private reasoning" }] },
      { type: "function_call", arguments: '{"execute":true}' },
      { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply }] },
    ] }) }),
  ]));
  assert.equal(data.choices[0].message.content, reply);
  assert.doesNotMatch(JSON.stringify(data), /private reasoning|execute|stale/);
});

test("completed response without output items may use collected text deltas", async () => {
  const data = await readResponsesCompletion(stream([
    event("response.output_text.delta", { delta: reply.slice(0, 10) }),
    event("response.output_text.delta", { delta: reply.slice(10) }),
    event("response.completed", { response: completed(undefined, { output: [] }) }),
  ]));
  assert.equal(data.choices[0].message.content, reply);
});

test("standard JSON Responses objects normalize text and usage", async () => {
  const data = await readResponsesCompletion(Response.json(completed()));
  assert.equal(data.choices[0].message.content, reply);
  assert.deepEqual(data.usage, {
    prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens: 30,
    completion_tokens_details: { reasoning_tokens: 4 },
  });
  const aggregate = await readResponsesCompletion(Response.json(completed(undefined, { output: [], output_text: reply })));
  assert.equal(aggregate.choices[0].message.content, reply);
});

test("incomplete results never expose an apparently valid draft as completed", async () => {
  for (const [reason, finish] of [["max_output_tokens", "length"], ["content_filter", "content_filter"]]) {
    const data = await readResponsesCompletion(stream([
      event("response.output_text.delta", { delta: '{"reply":"run","proposal":{"summary":"x","prompt":"execute"}}' }),
      event("response.incomplete", { response: completed(undefined, { status: "incomplete", incomplete_details: { reason } }) }),
    ]));
    assert.equal(data.choices[0].finish_reason, finish);
    assert.equal(data.choices[0].message.content, "");
  }
});

test("failed/error events return fixed safe errors without upstream text", async () => {
  for (const value of [
    event("response.failed", { response: { status: "failed", error: { message: "private-key-and-prompt" } } }),
    event("error", { message: "private-key-and-prompt" }),
  ]) {
    await assert.rejects(readResponsesCompletion(stream([value])), protocol("response_failed"));
  }
  await assert.rejects(readResponsesCompletion(Response.json({ status: "failed", error: { message: "private" } })),
    protocol("response_failed"));
});

test("refusal content and refusal stream events cannot become successful JSON", async () => {
  const refused = completed(undefined, { output: [{ type: "message", role: "assistant", status: "completed",
    content: [{ type: "refusal", refusal: "private refusal" }] }] });
  await assert.rejects(readResponsesCompletion(Response.json(refused)), protocol("response_refused"));
  await assert.rejects(readResponsesCompletion(stream([
    event("response.refusal.delta", { delta: "private refusal" }),
    event("response.completed", { response: completed() }),
  ])), protocol("response_refused"));
});

test("EOF or DONE without a terminal completed event is a truncated stream", async () => {
  for (const tail of [[], ["[DONE]"]]) {
    await assert.rejects(readResponsesCompletion(stream([
      event("response.output_text.delta", { delta: reply }), ...tail,
    ])), protocol("stream_truncated"));
  }
});

test("terminal event with mismatched status or incomplete message is rejected", async () => {
  await assert.rejects(readResponsesCompletion(stream([
    event("response.completed", { response: completed(undefined, { status: "in_progress" }) }),
  ])), protocol("invalid_response"));
  await assert.rejects(readResponsesCompletion(Response.json(completed(undefined, {
    output: [{ type: "message", role: "assistant", status: "incomplete", content: [{ type: "output_text", text: reply }] }],
  }))), protocol("incomplete_output"));
});

test("tool-only output cannot use text deltas as an executable fallback", async () => {
  await assert.rejects(readResponsesCompletion(stream([
    event("response.output_text.delta", { delta: reply }),
    event("response.completed", { response: completed(undefined, { output: [{ type: "function_call", arguments: reply }] }) }),
  ])), protocol("unsupported_output"));
});

test("reader is cancelled promptly after terminal completion even if stream remains open", async () => {
  let cancelled = 0;
  const response = stream([event("response.completed", { response: completed() })], {
    finish: false, onCancel: () => cancelled++,
  });
  const data = await readResponsesCompletion(response);
  assert.equal(data.choices[0].finish_reason, "stop");
  assert.equal(cancelled, 1);
  assert.equal(response.body.locked, false);
});

test("opt-in idle timeout resets for each arriving chunk and is cleared after completion", async () => {
  const created = 'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress"}}\n\n';
  const completedEvent = "event: response.completed\ndata: " + JSON.stringify({
    type: "response.completed", response: completed(),
  }) + "\n\n";
  let cancelled = 0;
  const data = await readResponsesCompletion(delayedStream([created, completedEvent], {
    delayMs: 5, onCancel: () => cancelled++,
  }), undefined, { limits: { idleTimeoutMs: 30 } });
  assert.equal(data.choices[0].finish_reason, "stop");
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(cancelled, 1);
});

test("opt-in idle timeout aborts a stalled SSE stream and releases the reader", async () => {
  let cancelled = 0;
  const response = delayedStream([
    'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress"}}\n\n',
    'event: response.completed\ndata: ' + JSON.stringify({ type: "response.completed", response: completed() }) + "\n\n",
  ], { delayMs: (index) => index === 0 ? 1 : 60, onCancel: () => cancelled++ });
  await assert.rejects(readResponsesCompletion(response, undefined, { limits: { idleTimeoutMs: 15 } }),
    protocol("stream_idle_timeout"));
  assert.equal(response.body.locked, false);
  assert.equal(cancelled, 1);
});

test("opt-in idle timeout applies to buffered JSON bodies and external abort still wins", async () => {
  const body = JSON.stringify(completed());
  await assert.rejects(readResponsesCompletion(delayedStream([body.slice(0, 20), body.slice(20)], {
    delayMs: (index) => index === 0 ? 1 : 60, contentType: "application/json",
  }), undefined, { limits: { idleTimeoutMs: 15 } }), protocol("stream_idle_timeout"));

  const controller = new AbortController();
  const response = delayedStream([body], { delayMs: 60, contentType: "application/json" });
  const promise = readResponsesCompletion(response, controller.signal, { limits: { idleTimeoutMs: 100 } });
  setTimeout(() => controller.abort(new DOMException("fixture abort", "AbortError")), 15);
  await assert.rejects(promise, (error) => error.name === "AbortError");
});

test("malformed JSON and invalid UTF-8 yield bounded protocol errors", async () => {
  await assert.rejects(readResponsesCompletion(new Response("private-not-json")), protocol("invalid_response_json"));
  await assert.rejects(readResponsesCompletion(new Response(new Uint8Array([0xff]), {
    headers: { "Content-Type": "text/event-stream" },
  })), protocol("invalid_utf8"));
  await assert.rejects(readResponsesCompletion(new Response(null)), protocol("missing_body"));
});

test("body and output text byte limits reject oversized upstream data", async () => {
  await assert.rejects(readResponsesCompletion(new Response("x".repeat(2 * 1024 * 1024 + 1))), protocol("response_too_large"));
  await assert.rejects(readResponsesCompletion(Response.json(completed("猫".repeat(22000)))), protocol("output_too_large"));
  await assert.rejects(readResponsesCompletion(stream([
    event("response.output_text.delta", { delta: "猫".repeat(22000) }),
  ])), protocol("output_too_large"));
});

test("too many SSE events cannot keep the parser busy indefinitely", async () => {
  await assert.rejects(readResponsesCompletion(stream(Array.from({ length: 4097 }, () => event("response.in_progress")))),
    protocol("too_many_events"));
});

test("large site edit streams get an opt-in larger budget while Telegram retains defaults", async (t) => {
  const logs = [];
  t.mock.method(console, "log", (entry) => logs.push(entry));
  const text = "x".repeat(96 * 1024);
  const events = [
    event("response.in_progress", { padding: "p".repeat(2 * 1024 * 1024) }),
    ...Array.from({ length: 5000 }, () => event("response.in_progress")),
    event("response.output_text.delta", { delta: text }),
    event("response.completed", { response: completed(undefined, { output: [] }) }),
  ];
  t.mock.method(globalThis, "fetch", async () => stream(events));
  const limits = { maxBodyBytes: 4 * 1024 * 1024, maxOutputTextBytes: 128 * 1024, maxEvents: 6000 };
  const result = await fetchResponsesCompletion("evolve", "gpt-6-astra", "https://fixture.invalid", {}, {
    responseLimits: limits,
  });
  assert.equal(result.data.choices[0].message.content.length, text.length);
  await assert.rejects(fetchResponsesCompletion("telegram", "gpt-6-astra", "https://fixture.invalid", {}, {
    responseLimits: limits,
  }), protocol("response_too_large"));
  assert.equal(logs.length, 2);
});

test("abort and timeout interrupt a stalled body and release its reader", async () => {
  for (const name of ["AbortError", "TimeoutError"]) {
    const controller = new AbortController();
    const response = new Response(new ReadableStream({ start() {} }), {
      headers: { "Content-Type": "text/event-stream" },
    });
    const promise = readResponsesCompletion(response, controller.signal);
    controller.abort(new DOMException("safe fixture", name));
    await assert.rejects(promise, (error) => error.name === name);
    assert.equal(response.body.locked, false);
  }
});

test("non-success HTTP bodies stay unread and telemetry contains no credentials or content", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(entry));
  const response = new Response("private-response-body", { status: 401 });
  t.mock.method(globalThis, "fetch", async () => response);
  const result = await fetchResponsesCompletion("telegram", "gpt-6.1-sol", "https://fixture.invalid/v1/responses?secret=private-key", {
    method: "POST", headers: { Authorization: "Bearer private-key" }, body: "private-prompt",
  });
  assert.equal(result.response, response);
  assert.equal(result.data, null);
  assert.equal(response.bodyUsed, false);
  assert.equal(events[0].outcome, "http_error");
  assert.equal(events[0].http_status, 401);
  assert.doesNotMatch(JSON.stringify(events), /private|Authorization|fixture|secret/);
});

test("Responses usage telemetry maps cache and reasoning counts while preserving known zero", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(entry));
  t.mock.method(globalThis, "fetch", async () => stream([
    event("response.completed", { response: completed(undefined, { usage: {
      input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 30,
      output_tokens_details: { reasoning_tokens: 4 },
    } }) }),
  ]));
  const result = await fetchResponsesCompletion("telegram", "gpt-6.1-sol", "https://fixture.invalid/v1/responses", {});
  assert.equal(result.data.choices[0].message.content, reply);
  assert.equal(events.length, 1);
  assert.equal(events[0].prompt_tokens, 100);
  assert.equal(events[0].prompt_cache_hit_tokens, 0);
  assert.equal(events[0].prompt_cache_miss_tokens, 100);
  assert.equal(events[0].completion_tokens, 30);
  assert.equal(events[0].reasoning_tokens, 4);
  assert.equal(events[0].response_model, "gpt-6.1-sol");
  assert.equal(events[0].finish_reason, "stop");
  assert.equal(events[0].truncated, false);
  assert.doesNotMatch(JSON.stringify(events), /橘猫|proposal|fixture/);
});

test("Telegram model telemetry correlates update IDs and queue delay without logging content", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(entry));
  let call = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (call++ === 0) return stream([
      event("response.completed", { response: completed() }),
    ]);
    return Response.json({ model: "deepseek-flash", usage: { prompt_tokens: 2, completion_tokens: 1 }, choices: [
      { finish_reason: "stop", message: { content: "private-reply" } },
    ] });
  });

  await fetchResponsesCompletion("telegram", "gpt-6.1-sol", "https://fixture.invalid/v1/responses", {
    body: "private-prompt",
  }, { updateId: 296618924, queueWaitMs: 431 });
  await fetchModelCompletion("telegram", "deepseek-flash", "https://fixture.invalid/v1/chat/completions", {
    body: "private-prompt",
  }, { updateId: 296618925, queueWaitMs: 932 });

  assert.deepEqual(events.map(({ update_id, queue_wait_ms }) => [update_id, queue_wait_ms]), [
    [296618924, 431], [296618925, 932],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private-prompt|private-reply|fixture/);
});

test("Responses timing telemetry records safe phase markers and event categories", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(entry));
  t.mock.method(globalThis, "fetch", async () => stream([
    event("response.reasoning_text.delta", { delta: "private reasoning" }),
    event("response.output_text.delta", { delta: reply }),
    event("response.completed", { response: completed() }),
  ]));
  await fetchResponsesCompletion("telegram", "gpt-6.1-sol", "https://fixture.invalid", {});
  const entry = events[0];
  assert.equal(entry.content_type_class, "sse");
  assert.equal(entry.body_mode, "sse");
  assert.ok(Number.isSafeInteger(entry.headers_ms));
  assert.ok(Number.isSafeInteger(entry.first_byte_ms));
  assert.ok(Number.isSafeInteger(entry.first_event_ms));
  assert.ok(Number.isSafeInteger(entry.first_output_text_ms));
  assert.ok(entry.headers_ms <= entry.first_byte_ms);
  assert.ok(entry.first_event_ms <= entry.first_output_text_ms);
  assert.equal(entry.sse_events, 3);
  assert.equal(entry.output_text_deltas, 1);
  assert.ok(entry.received_bytes > 0);
  assert.equal(entry.last_event_category, "terminal");
  assert.doesNotMatch(JSON.stringify(events), /private reasoning|你好|proposal|fixture/);
});

test("Responses timeout telemetry locates an empty stream versus a stalled JSON fallback", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(entry));
  let call = 0;
  t.mock.method(globalThis, "fetch", async () => call++ === 0
    ? stream([], { finish: false })
    : stream([event("response.reasoning_text.delta", { delta: "must never be logged" })], {
      finish: false, contentType: "application/json",
    }));
  async function timeoutCall() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("fixture timeout", "TimeoutError")), 40);
    try {
      await assert.rejects(fetchResponsesCompletion("telegram", "gpt-6-astra", "https://fixture.invalid", {
        signal: controller.signal,
      }), (error) => error.name === "TimeoutError");
    } finally {
      clearTimeout(timer);
    }
  }
  await timeoutCall();
  await timeoutCall();

  const [empty, fallback] = events;
  assert.equal(empty.outcome, "timeout");
  assert.equal(empty.content_type_class, "sse");
  assert.equal(empty.body_mode, "sse");
  assert.equal(empty.headers_ms >= 0, true);
  assert.equal(empty.first_byte_ms, null);
  assert.equal(empty.first_event_ms, null);
  assert.equal(empty.first_output_text_ms, null);
  assert.equal(empty.sse_events, 0);
  assert.equal(empty.received_bytes, 0);

  assert.equal(fallback.outcome, "timeout");
  assert.equal(fallback.content_type_class, "json");
  assert.equal(fallback.body_mode, "buffered_json");
  assert.ok(Number.isSafeInteger(fallback.first_byte_ms));
  assert.equal(fallback.first_event_ms, null);
  assert.equal(fallback.first_output_text_ms, null);
  assert.equal(fallback.sse_events, 0);
  assert.ok(fallback.received_bytes > 0);
  assert.equal(fallback.last_event_category, null);
  assert.doesNotMatch(JSON.stringify(events), /must never be logged|private|fixture/);
});

test("Responses telemetry distinguishes truncation and unknown usage from zero", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(JSON.parse(entry)));
  t.mock.method(globalThis, "fetch", async () => Response.json({
    model: "gpt-6.3-astra", status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
  }));
  await fetchResponsesCompletion("evolve", "gpt-6.3-astra", "https://fixture.invalid", {});
  assert.equal(events[0].prompt_tokens, null);
  assert.equal(events[0].prompt_cache_hit_tokens, null);
  assert.equal(events[0].completion_tokens, null);
  assert.equal(events[0].truncated, true);
});

test("protocol failure and fetch timeout or abort produce safe telemetry outcomes", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(entry));
  const errors = [new DOMException("private timeout", "TimeoutError"), new DOMException("private abort", "AbortError")];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (calls++ === 0) return stream(["[DONE]"]);
    throw errors[calls - 2];
  });
  const call = () => fetchResponsesCompletion("telegram", "gpt-6.1-sol", "https://fixture.invalid", {});
  await assert.rejects(call(), protocol("stream_truncated"));
  await assert.rejects(call(), (error) => error.name === "TimeoutError");
  await assert.rejects(call(), (error) => error.name === "AbortError");
  assert.deepEqual(events.map((entry) => entry.outcome), ["protocol_error", "timeout", "aborted"]);
  assert.doesNotMatch(JSON.stringify(events), /private|fixture/);
});

test("idle stream failures have a safe telemetry outcome", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(entry));
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ start() {} }), {
    headers: { "Content-Type": "text/event-stream" },
  }));
  await assert.rejects(fetchResponsesCompletion("evolve", "gpt-6-astra", "https://fixture.invalid", {
    signal: AbortSignal.timeout(1000),
  }, { responseLimits: { idleTimeoutMs: 10 } }), protocol("stream_idle_timeout"));
  const eventEntry = JSON.parse(events[0]);
  assert.equal(eventEntry.outcome, "idle_timeout");
  assert.equal(eventEntry.response_model, null);
});

test("Telegram ignores an evolve-only idle timeout override", async (t) => {
  const events = [];
  t.mock.method(console, "log", (entry) => events.push(entry));
  const first = 'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress"}}\n\n';
  const second = 'event: response.completed\ndata: ' + JSON.stringify({ type: "response.completed", response: completed() }) + "\n\n";
  t.mock.method(globalThis, "fetch", async () => delayedStream([first, second], {
    delayMs: (index) => index === 0 ? 0 : 40,
  }));
  const result = await fetchResponsesCompletion("telegram", "gpt-6.1-sol", "https://fixture.invalid", {}, {
    responseLimits: { idleTimeoutMs: 5 },
  });
  assert.equal(result.data.choices[0].finish_reason, "stop");
  assert.equal(events[0].outcome, "received");
});
