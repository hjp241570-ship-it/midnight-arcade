const defaultLimits = Object.freeze({
  maxBodyBytes: 2 * 1024 * 1024,
  maxOutputTextBytes: 64 * 1024,
  maxEvents: 4096,
  idleTimeoutMs: null,
});
const absoluteLimits = Object.freeze({
  maxBodyBytes: 8 * 1024 * 1024,
  maxOutputTextBytes: 512 * 1024,
  maxEvents: 32768,
  idleTimeoutMs: 300_000,
});
const encoder = new TextEncoder();

const protocolCodes = new Set([
  "invalid_response", "invalid_response_json", "invalid_utf8", "response_too_large",
  "output_too_large", "too_many_events", "stream_truncated", "response_failed",
  "response_refused", "unsupported_output", "incomplete_output", "missing_body", "stream_idle_timeout",
]);

export class ResponsesProtocolError extends Error {
  constructor(code, failure = null) {
    const safe = protocolCodes.has(code) ? code : "invalid_response";
    super(safe);
    this.name = "ResponsesProtocolError";
    this.code = safe;
    this.failure = failure;
  }
}

export function providerFailure(value) {
  const raw = value?.error ?? value?.response?.error ?? value;
  const code = typeof raw?.code === "string" ? raw.code : typeof raw?.type === "string" ? raw.type : "";
  const categories = {
    server_error: ["模型服务内部错误", true], internal_error: ["模型服务内部错误", true],
    upstream_error: ["模型网关或上游服务失败", true], overloaded: ["模型服务繁忙", true],
    rate_limit_exceeded: ["模型请求被限流", true], rate_limit_error: ["模型请求被限流", true],
    insufficient_quota: ["模型账户额度不足", false], billing_error: ["模型账户计费异常", false],
    invalid_api_key: ["模型凭据无效", false], authentication_error: ["模型认证失败", false],
    permission_denied: ["模型访问权限不足", false], model_not_found: ["所选模型不可用", false],
    context_length_exceeded: ["请求超过模型上下文上限", false],
    content_policy_violation: ["模型内容策略拒绝请求", false],
  };
  const key = Object.hasOwn(categories, code) ? code : "unknown_provider_error";
  const [hint, retryable] = categories[key] ?? ["模型流返回失败事件（上游未提供可识别错误码）", true];
  return { code: key, hint, retryable };
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkedText(text, maximumTextBytes) {
  if (encoder.encode(text).length > maximumTextBytes) throw new ResponsesProtocolError("output_too_large");
  return text;
}

function outputText(response, fallback, refused, maximumTextBytes) {
  if (refused) throw new ResponsesProtocolError("response_refused");
  const pieces = [];
  const output = response.output;
  if (output !== undefined && !Array.isArray(output)) throw new ResponsesProtocolError("invalid_response");
  for (const item of output ?? []) {
    if (!object(item) || item.type !== "message" || item.role !== "assistant") continue;
    if (item.status && item.status !== "completed") throw new ResponsesProtocolError("incomplete_output");
    if (!Array.isArray(item.content)) throw new ResponsesProtocolError("invalid_response");
    for (const part of item.content) {
      if (part?.type === "refusal") throw new ResponsesProtocolError("response_refused");
      if (part?.type === "output_text") {
        if (typeof part.text !== "string") throw new ResponsesProtocolError("invalid_response");
        pieces.push(part.text);
      }
    }
  }
  if (pieces.length) return checkedText(pieces.join(""), maximumTextBytes);
  if (typeof response.output_text === "string") return checkedText(response.output_text, maximumTextBytes);
  // Delta fallback is allowed only after a completed terminal response with no output items.
  if ((!output || output.length === 0) && fallback) return checkedText(fallback, maximumTextBytes);
  throw new ResponsesProtocolError("unsupported_output");
}

function normalized(response, fallback = "", refused = false, maximumTextBytes = defaultLimits.maxOutputTextBytes) {
  if (!object(response)) throw new ResponsesProtocolError("invalid_response");
  if (response.status === "failed" || response.status === "cancelled" || response.error) {
    throw new ResponsesProtocolError("response_failed", providerFailure(response));
  }
  let finishReason;
  let content = "";
  if (response.status === "completed") {
    content = outputText(response, fallback, refused, maximumTextBytes);
    finishReason = "stop";
  } else if (response.status === "incomplete") {
    finishReason = response.incomplete_details?.reason === "content_filter" ? "content_filter" : "length";
    // Incomplete streams must never turn a valid-looking fragment into an executable draft.
  } else {
    throw new ResponsesProtocolError("invalid_response");
  }
  const usage = object(response.usage) ? response.usage : {};
  return {
    model: response.model,
    choices: [{ finish_reason: finishReason, message: { role: "assistant", content } }],
    usage: {
      prompt_tokens: usage.input_tokens,
      prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens },
      completion_tokens: usage.output_tokens,
      completion_tokens_details: { reasoning_tokens: usage.output_tokens_details?.reasoning_tokens },
    },
  };
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { throw new ResponsesProtocolError("invalid_response_json"); }
}

function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function eventCategory(type) {
  if (type === "error" || type === "response.failed") return "error";
  if (type === "response.completed" || type === "response.incomplete") return "terminal";
  if (type === "response.refusal.delta" || type === "response.refusal.done") return "refusal";
  if (type.startsWith("response.reasoning")) return "reasoning";
  if (type.startsWith("response.output_text.")) return "output_text";
  if (type.startsWith("response.function_call") || type.startsWith("response.tool_call")) return "tool";
  if (type.startsWith("response.output_item.") || type.startsWith("response.content_part.")) return "output_metadata";
  if (type === "response.created" || type === "response.in_progress" || type === "response.queued") return "lifecycle";
  return "other";
}

function elapsed(startedAt) {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

export async function readResponsesCompletion(response, signal, diagnostics) {
  if (!response.body) throw new ResponsesProtocolError("missing_body");
  const requestedLimits = diagnostics?.limits;
  const limits = Object.fromEntries(Object.entries(defaultLimits).map(([name, fallback]) => {
    const requested = requestedLimits?.[name];
    const value = Number.isSafeInteger(requested) && requested > 0
      ? Math.min(requested, absoluteLimits[name]) : fallback;
    return [name, value];
  }));
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const streaming = /(?:^|;)\s*text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get("Content-Type") ?? "");
  const startedAt = diagnostics?.startedAt ?? performance.now();
  if (diagnostics?.metrics) diagnostics.metrics.body_mode = streaming ? "sse" : "buffered_json";
  let totalBytes = 0, buffer = "", jsonBody = "", deltaBytes = 0, refused = false, eventCount = 0;
  const deltaParts = [];
  let dataLines = [], eventName = "";
  let terminal = null;
  let rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  let idleTimer = null;
  let rejectIdle;
  const idle = limits.idleTimeoutMs === null ? null : new Promise((_, reject) => { rejectIdle = reject; });
  function armIdleTimer() {
    if (!idle) return;
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      rejectIdle(new ResponsesProtocolError("stream_idle_timeout"));
      void reader.cancel().catch(() => {});
    }, limits.idleTimeoutMs);
  }
  const onAbort = () => {
    rejectAbort(abortError(signal));
    void reader.cancel().catch(() => {});
  };

  function dispatch() {
    const text = dataLines.join("\n");
    const named = eventName;
    dataLines = []; eventName = "";
    if (!text) return;
    if (++eventCount > limits.maxEvents) throw new ResponsesProtocolError("too_many_events");
    if (diagnostics?.metrics) diagnostics.metrics.sse_events = eventCount;
    if (text.trim() === "[DONE]") throw new ResponsesProtocolError("stream_truncated");
    const event = parseJson(text);
    if (!object(event)) throw new ResponsesProtocolError("invalid_response");
    const type = typeof event.type === "string" ? event.type : named;
    if (named && event.type && named !== event.type) throw new ResponsesProtocolError("invalid_response");
    if (diagnostics?.metrics) {
      diagnostics.metrics.first_event_ms ??= elapsed(startedAt);
      diagnostics.metrics.last_event_category = eventCategory(type || "");
    }
    if (type === "error" || type === "response.failed") throw new ResponsesProtocolError("response_failed", providerFailure(event));
    if (type === "response.refusal.delta" || type === "response.refusal.done") refused = true;
    if (type === "response.output_text.delta") {
      if (typeof event.delta !== "string") throw new ResponsesProtocolError("invalid_response");
      deltaBytes += encoder.encode(event.delta).byteLength;
      if (deltaBytes > limits.maxOutputTextBytes) throw new ResponsesProtocolError("output_too_large");
      deltaParts.push(event.delta);
      if (diagnostics?.metrics && event.delta.length) {
        diagnostics.metrics.output_text_deltas++;
        diagnostics.metrics.first_output_text_ms ??= elapsed(startedAt);
      }
    }
    if (type === "response.completed" || type === "response.incomplete") {
      if (!object(event.response) || event.response.status !== type.slice(9)) {
        throw new ResponsesProtocolError("invalid_response");
      }
      terminal = normalized(event.response, deltaParts.join(""), refused, limits.maxOutputTextBytes);
    }
  }

  function line(value) {
    if (value.endsWith("\r")) value = value.slice(0, -1);
    if (!value) return dispatch();
    if (value.startsWith(":")) return;
    const split = value.indexOf(":");
    const field = split < 0 ? value : value.slice(0, split);
    let content = split < 0 ? "" : value.slice(split + 1);
    if (content.startsWith(" ")) content = content.slice(1);
    if (field === "data") dataLines.push(content);
    if (field === "event") eventName = content;
  }

  function decode(bytes, final = false) {
    try { return final ? decoder.decode() : decoder.decode(bytes, { stream: true }); }
    catch { throw new ResponsesProtocolError("invalid_utf8"); }
  }

  try {
    if (signal?.aborted) throw abortError(signal);
    signal?.addEventListener("abort", onAbort, { once: true });
    armIdleTimer();
    for (;;) {
      const pending = [reader.read(), aborted];
      if (idle) pending.push(idle);
      const chunk = await Promise.race(pending);
      if (signal?.aborted) throw abortError(signal);
      if (chunk.done) {
        const tail = decode(undefined, true);
        if (!streaming) return normalized(parseJson(jsonBody + tail), "", false, limits.maxOutputTextBytes);
        buffer += tail;
        if (buffer) line(buffer);
        if (!terminal && dataLines.length) dispatch();
        if (!terminal) throw new ResponsesProtocolError("stream_truncated");
        return terminal;
      }
      armIdleTimer();
      totalBytes += chunk.value.byteLength;
      if (totalBytes > limits.maxBodyBytes) throw new ResponsesProtocolError("response_too_large");
      if (diagnostics?.metrics) {
        diagnostics.metrics.received_bytes = totalBytes;
        diagnostics.metrics.first_byte_ms ??= elapsed(startedAt);
      }
      const text = decode(chunk.value);
      if (!streaming) { jsonBody += text; continue; }
      buffer += text;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const next = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        line(next);
        if (terminal) return terminal;
      }
    }
  } finally {
    if (idleTimer !== null) clearTimeout(idleTimer);
    signal?.removeEventListener("abort", onAbort);
    try { await reader.cancel(); } catch { /* Parsing already owns the safe error. */ }
    reader.releaseLock();
  }
}
