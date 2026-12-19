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

// Map only fixed Chinese diagnostic terms to fixed English terms. Never retain
// an arbitrary Chinese span, which could be reflected text from the image.
const chineseDiagnostics = new Map([
  ["暂时不能发图片", "image input temporarily unavailable"],
  ["暂时不能发送图片", "image input temporarily unavailable"],
  ["暂时无法接收图片", "image input temporarily unavailable"],
  ["仅支持纯文本", "only text supported"], ["只支持纯文本", "only text supported"],
  ["仅支持文本", "only text supported"], ["只支持文本", "only text supported"],
  ["暂不支持", "unsupported"], ["暂未支持", "unsupported"], ["尚不支持", "unsupported"],
  ["不支持", "unsupported"], ["无法处理", "cannot process"], ["无法接收", "cannot accept"],
  ["不能处理", "cannot process"], ["不能接收", "cannot accept"],
  ["未开放", "unavailable"], ["未启用", "unavailable"], ["不可用", "unavailable"],
  ["无法解析", "cannot parse"], ["解析失败", "parse failed"], ["解码失败", "decode failed"],
  ["无法下载", "cannot download"], ["下载失败", "download failed"],
  ["太大", "too large"], ["过大", "too large"], ["超过限制", "limit exceeded"],
  ["超出限制", "limit exceeded"], ["超限", "limit exceeded"], ["过长", "length exceeded"],
  ["不合法", "invalid"], ["不正确", "invalid"], ["无效", "invalid"], ["错误", "error"],
  ["不能为空", "cannot be empty"], ["未提供", "missing"], ["缺少", "missing"],
  ["上下文", "context"], ["参数", "parameter"], ["字段", "field"], ["未知", "unknown"],
  ["多模态", "multimodal"], ["视觉", "vision"], ["图片", "image"], ["图像", "image"],
  ["链接", "url"], ["地址", "url"], ["格式", "format"], ["类型", "type"],
  ["编码", "encoding"], ["数据", "data"], ["大小", "size"], ["尺寸", "size"],
  ["输入", "input"], ["输出", "output"], ["模型", "model"], ["网关", "gateway"],
  ["请求", "request"], ["纯文本", "text"], ["文本", "text"], ["字符串", "string"],
  ["数组", "array"], ["对象", "object"], ["文件", "file"], ["长度", "length"],
  ["必须", "must"], ["需要", "required"], ["支持", "supported"], ["使用", "use"],
  ["发送", "send"], ["重试", "retry"], ["超时", "timeout"], ["服务", "service"],
  ["客户端", "client"], ["编程", "coding"], ["权限", "permission"], ["余额不足", "quota exceeded"],
]);
const chineseTermPattern = new RegExp([...chineseDiagnostics.keys()].sort((a, b) => b.length - a.length).join("|"), "gu");
function normalizedChineseDiagnostics(text) {
  return text.replace(chineseTermPattern, (term) => " " + chineseDiagnostics.get(term) + " ");
}

function categoryValue(value) {
  const text = normalizedChineseDiagnostics(value.toLowerCase()).replace(/\s+/g, " ");
  if (/image input temporarily unavailable/.test(text)) return "image_input_temporarily_unavailable";
  if (/context.{0,30}(length|limit)|too many tokens/.test(text)) return "context_limit";
  if (/unsupported.{0,40}(param|field)|unknown.{0,20}(param|field)|unrecognized.{0,20}(param|field)|(?:parameter|field).{0,20}unsupported/.test(text)) return "unsupported_parameter";
  if (/(not support|unsupported|does not support|cannot (?:process|accept)).{0,60}(image|vision|multimodal|input_image)|(?:image|vision|multimodal).{0,60}(not support|unsupported|unavailable)|only text supported/.test(text)) return "unsupported_image_input";
  if (/(image|payload|request).{0,30}(too large|size limit|limit exceeded)|image_too_large|request_too_large/.test(text)) return "image_size_limit";
  if (/invalid.{0,30}(image|base64)|(?:image|base64).{0,30}(invalid|decode|parse|format error)/.test(text)) return "invalid_image_data";
  if (/model.{0,30}(not found|unsupported|not support)|model_not_found|unsupported_model/.test(text)) return "unsupported_model";
  return "unspecified";
}

function category(error) {
  // Inspect each field independently. Combining a generic invalid_request_error
  // code with an unrelated mention of an image invents evidence of invalid data.
  for (const value of [error.code, error.type, error.message]) {
    if (typeof value !== "string") continue;
    const result = categoryValue(value);
    if (result !== "unspecified") return result;
  }
  return "unspecified";
}

const safeLiterals = new Set([
  ...parameterParts, ...knownCodes, "input_text", "input_image", "output_text", "refusal",
  "json_object", "json_schema", "auto", "low", "high", "original", "user", "assistant",
  "system", "developer", "base64-encoded", "base64_encoded", "image/jpeg", "image/png", "image/webp",
]);
// An upstream error can reflect arbitrary image/OCR contents. Keep only diagnostic
// vocabulary, rather than assuming every unquoted word is safe to log.
const diagnosticWords = new Set((
  "a an the this that these those is are was were be been being to of for from in on at by with without and or not no only " +
  "it its as than then must should can cannot could does do did may will allowed accepted allow accept supported support " +
  "unsupported invalid valid expected actual received provided supplied found missing required unknown unrecognized unexpected " +
  "parameter parameters field fields value values argument arguments input inputs output outputs image images vision multimodal " +
  "url urls uri uris data content contents type types format formats detail file files text string strings object objects array arrays " +
  "number numbers boolean null undefined empty nonempty base64 encoded encoding decode decoded decoding parse parsed parsing " +
  "payload request requests response responses body bytes byte size length limit limits exceeded maximum minimum max min too large " +
  "small high low context token tokens model models gateway endpoint api error failed failure rejected rejection unable please use " +
  "try retry instead supported supports contain contains containing include includes including require requires set send sending " +
  "fetch fetching download downloading access accessible unavailable forbidden permission denied malformed corrupt corrupted " +
  "unsupported mime media mime_type image_url input_image input_text image/jpeg image/png image/webp http https inline remote " +
  "scheme protocol base response_format json json_object json_schema streaming stream store detail auto original bearer redacted " +
  "unknown_parameter unsupported_parameter invalid_request_error invalid_image_url invalid_base64 invalid_image_format " +
  "image_parse_error image_too_large unsupported_image invalid_image authentication rate quota billing timeout timed out " +
  "extracted extract resource processing process validly supported currently here available because when if but cannot " +
  "more less equal greater smaller larger multiple single one either both such has have had need needs supported service client coding temporarily"
).split(/\s+/));

function messageSummary(value, context) {
  if (typeof value !== "string") return null;
  let text = value.replace(/\\u([0-9a-f]{4})/gi, (_match, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, "/");
  // Remove known credentials and complete request echoes before any truncation.
  const privateValues = [...(context.secrets ?? []), ...(context.requestTexts ?? [])]
    .filter((entry) => typeof entry === "string" && entry.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const entry of privateValues) {
    for (const variant of new Set([entry, encodeURIComponent(entry), JSON.stringify(entry).slice(1, -1)])) {
      text = text.split(variant).join("[redacted]");
    }
  }
  // A body may end halfway through an echoed image; remove the whole remaining tail.
  text = text.replace(/data\s*:\s*image\s*\/[\s\S]*/gi, "[redacted]")
    .replace(/data%3aimage%2f[\s\S]*/gi, "[redacted]");
  if (typeof context.imageDataUrl === "string") {
    const base64 = context.imageDataUrl.slice(context.imageDataUrl.indexOf(",") + 1);
    const prefix = base64.slice(0, 8);
    const index = prefix.length >= 8 ? text.indexOf(prefix) : -1;
    if (index >= 0) text = text.slice(0, index) + "[redacted]";
  }
  text = text.replace(/\b(?:https?|wss?|ftp):\/\/[^\s<>"']+/gi, "[redacted]")
    .replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [redacted]")
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{15,}/g, "[redacted]")
    .replace(/((?:authorization|api[_ -]?key|access[_ -]?token|bot[_ -]?token|secret|password|signature|credential)\s*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[redacted]");
  // Quoted strings are often reflected user values; retain only schema names/enums.
  text = text.replace(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`([^`]*)`/g, (_match, double, single, backtick) => {
    const literal = double ?? single ?? backtick;
    if (safeLiterals.has(literal)) return "'" + literal + "'";
    const parameter = safeParameter(literal);
    return parameter && parameter !== "redacted" ? "'" + parameter + "'" : "[redacted]";
  });
  text = normalizedChineseDiagnostics(text).replace(/[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+/g,
    (token) => safeLiterals.has(token) ? token : "[redacted]")
    .replace(/[A-Za-z0-9+/_=-]{20,}/g,
      (token) => safeLiterals.has(token) ? token : "[redacted]")
    .replace(/\{[\s\S]*/g, "[redacted]")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/[\p{L}\p{N}][\p{L}\p{N}_/-]*/gu, (token) =>
      safeLiterals.has(token) || diagnosticWords.has(token.toLowerCase()) || token === "n" ? token : "[redacted]")
    .replace(/\s+/g, " ").trim();
  return text.length > 320 ? text.slice(0, 319) + "…" : text;
}

export async function readImageErrorDiagnostics(response, requestSignal, redactionContext = {}) {
  const result = { upstream_error_code: null, upstream_error_param: null,
    upstream_error_category: "unspecified", upstream_error_body: "unavailable", upstream_error_message: null };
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
    result.upstream_error_message = messageSummary(error.message, redactionContext);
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
