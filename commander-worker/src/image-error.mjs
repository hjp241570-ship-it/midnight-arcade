const maximumBytes = 8192;
const knownCodes = new Set([
  "invalid_request_error", "invalid_request", "bad_request", "validation_error",
  "unsupported_value", "unsupported_parameter", "unknown_parameter", "invalid_parameter",
  "invalid_argument", "invalid_value", "invalid_image_url", "invalid_base64",
  "invalid_image_format", "image_parse_error", "image_too_large", "unsupported_image",
  "invalid_image", "context_length_exceeded", "request_too_large", "model_not_found",
  "model_not_supported", "unsupported_model", "permission_denied", "unsupported_content_type",
  "invalid_content_type", "authentication_error", "rate_limit_exceeded", "server_error",
]);
const parameterParts = new Set([
  "input", "messages", "content", "image_url", "file_id", "file_data", "type", "detail",
  "text", "format", "response_format", "max_output_tokens", "max_tokens", "model", "stream",
  "store", "instructions", "reasoning", "effort", "temperature", "top_p", "tools",
]);

function safeParameter(value) {
  if (value == null) return null;
  if (typeof value !== "string" || value.length > 160) return "redacted";
  const normalized = value.replace(/\[(\d{1,4})\]/g, ".$1");
  const parts = normalized.split(".");
  if (!parts.length || parts.some((part) => !parameterParts.has(part) && !/^\d{1,4}$/.test(part))) return "redacted";
  return parts.map((part) => /^\d+$/.test(part) ? "[n]" : part).join(".").replace(/\.\[n\]/g, "[n]");
}

function category(error) {
  // Messages are inspected only in memory; only these fixed labels may leave this function.
  const text = [error.code, error.type, error.message].filter((value) => typeof value === "string").join(" ").toLowerCase();
  if (/context.{0,30}(length|limit)|too many tokens/.test(text)) return "context_limit";
  if (/unsupported.{0,40}(param|field)|unknown.{0,20}(param|field)|unrecognized.{0,20}(param|field)/.test(text)) return "unsupported_parameter";
  if (/(not support|unsupported|does not support).{0,60}(image|vision|multimodal|input_image)|(?:image|vision|multimodal).{0,60}(not support|unsupported)/.test(text)) return "unsupported_image_input";
  if (/(image|payload|request).{0,30}(too large|size limit)|image_too_large|request_too_large/.test(text)) return "image_size_limit";
  if (/invalid.{0,30}(image|base64)|(?:image|base64).{0,30}(invalid|decode|parse)/.test(text)) return "invalid_image_data";
  if (/model.{0,30}(not found|unsupported|not support)|model_not_found|unsupported_model/.test(text)) return "unsupported_model";
  return "unspecified";
}

export async function readImageErrorDiagnostics(response, requestSignal) {
  const result = { upstream_error_code: null, upstream_error_param: null,
    upstream_error_category: "unspecified", upstream_error_body: "unavailable" };
  let reader, complete = false, abortHandler;
  const signal = AbortSignal.any([AbortSignal.timeout(1500), ...(requestSignal ? [requestSignal] : [])]);
  try {
    if (Number(response.headers.get("Content-Length")) > maximumBytes) {
      result.upstream_error_body = "too_large";
      response.body?.cancel().catch(() => {});
      return result;
    }
    reader = response.body?.getReader();
    if (!reader) return result;
    const aborted = new Promise((_, reject) => {
      abortHandler = () => reject(new DOMException("Diagnostic timeout", "TimeoutError"));
      if (signal.aborted) abortHandler();
      else signal.addEventListener("abort", abortHandler, { once: true });
    });
    const bytes = new Uint8Array(maximumBytes);
    let length = 0;
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), aborted]);
      if (done) { complete = true; break; }
      if (!(value instanceof Uint8Array) || length + value.length > maximumBytes) {
        result.upstream_error_body = "too_large";
        return result;
      }
      bytes.set(value, length);
      length += value.length;
    }
    let body;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))); }
    catch { result.upstream_error_body = "not_json"; return result; }
    const error = body?.error;
    if (!error || typeof error !== "object" || Array.isArray(error)) {
      result.upstream_error_body = "no_error_object";
      return result;
    }
    result.upstream_error_body = "json";
    result.upstream_error_code = error.code == null ? null : knownCodes.has(error.code) ? error.code : "redacted";
    result.upstream_error_param = safeParameter(error.param);
    result.upstream_error_category = category(error);
    return result;
  } catch {
    result.upstream_error_body = signal.aborted ? "timeout" : "unavailable";
    return result;
  } finally {
    if (abortHandler) signal.removeEventListener("abort", abortHandler);
    if (reader) {
      if (!complete) reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
