export const maximumTelegramImageBytes = 4 * 1024 * 1024;
export const imageDownloadBudgetMs = 16_000;
const requestTimeoutMs = imageDownloadBudgetMs / 2;
const maximumMetadataBytes = 16 * 1024;
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
const defaultImageText = "请描述并分析这张图片。";
const messages = Object.freeze({
  invalid_media: "图片信息不完整，请重新发送一张照片或 JPEG、PNG、WebP 图片文件。",
  unsupported_media: "暂时只支持单张 JPEG、PNG、WebP 静态图片；动图、视频、贴纸及其它文件暂不支持。",
  image_album: "暂不支持相册识图，请单独发送一张图片，并把问题写在图片说明里。",
  image_too_large: "图片超过 4 MiB，请压缩后重新发送。",
  image_caption_too_long: "图片说明过长，请缩短到 8192 字以内后重新发送。",
  image_download_failed: "图片下载失败，请重新发送图片后再试。",
  image_download_timeout: "读取图片超时，请重新发送后再试。",
  invalid_image: "图片格式无效或与文件类型不一致，请重新发送 JPEG、PNG 或 WebP 图片。",
  telegram_unavailable: "图片读取服务尚未配置，请检查机器人配置。",
});

export class MediaError extends Error {
  constructor(code, userMessage = messages[code] ?? messages.image_download_failed) {
    super(code);
    this.name = "MediaError";
    this.code = code;
    this.userMessage = userMessage;
  }
}

function validFileId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    !/[\u0000-\u0020\u007f]/.test(value);
}

function validSize(value) {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

function mediaSource(message) {
  if (!message || typeof message !== "object") return false;
  return ["photo", "document", "animation", "video", "video_note", "sticker"].some((key) =>
    Object.hasOwn(message, key));
}

export function parseTelegramMedia(message) {
  if (!message || typeof message !== "object") return null;
  const ownMedia = mediaSource(message);
  // A command sent as a reply still controls the bot. Captions remain image data.
  if (!ownMedia && typeof message.text === "string" && /^\/[A-Za-z]/.test(message.text.trim())) return null;
  const replyMedia = !ownMedia && typeof message.text === "string" && message.text.trim() &&
    mediaSource(message.reply_to_message);
  if (!ownMedia && !replyMedia) return null;
  const source = ownMedia ? message : message.reply_to_message;
  const text = (typeof (ownMedia ? message.caption : message.text) === "string"
    ? (ownMedia ? message.caption : message.text).trim() : "");
  const invalid = (code) => ({ error: messages[code], text: (text || "图片消息").slice(0, 8192) });
  if (source.media_group_id !== undefined) return invalid("image_album");
  if (text.length > 8192) return invalid("image_caption_too_long");
  if (source.animation || source.video || source.video_note || source.sticker) return invalid("unsupported_media");

  let file;
  let mimeType;
  if (Object.hasOwn(source, "photo")) {
    if (!Array.isArray(source.photo) || !source.photo.length || source.photo.length > 20) return invalid("invalid_media");
    const valid = source.photo.filter((photo) => photo && validFileId(photo.file_id) && validSize(photo.file_size) &&
      Number.isSafeInteger(photo.width) && photo.width > 0 && photo.width <= 100_000 &&
      Number.isSafeInteger(photo.height) && photo.height > 0 && photo.height <= 100_000);
    const withinLimit = valid.filter((photo) => photo.file_size === undefined || photo.file_size <= maximumTelegramImageBytes);
    if (!withinLimit.length) return invalid(valid.length ? "image_too_large" : "invalid_media");
    file = withinLimit.reduce((best, photo) => photo.width * photo.height > best.width * best.height ? photo : best);
    mimeType = "image/jpeg";
  } else if (source.document) {
    file = source.document;
    mimeType = typeof file.mime_type === "string" ? file.mime_type.toLowerCase() : "";
    if (!imageTypes.has(mimeType)) return invalid("unsupported_media");
    if (!validFileId(file.file_id) || !validSize(file.file_size)) return invalid("invalid_media");
    if (file.file_size > maximumTelegramImageBytes) return invalid("image_too_large");
  } else {
    return invalid("unsupported_media");
  }
  return {
    image: { fileId: file.file_id, mimeType, ...(file.file_size !== undefined ? { fileSize: file.file_size } : {}),
      imageOnly: !text },
    text: text || defaultImageText,
  };
}

function filePath(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    /^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/.test(value) &&
    value.split("/").every((part) => part !== "." && part !== "..");
}

function cancelBody(response) {
  response?.body?.cancel().catch(() => {});
}

async function readBounded(response, maximum, signal, overflowCode) {
  const declared = response.headers.get("Content-Length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > maximum) {
    cancelBody(response);
    throw new MediaError(overflowCode);
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const buffer = new Uint8Array(maximum);
  let length = 0;
  let complete = false;
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(new MediaError("image_download_timeout"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) {
        complete = true;
        return buffer.subarray(0, length);
      }
      if (!(value instanceof Uint8Array)) throw new MediaError("invalid_image");
      if (length + value.byteLength > maximum) throw new MediaError(overflowCode);
      buffer.set(value, length);
      length += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!complete) reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function imageMime(bytes) {
  if (bytes.length >= 45 && bytes[0] === 0x89 && String.fromCharCode(...bytes.subarray(1, 8)) === "PNG\r\n\x1a\n" &&
      bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0 && bytes[11] === 13 &&
      String.fromCharCode(...bytes.subarray(12, 16)) === "IHDR" &&
      String.fromCharCode(...bytes.subarray(bytes.length - 8, bytes.length - 4)) === "IEND") return "image/png";
  if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff &&
      bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) return "image/jpeg";
  if (bytes.length >= 20 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
      String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP" &&
      ["VP8 ", "VP8L", "VP8X"].includes(String.fromCharCode(...bytes.subarray(12, 16)))) {
    const size = bytes[4] + bytes[5] * 256 + bytes[6] * 65_536 + bytes[7] * 16_777_216;
    if (size + 8 !== bytes.length) return null;
    if (String.fromCharCode(...bytes.subarray(12, 16)) === "VP8X") {
      if (bytes.length < 30) return null;
      if (bytes[20] & 0x02) throw new MediaError("unsupported_media");
    }
    return "image/webp";
  }
  return null;
}

function dataUrl(bytes, mimeType) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
  }
  return "data:" + mimeType + ";base64," + btoa(chunks.join(""));
}

export async function loadTelegramImage(env, image) {
  const token = env?.TELEGRAM_BOT_TOKEN;
  if (typeof token !== "string" || !token || token.length > 512 || !/^[A-Za-z0-9_:-]+$/.test(token)) {
    throw new MediaError("telegram_unavailable");
  }
  if (!image || !validFileId(image.fileId) || !imageTypes.has(image.mimeType) || !validSize(image.fileSize)) {
    throw new MediaError("invalid_media");
  }
  if (image.fileSize > maximumTelegramImageBytes) throw new MediaError("image_too_large");
  try {
    const metadataSignal = AbortSignal.timeout(requestTimeoutMs);
    const metadata = await fetch("https://api.telegram.org/bot" + token + "/getFile", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_id: image.fileId }), redirect: "manual", signal: metadataSignal,
    });
    if (!metadata.ok) {
      cancelBody(metadata);
      throw new MediaError("image_download_failed");
    }
    const metadataBytes = await readBounded(metadata, maximumMetadataBytes, metadataSignal, "image_download_failed");
    let data;
    try {
      data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(metadataBytes));
    } catch {
      throw new MediaError("image_download_failed");
    }
    const result = data?.ok === true && data.result;
    if (!result || !filePath(result.file_path) || !validSize(result.file_size)) throw new MediaError("image_download_failed");
    if (result.file_size > maximumTelegramImageBytes) throw new MediaError("image_too_large");

    const downloadSignal = AbortSignal.timeout(requestTimeoutMs);
    const response = await fetch("https://api.telegram.org/file/bot" + token + "/" + result.file_path, {
      method: "GET", redirect: "manual", signal: downloadSignal,
    });
    if (!response.ok) {
      cancelBody(response);
      throw new MediaError("image_download_failed");
    }
    const declaredType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    if (declaredType && declaredType !== "application/octet-stream" && !imageTypes.has(declaredType)) {
      cancelBody(response);
      throw new MediaError("invalid_image");
    }
    const bytes = await readBounded(response, maximumTelegramImageBytes, downloadSignal, "image_too_large");
    const mimeType = imageMime(bytes);
    if (!mimeType || mimeType !== image.mimeType || (imageTypes.has(declaredType) && mimeType !== declaredType)) {
      throw new MediaError("invalid_image");
    }
    return { dataUrl: dataUrl(bytes, mimeType), mimeType };
  } catch (error) {
    if (error instanceof MediaError) throw error;
    if (error?.name === "TimeoutError" || error?.name === "AbortError") throw new MediaError("image_download_timeout");
    throw new MediaError("image_download_failed");
  }
}
