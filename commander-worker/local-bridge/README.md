# Telegram 本地聊天与生图桥接

此程序让当前电脑主动领取 Cloudflare Worker 中的聊天或生图任务，调用本地 Ollama Qwen 或 ComfyUI，再把结果送回原来的 Telegram 私聊。不开放电脑公网端口，不保存或读取 Telegram Bot Token。

## 第一次配置

1. 先确认新版 commander-worker 已部署，并配置 `LOCAL_IMAGE_SECRET`。
2. 在本目录打开 PowerShell，运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1`，隐藏输入同一密钥。
3. 如果两端都还没有密钥，可改用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -GenerateSecret`。程序会随机生成 32 字节密钥、复制到剪贴板并加密保存；把剪贴板内容直接粘贴到 Cloudflare Worker 的 `LOCAL_IMAGE_SECRET`，不要贴到聊天或浏览器地址栏。
4. 密钥使用当前 Windows 用户的 DPAPI 保存于 `state\secret.dpapi`，不会明文写到脚本、仓库或用户环境变量。`state` 目录 ACL 只授予当前 Windows 用户访问。换 Windows 账户或重装系统后，需要重新配置密钥。

## 每次使用

1. 启动已安装的 Lustify ComfyUI，确认 `http://127.0.0.1:8189/` 可用。
2. 双击 `Start-Bridge.cmd`，保持窗口打开。程序需要联网连接 Worker；ComfyUI 未就绪时会等候，不向 Worker 报在线。
3. 在 Telegram 私聊发 `/preview 雨窗边的一只橘猫` 生成 768×768 预览，或发 `/draw 雨窗边的一只橘猫` 生成 1024×1024 图片。预览通常更快，但速度取决于题材和显卡负载；实测样本平均快约 12%，不能保证每张都更快。`/status` 可看在线状态和生成阶段。
4. Ctrl+C 可停止。电脑、ComfyUI 和本桥接程序都要保持运行。关机后本地模型不能继续生成；Worker 会按心跳判断离线，不静默安排过夜生图。

图片发回 Telegram 后可以点「再来一张」或「同种子重做」；768 预览还提供「高清重绘 1024」。高清重绘会按 1024 设置重新生成，不是像素放大。进度消息会更新当前阶段，仍可用 `/status` 查看状态。

默认 Worker 为 `https://commander-worker.hjp241570.workers.dev`，ComfyUI 为 `http://127.0.0.1:8189`。仅在确有需要时用当前终端环境变量 `IMAGE_WORKER_URL`、`COMFY_URL` 覆盖；Worker 必须 HTTPS，ComfyUI 必须回环 HTTP。`LOCAL_IMAGE_SECRET` 也支持仅当前进程的环境变量覆盖。程序禁止自动跟随 HTTP 重定向，避免签名被转发到其他站点。

## 固定出图设置

Lustify V10 Turbo Q4 / `qwen3vl_4b_fp8_scaled.safetensors` Krea2 编码器 / `qwen_image_vae.safetensors`，预览 768×768 或标准 1024×1024，8 步，CFG 1，euler/simple，一次一张。远端只传中文提示词；不能指定任意节点、脚本、本地路径或下载地址。图像从本任务的 ComfyUI SaveImage 输出读取，PNG/JPEG 最多 8 MiB。

## 恢复与结果文件

- `state\tasks.sqlite3` 是持久任务日志；提交 ComfyUI 前先写入 SQLite，写入后才发 POST。重启会复用已记录的 prompt_id，或查找 `extra_data.local_image_task_id` 标记，不会盲目重新生成。
- 如果本地日志不存在但 Worker 说明是恢复任务，只能使用 Worker 保存的 prompt_id 或 ComfyUI 标记恢复。找不到原提交时，汇报“提交结果待核实”，不再创建第二张。
- `state\results\任务ID.png` 保存已生成的本地图。上传失败只重传这一份图片，不重复生成。Telegram 明确限流时按 Retry-After 等待。
- Telegram 上传发生网络中断时，Worker 可能已收到图片。Worker 会按任务去重；若最终标为 `delivery_unknown`，桥接不会声称已送达，也不会自动重发或重新生成。
- 不要在任务运行时删除 `state` 目录或数据库。数据库只保留运行所需的提示词和任务租约，终态会清除这两项。结果图片保留，需自行按需要清理。
- 桥接有单实例锁；重复双击不会启动两套任务执行器。不会中断、清空或取消你在 ComfyUI 中的其他任务。

## 本地验证

无需安装额外依赖。使用 ComfyUI 的便携 Python：

```powershell
& 'D:\ComfyUI-官方\ComfyUI_windows_portable\python_embeded\python.exe' -B -s -X utf8 'D:\AI\telegram-image-bridge\test_bridge.py'
& 'D:\ComfyUI-官方\ComfyUI_windows_portable\python_embeded\python.exe' -B -s -X utf8 'D:\AI\telegram-image-bridge\bridge.py' --check-local
```

前者全部使用替身客户端和临时 SQLite，不连接真实 Worker/Telegram、不生成图片。后者仅检查本地 ComfyUI，不连接 Worker。便携 Python 的隔离路径设置可能不支持从当前目录直接运行 `-m unittest test_bridge`，请用上面的脚本绝对路径。

日志只输出任务 ID、状态、异常类型和 HTTP 状态码，不输出提示词、密钥、Telegram API 地址或原始错误响应。

## 本地聊天

保持 Ollama 和本桥接运行，发送 `/model local` 选择已安装的 Qwen 7B，然后正常聊天；`/status` 看在线和等待状态。固定模型为 `R4C3R/qwen2.5-7b-instruct-heretic:q4_k_m`，Ollama 默认 `http://127.0.0.1:11434`，只允许通过 `OLLAMA_URL` 改为回环 HTTP 地址。程序不自动下载模型、不调用云端模型、不执行模型工具提案。ComfyUI 关闭时仍可聊；ComfyUI 工作或其它 Ollama 模型驻留时聊天会等待显存。正常本地聊天请求也计入 Worker 的实际 token 统计，但不调用付费 API。

同一进程协调两类任务，不启动两套独立抢显存的桥接。图片运行期间不启动聊天；ComfyUI 空闲后只请求释放闲置模型，不中断图像任务。Qwen 回复成功后保温 2 分钟（可用 `LOCAL_CHAT_KEEP_ALIVE_SECONDS` 调整，默认 120 秒，设为 0 恢复旧行为），连续聊天直接复用已加载模型并跳过 ComfyUI 释放往返；热窗内轮询从 5 秒缩到 1 秒。图片开始前先卸载 Ollama，失败或超时则立即卸载；手动加载的其它模型不会被强制卸载。

`state/local-chat.sqlite3` 只保留任务租约、推理状态和待确认上传的回复；收到服务端确认后清除回复正文。推理前先落盘，重启后对结果不明的请求报告中断，不重复推理。结果上传失败只重传原回复；清空/切换/新消息后旧回复不会重新写入对话。Worker 会保留共享聊天历史，本地按 6144-token 上下文裁剪最近内容；单条输入过长会提示分段。

自测：运行 `test_local_chat.py`（全是替身、不调用模型）。部署后使用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\start.ps1 -CheckChat`，通过已配对 Worker 创建固定历史探针，等待当前桥接调用真实本地模型并回传。探针不发送 Telegram 消息、不写入真实聊天历史，日志不显示模型回复正文、密钥或用户内容。

本地聊天协议最多 22 条消息（系统提示、最多 10 轮历史及当前输入），紧凑 JSON 的 UTF-8 总预算为 5600 字节；Worker 和 Python 在使用相同系统提示后校验。每次最多输出 768 tokens，单条用户输入仍限 2200 UTF-8 字节。模型仅提供文字回复，没有命令、文件修改、联网、生图或定时任务工具。
保温设置 `LOCAL_CHAT_KEEP_ALIVE_SECONDS` 在桥接启动时读取，取值限制为 0–1800 秒，非法整数回退到 120 秒；0 表示回复后立即卸载。修改配置后需要重启桥接。
