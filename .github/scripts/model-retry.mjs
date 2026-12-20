import { setTimeout } from "node:timers/promises";

export async function withModelRetry(operation, { sleep = setTimeout, retryDelayMs = 2000,
  failureAdvice = "本次未发布，请检查模型服务后重新提交任务。" } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await operation(); }
    catch (error) {
      const failure = error?.failure;
      const stream = ["stream_truncated", "stream_idle_timeout"].includes(error?.code);
      if (!failure && !stream) throw error;
      const hint = failure?.hint ?? (error.code === "stream_idle_timeout" ? "模型流长时间无响应" : "模型连接在完成前中断");
      if (attempt === 0 && (failure?.retryable ?? stream)) {
        console.warn("模型调用暂时失败：" + hint + "；" + retryDelayMs / 1000 + " 秒后重试当前阶段一次。已有阶段不重跑，仍计入任务预算。");
        await sleep(retryDelayMs);
        continue;
      }
      const final = new Error("模型调用失败：" + hint + "（" + (failure?.code ?? error.code) +
        "；" + (attempt ? "已重试 1 次" : "不自动重试") + "）。" + failureAdvice);
      final.modelFailureCode = failure?.code ?? error.code;
      final.modelRetryable = Boolean(failure?.retryable ?? stream);
      throw final;
    }
  }
}
