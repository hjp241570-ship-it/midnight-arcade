import { readResponsesCompletion, ResponsesProtocolError } from "./responses-client.mjs";

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function label(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(value) ? value : null;
}

function remaining(total, known) {
  return total !== null && known !== null && known <= total ? total - known : null;
}

function contentTypeClass(response) {
  if (!response) return null;
  const value = response.headers.get("Content-Type") ?? "";
  if (!value) return "missing";
  if (/(?:^|;)\s*text\/event-stream(?:\s*;|\s*$)/i.test(value)) return "sse";
  if (/(?:^|;)\s*application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|\s*$)/i.test(value)) return "json";
  return "other";
}

function requestContext(context) {
  const updateId = count(context?.updateId);
  const queueWaitMs = count(context?.queueWaitMs);
  const callIndex = count(context?.callIndex);
  const taskId = typeof context?.taskId === "string" &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(context.taskId)
    ? context.taskId.toLowerCase() : null;
  return {
    ...(updateId !== null ? { update_id: updateId } : {}),
    ...(queueWaitMs !== null ? { queue_wait_ms: queueWaitMs } : {}),
    ...(taskId ? { task_id: taskId } : {}),
    ...(callIndex !== null ? { call_index: callIndex } : {}),
  };
}

export async function fetchModelCompletion(source, requestedModel, url, init, context = {}) {
  const started = performance.now();
  let response;
  let data;
  let outcome = "network_error";

  try {
    response = await fetch(url, init);
    if (!response.ok) {
      outcome = "http_error";
      return { response, data: null };
    }

    outcome = "invalid_response_json";
    data = await response.json();
    outcome = "received";
    return { response, data };
  } catch (error) {
    if (error?.name === "TimeoutError") outcome = "timeout";
    if (error?.name === "AbortError") outcome = "aborted";
    throw error;
  } finally {
    const usage = data?.usage;
    const promptTokens = count(usage?.prompt_tokens);
    const hit = count(usage?.prompt_cache_hit_tokens) ?? count(usage?.prompt_tokens_details?.cached_tokens);
    const miss = count(usage?.prompt_cache_miss_tokens);
    const finishReason = label(data?.choices?.[0]?.finish_reason);
    const event = {
      event: "model_usage",
      source,
      ...requestContext(context),
      requested_model: label(requestedModel),
      response_model: label(data?.model),
      outcome,
      http_status: response?.status ?? null,
      elapsed_ms: Math.round(performance.now() - started),
      prompt_tokens: promptTokens,
      prompt_cache_hit_tokens: hit ?? remaining(promptTokens, miss),
      prompt_cache_miss_tokens: miss ?? remaining(promptTokens, hit),
      completion_tokens: count(usage?.completion_tokens),
      reasoning_tokens: count(usage?.completion_tokens_details?.reasoning_tokens),
      finish_reason: finishReason,
      truncated: finishReason === null ? null : finishReason === "length",
    };

    if (source === "telegram") console.log(event);
    else console.log(JSON.stringify(event));
    try { context.onUsage?.(event); } catch {
      if (source === "telegram") console.warn({ event: "model_usage_persist_failed", update_id: event.update_id });
    }
  }
}

export async function fetchResponsesCompletion(source, requestedModel, url, init, context = {}) {
  const started = performance.now();
  let response;
  let failure = null;
  let data;
  let outcome = "network_error";
  const metrics = {
    headers_ms: null,
    content_type_class: null,
    body_mode: null,
    first_byte_ms: null,
    first_event_ms: null,
    first_output_text_ms: null,
    sse_events: 0,
    output_text_deltas: 0,
    received_bytes: 0,
    last_event_category: null,
  };
  try {
    response = await fetch(url, init);
    metrics.headers_ms = Math.max(0, Math.round(performance.now() - started));
    metrics.content_type_class = contentTypeClass(response);
    if (!response.ok) {
      outcome = "http_error";
      // Gateway errors may contain private diagnostics. Do not read or log their bodies.
      return { response, data: null };
    }
    outcome = "invalid_response";
    data = await readResponsesCompletion(response, init?.signal, {
      metrics, startedAt: started,
      limits: source === "evolve" ? context.responseLimits : undefined,
    });
    outcome = "received";
    return { response, data };
  } catch (error) {
    if (error instanceof ResponsesProtocolError) {
      failure = error.failure;
      outcome = error.code === "stream_idle_timeout" ? "idle_timeout" : "protocol_error";
    }
    if (error?.name === "TimeoutError") outcome = "timeout";
    if (error?.name === "AbortError") outcome = "aborted";
    throw error;
  } finally {
    const usage = data?.usage;
    const promptTokens = count(usage?.prompt_tokens);
    const hit = count(usage?.prompt_tokens_details?.cached_tokens);
    const finishReason = label(data?.choices?.[0]?.finish_reason);
    const event = {
      event: "model_usage", source, ...requestContext(context),
      requested_model: label(requestedModel), response_model: label(data?.model),
      outcome, http_status: response?.status ?? null, elapsed_ms: Math.round(performance.now() - started),
      prompt_tokens: promptTokens, prompt_cache_hit_tokens: hit,
      prompt_cache_miss_tokens: remaining(promptTokens, hit),
      completion_tokens: count(usage?.completion_tokens),
      reasoning_tokens: count(usage?.completion_tokens_details?.reasoning_tokens),
      finish_reason: finishReason, truncated: finishReason === null ? null : finishReason === "length",
      ...metrics,
      ...(failure ? { upstream_error_code: failure.code, upstream_retryable: failure.retryable } : {}),
    };
    if (source === "telegram") console.log(event);
    else console.log(JSON.stringify(event));
    try { context.onUsage?.(event); } catch {
      if (source === "telegram") console.warn({ event: "model_usage_persist_failed", update_id: event.update_id });
    }
  }
}
