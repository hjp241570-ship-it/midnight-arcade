# Telegram 本地生图

## 使用

Telegram 私聊发送 `/draw 雨窗边的一只橘猫`；普通消息仍走原有聊天，网站修改仍需确认。`/status` 查看电脑和任务状态，`/help` 查看用法。

链路：Telegram → commander-worker 的 SQLite 任务表 → 电脑主动拉取 → 本地 ComfyUI → Worker → Telegram 图片。无需开放电脑端口；本地桥接没有 Telegram Bot Token。

## 首次配置

1. 本地文件在 `D:\AI\telegram-image-bridge`。配对密钥已经使用当前 Windows 用户 DPAPI 加密保存在 `state/secret.dpapi`，不进入 Git。
2. 双击 `Copy-Cloudflare-Key.cmd`，把复制的值填到 Cloudflare 的 **commander-worker → Settings → Variables and Secrets**：类型 **Secret**，名称 **LOCAL_IMAGE_SECRET**。保存并部署，不要把值发到聊天。
3. 保持电脑和 ComfyUI（`http://127.0.0.1:8189`）运行，双击 `Start-Bridge.cmd`，窗口保持开启。
4. 手机发送 `/status` 确认“生图电脑：在线”，再发 `/draw 雨窗边的一只橘猫`。图片通常约需 2–3 分钟。

不需要重新创建机器人、修改现有 Telegram Webhook 或重新填写 Bot Token。BotFather 增加 `draw` 菜单只是可选项，手动输入命令即可使用。

复装时可运行 `install.ps1 -GenerateSecret` 重新生成并复制密钥，但必须同步更新 Cloudflare。已有密钥请勿随意重新生成。

## 任务与故障处理

- 一个 GPU 同时处理一项，队列最多三项。离线不接受新生图；未领取任务十分钟后过期。
- Telegram update_id 去重；领取结果、ComfyUI prompt_id 与本地 SQLite 日志用于恢复，重启或请求超时不会盲目再次生成。
- ComfyUI 请求固定图像工作流，Telegram 只提供提示词；不允许消息指定任意节点、模型路径或命令。
- 图像通过 HTTPS + HMAC-SHA256 回传，原始请求体、路径及时间戳共同验签；图片不写入 Durable Object 数据库。
- Telegram 明确限流时按 Retry-After 重试。发送结果不明时停止自动重发，`/status` 会说明，原图仍可在本地输出中查到。
- `/clear` 清空对话与网站提案，不中断已经提交给 ComfyUI 的生图任务。

## 验证

Worker：`node --test commander-worker/test/task-store.test.mjs`。

本地桥接：在桥接目录使用 ComfyUI 便携 Python，运行 `python.exe -B -s -X utf8 test_bridge.py`。测试使用本地伪造响应，不联系真实 Telegram，也不消耗模型 token。