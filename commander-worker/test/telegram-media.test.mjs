import assert from "node:assert/strict";
import test from "node:test";
import { imageDownloadBudgetMs, loadTelegramImage, maximumTelegramImageBytes, MediaError,
  parseTelegramMedia } from "../src/telegram-media.mjs";

const env = { TELEGRAM_BOT_TOKEN: "123456:fixture-bot-token" };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/gT8AAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z", "base64");
const webp = Buffer.from("UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=", "base64");
const image = { fileId: "fixture-file", mimeType: "image/png", fileSize: png.length };
const photo = { file_id: "fixture-photo", width: 640, height: 480, file_size: jpeg.length };

function telegram(t, options = {}) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.telegram.org");
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    requests.push({ url, init });
    if (url.pathname.endsWith("/getFile")) {
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(init.body), { file_id: "fixture-file" });
      if (options.metadata) return options.metadata();
      return Response.json({ ok: true, result: { file_path: "photos/file.png", file_size: png.length, ...options.result } });
    }
    assert.equal(init.method, "GET");
    if (options.download) return options.download();
    return new Response(options.bytes ?? png, { headers: { "Content-Type": options.type ?? "image/png" } });
  });
  return requests;
}

function fixedError(code) {
  return (error) => {
    assert.ok(error instanceof MediaError);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message + error.userMessage + JSON.stringify(error),
      /fixture-bot-token|api\.telegram\.org|PRIVATE UPSTREAM|private\.example/);
    return true;
  };
}

test("Telegram media selects one usable photo size and retains captions as data", () => {
  assert.equal(parseTelegramMedia({ text: "普通消息" }), null);
  assert.equal(parseTelegramMedia(null), null);
  const selected = parseTelegramMedia({ photo: [photo,
    { ...photo, file_id: "larger", width: 1280, height: 960 },
    { ...photo, file_id: "too-large", width: 2560, height: 1920, file_size: maximumTelegramImageBytes + 1 }],
  caption: " /push " });
  assert.deepEqual(selected, { text: "/push", image: { fileId: "larger", mimeType: "image/jpeg", fileSize: jpeg.length, imageOnly: false } });
  const withoutCaption = parseTelegramMedia({ photo: [photo] });
  assert.equal(withoutCaption.image.imageOnly, true);
  assert.equal(withoutCaption.text, "请描述并分析这张图片。");
  assert.match(parseTelegramMedia({ photo: [{ ...photo, file_size: maximumTelegramImageBytes + 1 }] }).error, /4 MiB/);
  assert.match(parseTelegramMedia({ photo: [{ ...photo, file_size: -1 }] }).error, /信息不完整/);
  assert.match(parseTelegramMedia({ photo: [] }).error, /信息不完整/);
  assert.match(parseTelegramMedia({ photo: [{ ...photo, file_id: "bad\nfile" }] }).error, /信息不完整/);
});

test("image documents and replies support one image with current text and own media takes precedence", () => {
  for (const mime_type of ["image/jpeg", "image/png", "image/webp"]) {
    const parsed = parseTelegramMedia({ document: { file_id: "doc", mime_type }, caption: "看看这个截图" });
    assert.equal(parsed.image.mimeType, mime_type);
    assert.equal(parsed.image.imageOnly, false);
  }
  const reply = parseTelegramMedia({ text: "哪里有问题？", reply_to_message: { photo: [photo], caption: "之前的说明" } });
  assert.equal(reply.text, "哪里有问题？");
  assert.equal(reply.image.fileId, photo.file_id);
  assert.equal(reply.image.imageOnly, false);
  const documentReply = parseTelegramMedia({ text: "解释图片", reply_to_message: {
    document: { file_id: "document", mime_type: "image/png" },
  } });
  assert.equal(documentReply.image.fileId, "document");
  for (const text of ["/clear", "/model sol", "/push"]) {
    assert.equal(parseTelegramMedia({ text, reply_to_message: { photo: [photo] } }), null,
      "commands sent as replies must retain the normal bot command path");
  }
  const own = parseTelegramMedia({ photo: [photo], caption: "新的图片", reply_to_message: {
    document: { file_id: "document", mime_type: "image/png" },
  } });
  assert.equal(own.image.fileId, photo.file_id);
});

test("unsupported files, albums and excessive captions return visible fixed errors", () => {
  for (const message of [
    { document: { file_id: "doc", mime_type: "image/svg+xml" } },
    { document: { file_id: "doc", mime_type: "image/gif" } },
    { document: { file_id: "doc", mime_type: "application/pdf" } },
    { animation: { file_id: "gif" } }, { sticker: { file_id: "sticker" } }, { video: { file_id: "video" } },
  ]) assert.match(parseTelegramMedia(message).error, /暂不支持/);
  assert.match(parseTelegramMedia({ photo: [photo], media_group_id: "album" }).error, /相册/);
  const tooLong = parseTelegramMedia({ photo: [photo], caption: "字".repeat(8193) });
  assert.match(tooLong.error, /说明过长/);
  assert.equal(tooLong.text.length, 8192);
});

test("Telegram image loader downloads allowed formats from the official origin and returns only data URLs", async (t) => {
  for (const [mimeType, bytes, type] of [
    ["image/png", png, "image/png"], ["image/jpeg", jpeg, "image/jpeg"],
    ["image/webp", webp, "image/webp"], ["image/png", png, "application/octet-stream"],
  ]) {
    await t.test(type + " as " + mimeType, async (t) => {
      const requests = telegram(t, { bytes, type, result: { file_size: bytes.length } });
      const loaded = await loadTelegramImage(env, { ...image, mimeType, fileSize: bytes.length });
      assert.deepEqual(loaded, { mimeType, dataUrl: "data:" + mimeType + ";base64," + bytes.toString("base64") });
      assert.equal(requests.length, 2);
      assert.equal(requests[1].url.pathname, "/file/bot" + env.TELEGRAM_BOT_TOKEN + "/photos/file.png");
      assert.doesNotMatch(JSON.stringify(loaded), /fixture-bot-token|telegram/);
    });
  }
});

test("Telegram metadata cannot redirect downloads or supply unbounded or malformed responses", async (t) => {
  for (const path of ["../file.png", "photos/../file.png", "/photos/file.png", "photos/%2e%2e/file.png",
    "photos/file.png?secret=value", "photos/file.png#fragment", "https://private.example/image.png", "photos\\file.png"]) {
    await t.test(path, async (t) => {
      const requests = telegram(t, { result: { file_path: path } });
      await assert.rejects(loadTelegramImage(env, image), fixedError("image_download_failed"));
      assert.equal(requests.length, 1);
    });
  }
  for (const metadata of [
    () => new Response("PRIVATE UPSTREAM https://private.example/?token=secret", { status: 503 }),
    () => Response.json({ ok: false, description: "PRIVATE UPSTREAM" }),
    () => new Response("invalid JSON PRIVATE UPSTREAM"),
    () => new Response(new Uint8Array(16 * 1024 + 1)),
  ]) {
    await t.test("bad metadata response", async (t) => {
      const requests = telegram(t, { metadata });
      await assert.rejects(loadTelegramImage(env, image), fixedError("image_download_failed"));
      assert.equal(requests.length, 1);
    });
  }
});

test("image size is limited by metadata, Content-Length and actual streaming bytes", async (t) => {
  const tooLarge = maximumTelegramImageBytes + 1;
  await assert.rejects(loadTelegramImage(env, { ...image, fileSize: tooLarge }), fixedError("image_too_large"));
  for (const options of [
    { result: { file_size: tooLarge } },
    { download: () => new Response(null, { headers: { "Content-Type": "image/png", "Content-Length": String(tooLarge) } }) },
    { download: () => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(maximumTelegramImageBytes));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    } }), { headers: { "Content-Type": "image/png" } }) },
  ]) {
    await t.test("size boundary", async (t) => {
      telegram(t, options);
      await assert.rejects(loadTelegramImage(env, image), fixedError("image_too_large"));
    });
  }
});

test("image signatures, document MIME and binary response types must agree", async (t) => {
  const animated = new Uint8Array(30);
  animated.set(new TextEncoder().encode("RIFF"), 0);
  animated[4] = 22;
  animated.set(new TextEncoder().encode("WEBPVP8X"), 8);
  animated[16] = 10;
  animated[20] = 0x02;
  for (const [options, metadata, code] of [
    [{ type: "text/html", bytes: new TextEncoder().encode("PRIVATE UPSTREAM") }, image, "invalid_image"],
    [{ type: "image/png", bytes: new Uint8Array([1, 2, 3]) }, image, "invalid_image"],
    [{ type: "image/jpeg", bytes: png }, image, "invalid_image"],
    [{ type: "image/png", bytes: png }, { ...image, mimeType: "image/jpeg" }, "invalid_image"],
    [{ type: "image/webp", bytes: animated }, { ...image, mimeType: "image/webp" }, "unsupported_media"],
    [{ download: () => new Response("PRIVATE UPSTREAM", { status: 302, headers: { Location: "https://private.example/" } }) }, image, "image_download_failed"],
  ]) {
    await t.test(code, async (t) => {
      telegram(t, options);
      await assert.rejects(loadTelegramImage(env, metadata), fixedError(code));
    });
  }
});

test("network timeouts and stalled bodies return fixed errors without leaking credential-bearing URLs", async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    assert.equal(milliseconds * 2, imageDownloadBudgetMs);
    return originalTimeout(10);
  });
  for (const options of [
    { metadata: () => { throw new DOMException("PRIVATE UPSTREAM " + env.TELEGRAM_BOT_TOKEN, "TimeoutError"); } },
    { metadata: () => new Response(new ReadableStream({ start() {} })) },
    { download: () => new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "image/png" } }) },
  ]) {
    await t.test("bounded timeout", async (t) => {
      telegram(t, options);
      // Keep the event loop live while AbortSignal.timeout's unref timer expires.
      const keepAlive = setTimeout(() => {}, 1000);
      try {
        await assert.rejects(loadTelegramImage(env, image), fixedError("image_download_timeout"));
      } finally {
        clearTimeout(keepAlive);
      }
    });
  }
  await assert.rejects(loadTelegramImage({}, image), fixedError("telegram_unavailable"));
});
