import assert from "node:assert/strict";
import test from "node:test";
import { readImageErrorDiagnostics } from "../src/image-error.mjs";

test("image diagnostics retain only known error codes, schema parameter names and fixed categories", async () => {
  const response = Response.json({ error: { code: "unsupported_value", param: "input[12].content[1].type",
    message: "Unsupported input_image for this model; Bearer private-credential; data:image/png;base64,cHJpdmF0ZQ==" } }, { status: 400 });
  assert.deepEqual(await readImageErrorDiagnostics(response), {
    upstream_error_code: "unsupported_value", upstream_error_param: "input[n].content[n].type",
    upstream_error_category: "unsupported_image_input", upstream_error_body: "json",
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

test("image diagnostics identify common rejection categories without exposing the upstream message", async () => {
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
    assert.ok(!JSON.stringify(result).includes(message));
  }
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
