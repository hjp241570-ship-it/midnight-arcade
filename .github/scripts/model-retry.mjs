import { setTimeout as sleepTimer } from "node:timers/promises";

const transientHttpStatuses = new Set([408, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

function parseRetryAfterHeader(response, now) {
  const supplied = response?.headers?.get?.("Retry-After");
  if (!supplied) return null;
  const parsed = /^\d+(?:\.\d+)?$/.test(supplied.trim()) ? Number(supplied) * 1000 : Date.parse(supplied) - now;
  return Number.isFinite(parsed) ? Math.max(0, Math.min(300_000, parsed)) : null;
}

// Read only a bounded error code; raw provider diagnostics are never logged.
export async function modelHttpError(response, now = Date.now()) {
  const status = response?.status;
  if (transientHttpStatuses.has(status)) {
    try { void response.body?.cancel?.().catch(() => {}); } catch {}
    return Object.assign(new Error("Selected project model request failed (HTTP " + status + ")."), {
      failure: {
        code: "upstream_error",
        retryable: true,
        hint: "模型网关或上游服务暂时失败（HTTP " + status + "）",
        retryAfterMs: parseRetryAfterHeader(response, now),
      },
    });
  }
  if (status !== 429) return new Error("Selected project model request failed (HTTP " + (status ?? "unknown") + ").");
  let code = null;
  const reader = response.body?.getReader();
  try {
    if (reader) {
      const chunks = []; let bytes = 0;
      const read = (async () => {
        while (true) {
          const {done,value} = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 16_384) throw new Error("bounded_error_body");
          chunks.push(value);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        code = body?.error?.code ?? body?.error?.type;
      })();
      let timer;
      try { await Promise.race([read, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("error_body_timeout")), 1000); })]); }
      finally { clearTimeout(timer); }
    }
  } catch { /* Unknown 429 bodies remain bounded temporary rate-limit failures. */ }
  finally { if (reader) { try { void reader.cancel().catch(() => {}); } catch {} } }
  const quota = ["insufficient_quota", "quota_exceeded", "billing_hard_limit_reached", "billing_not_active"].includes(code);
  const delayMs = parseRetryAfterHeader(response, now);
  return Object.assign(new Error(quota ? "Model quota unavailable (HTTP 429)." : "Model rate limited (HTTP 429)."), {
    failure: {code:quota ? "insufficient_quota" : "rate_limit_exceeded", retryable:!quota,
      hint:quota ? "模型额度不足，请检查服务商余额或配额" : "模型服务限流（HTTP 429）", retryAfterMs:delayMs},
  });
}

export async function withModelRetry(operation, { sleep = sleepTimer, retryDelayMs = 2000,
  failureAdvice = "本次未发布，请检查模型服务后重新提交任务。" } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await operation(); }
    catch (error) {
      const networkCode = error?.cause?.code ?? error?.code;
      const network = ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(networkCode) ||
        (error instanceof TypeError && ["terminated", "fetch failed"].includes(error.message));
      const failure = error?.failure ?? (network ? {code:"stream_truncated",retryable:true,hint:"模型网络连接中断"} : null);
      const stream = ["stream_truncated", "stream_idle_timeout"].includes(error?.code);
      if (!failure && !stream) throw error;
      const delayMs = Math.min(300_000, Math.max(retryDelayMs, failure?.retryAfterMs ?? 0));
      const hint = failure?.hint ?? (error.code === "stream_idle_timeout" ? "模型流长时间无响应" : "模型连接在完成前中断");
      if (attempt === 0 && (failure?.retryable ?? stream)) {
        console.warn("模型调用暂时失败：" + hint + "；" + delayMs / 1000 + " 秒后重试当前阶段一次。已有阶段不重跑，仍计入任务预算。");
        await sleep(delayMs);
        continue;
      }
      const final = new Error("模型调用失败：" + hint + "（" + (failure?.code ?? error.code) +
        "；" + (attempt ? "已重试 1 次" : "不自动重试") + "）。" + failureAdvice);
      final.modelFailureCode = failure?.code ?? error.code;
      final.modelRetryable = Boolean(failure?.retryable ?? stream);
      final.modelRetryAfterMs = failure?.retryAfterMs ?? null;
      throw final;
    }
  }
}
