import assert from "node:assert/strict";
import test from "node:test";
import { readImageErrorDiagnostics } from "../src/image-error.mjs";

test("image diagnostics retain only known error codes, schema parameter names and fixed categories", async () => {
  const response = Response.json({ error: { code: "unsupported_value", param: "input[12].content[1].type",
    message: "Unsupported input_image for this model; Bearer private-credential; data:image/png;base64,cHJpdmF0ZQ==" } }, { status: 400 });
  assert.deepEqual(await readImageErrorDiagnostics(response), {
    upstream_error_code: "unsupported_value", upstream_error_param: "input[n].content[n].type",
    upstream_error_category: "unsupported_image_input", upstream_error_body: "json",
    upstream_error_message: "Unsupported input_image for this model; Bearer [redacted]; [redacted]",
  });
});

test("unknown codes, arbitrary parameter names, secrets and image data cannot enter diagnostics", async () => {
  for (const param of ["Authorization", "input.private_token", "https://example.org/?token=private", { token: "private" }]) {
    const result = await readImageErrorDiagnostics(Response.json({ error: {
      code: "sk-private-secret", type: "private-type", param, message: "private-upstream-body data:image/png;base64,cHJpdmF0ZQ==",
    } }));
    assert.equal(result.upstream_error_code, "redacted");
    assert.equal(result.upstream_error_param, "redacted");
    assert.doesNotMatch(JSON.stringify(result), /private|Authorization|https:|base64|cHJpdmF0ZQ/);
  }
});

test("image diagnostics preserve explanatory text alongside fixed rejection categories", async () => {
  for (const [message, expected] of [
    ["Unknown parameter: detail", "unsupported_parameter"],
    ["Invalid base64 image payload", "invalid_image_data"],
    ["Image too large", "image_size_limit"],
    ["Context length exceeded", "context_limit"],
    ["Model not found", "unsupported_model"],
  ]) {
    const result = await readImageErrorDiagnostics(Response.json({ error: { message, param: "detail" } }));
    assert.equal(result.upstream_error_category, expected);
    assert.equal(result.upstream_error_param, "detail");
    assert.equal(result.upstream_error_message, message);
  }
});

test("error summaries redact known credentials and request echoes before enforcing their length limit", async () => {
  const secret = "fixture-secret-for-diagnostic-redaction-test";
  const caption = "private screenshot question";
  const imageDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAprivate";
  for (const message of [
    "Invalid input: " + secret + " " + encodeURIComponent(secret) + " " + caption,
    "Rejected https://example.org/image?token=short-token Bearer short-token api_key=another-token",
    "Bad image: " + imageDataUrl.slice(0, 35),
    'Bad image: data:image\\/png;base64,iVBORw0KGgoAAAprivate',
    "Bad image: data%3Aimage%2Fpng%3Bbase64%2CiVBORw0KGgoAAAprivate",
    "Bad image bytes: iVBORw0KGgoAAAprivate",
    "Unknown field 'private-user-value' in request; expected 'input_image' at 'input[12].content[3].image_url'",
    "Rejected user@example.org from 192.168.1.12; bot=12345678:ABCDEFGHIJKLMNOPQRSTUV",
    "Invalid request " + "x".repeat(305) + " " + secret,
  ]) {
    const result = await readImageErrorDiagnostics(Response.json({ error: { message } }), undefined,
      { secrets: [secret], requestTexts: [caption], imageDataUrl });
    assert.ok(result.upstream_error_message.length <= 320);
    assert.doesNotMatch(result.upstream_error_message,
      /key\.with|key\.with-special|private|iVBOR|short-token|another-token|example\.org|user@|192\.168|ABCDEFGHIJKLMNOP|data:image/);
  }
});

test("a useful generic rejection summary survives without a parameter name and without logging raw user values", async () => {
  const result = await readImageErrorDiagnostics(Response.json({ error: { code: "invalid_request_error",
    message: "Expected image_url to be a string; received an object containing 'private caption'." } }));
  assert.equal(result.upstream_error_code, "invalid_request_error");
  assert.equal(result.upstream_error_param, null);
  assert.equal(result.upstream_error_message,
    "Expected image_url to be a string; received an object containing [redacted].");
});

test("Chinese diagnostics retain fixed technical meanings without exposing arbitrary Chinese text", async () => {
  for (const [message, category, fragment] of [
    ["今天暂时不能发图片哦，换成文字描述再发一次就行～", "image_input_temporarily_unavailable", "image input temporarily unavailable"],
    ["暂不支持图片输入，请发送纯文本～", "unsupported_image_input", "unsupported image input"],
    ["图片输入未开放，请使用文本～", "unsupported_image_input", "image input unavailable"],
    ["只支持纯文本，请重试～", "unsupported_image_input", "only text supported"],
    ["图片格式错误，请重试～", "invalid_image_data", "image format error"],
    ["图片数据解析失败，请重试～", "invalid_image_data", "image data parse failed"],
    ["图片太大，超过限制～", "image_size_limit", "image too large"],
    ["未知参数，请检查～", "unsupported_parameter", "unknown parameter"],
    ["参数不支持，请检查～", "unsupported_parameter", "parameter unsupported"],
    ["上下文过长，请重试～", "context_limit", "context length exceeded"],
    ["中文私密内容，个人隐私文字～", "unspecified", "[redacted]"],
  ]) {
    const result = await readImageErrorDiagnostics(Response.json({ error: { code: "invalid_request_error", message } }));
    assert.equal(result.upstream_error_category, category);
    assert.ok(result.upstream_error_message.includes(fragment), result.upstream_error_message);
    assert.doesNotMatch(result.upstream_error_message, /[\p{Script=Han}]/u);
  }
});

test("a temporary image pause is distinct from unsupported image capabilities or invalid bytes", async () => {
  for (const phrase of ["暂时不能发图片", "暂时不能发送图片", "暂时无法接收图片"]) {
    const result = await readImageErrorDiagnostics(Response.json({ error: { code: "invalid_request_error", message: phrase } }));
    assert.equal(result.upstream_error_category, "image_input_temporarily_unavailable");
    assert.equal(result.upstream_error_message, "image input temporarily unavailable");
  }
});

test("generic invalid request identifiers do not turn an unrelated image mention into invalid image data", async () => {
  for (const code of ["invalid_request_error", "invalid_request", null]) {
    for (const type of ["invalid_request_error", "invalid_request", null]) {
      for (const message of ["这张图片很漂亮，请稍后～", "Image request rejected", "unknown image condition"]) {
        const result = await readImageErrorDiagnostics(Response.json({ error: { code, type, message } }));
        assert.equal(result.upstream_error_category, "unspecified");
      }
    }
  }
  for (const error of [
    { code: "invalid_request_error", message: "图片解析失败，请重新发送～" },
    { code: "invalid_image_url", message: "Image request rejected" },
    { type: "invalid_image_format", message: "Image request rejected" },
  ]) {
    const result = await readImageErrorDiagnostics(Response.json({ error }));
    assert.equal(result.upstream_error_category, "invalid_image_data");
  }
});

test("Chinese diagnostic terms inside credentials and request echoes are removed before normalization", async () => {
  const secret = "图片模型密钥", request = "图片输入未开放，私密问题";
  const result = await readImageErrorDiagnostics(Response.json({ error: {
    message: `错误：${secret}；${request}；参数格式错误`,
  } }), undefined, { secrets: [secret], requestTexts: [request] });
  assert.doesNotMatch(result.upstream_error_message, /image|model|unavailable|[\p{Script=Han}]/u);
  assert.match(result.upstream_error_message, /parameter format error/);
});

test("missing, structured and control-bearing messages remain safe and bounded", async () => {
  for (const message of [null, undefined, { token: "private" }, ["private"]]) {
    const result = await readImageErrorDiagnostics(Response.json({ error: { message } }));
    assert.equal(result.upstream_error_message, null);
  }
  const result = await readImageErrorDiagnostics(Response.json({ error: { message: "Invalid\ninput\u202e: " + "invalid ".repeat(300) } }));
  assert.ok(result.upstream_error_message.length <= 320);
  assert.doesNotMatch(result.upstream_error_message, /[\r\n\u202e]/);
  assert.ok(result.upstream_error_message.endsWith("…"));
});

test("unquoted OCR contents, arbitrary strings and image byte arrays are not treated as diagnostic prose", async () => {
  const result = await readImageErrorDiagnostics(Response.json({ error: {
    message: "Invalid image: MyPrivateBankName 用户图片文字 985764 [137,80,78,71] `private caption`; expected input_image",
  } }));
  assert.match(result.upstream_error_message, /Invalid image:/);
  assert.match(result.upstream_error_message, /expected input_image/);
  assert.doesNotMatch(result.upstream_error_message, /MyPrivateBankName|用户图片文字|985764|137|80|78|71|private caption/);
});

test("non-JSON and unexpected error envelopes cannot escape into logs", async () => {
  for (const body of ["<html>private-provider-error</html>", '{"error":"private-error"}', '{"message":"private-error"}']) {
    const result = await readImageErrorDiagnostics(new Response(body));
    assert.ok(["not_json", "no_error_object"].includes(result.upstream_error_body));
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test("diagnostics bound both declared and actual bytes and cancel oversized streams", async () => {
  const declared = await readImageErrorDiagnostics(new Response("private", { headers: { "Content-Length": "9000" } }));
  assert.equal(declared.upstream_error_body, "too_large");
  let cancelled = false;
  const actual = await readImageErrorDiagnostics(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(8193)); },
    cancel() { cancelled = true; },
  })));
  assert.equal(actual.upstream_error_body, "too_large");
  assert.equal(cancelled, true);
});

test("a stalled diagnostic body times out and cancels without replacing the primary HTTP failure", async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms) => { assert.equal(ms, 1500); return controller.signal; });
  let cancelled = false;
  const pending = readImageErrorDiagnostics(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  controller.abort();
  assert.equal((await pending).upstream_error_body, "timeout");
  assert.equal(cancelled, true);
});
