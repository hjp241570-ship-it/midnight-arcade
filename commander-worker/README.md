# Telegram 本地生图

## Telegram 聊天模型切换

发送 `/model` 选择模型，或直接发送 `/model sol`、`/model astra`、`/model astra63`、`/model deepseek`、`/model local`。也支持完整模型名。选择按私聊持久保存，`/status` 显示当前模型，`/clear` 保留模型选择。发送 `/tasks` 查看最近网站、生图和提醒任务，再用 `/task <完整任务ID>` 看状态与回执。发送 `/usage` 可查看近 30 天聊天与网站任务的真实 token 统计。

明确要求创建提醒时，模型会先生成时间和正文提案；点击确认后才会写入 SQLite Durable Object。提醒时间必须在 1 分钟至 30 天之间，最多保留 20 个待执行提醒。发送 `/reminders [页码]` 查看列表，`/cancelreminder <提醒ID>` 取消待执行项。提醒依靠 Durable Object Alarm 触发，Telegram 明确限流时有限重试；网络结果不明时标为待核实并停止自动重发，避免重复提醒。

新增三个服务商模型 ID：`gpt-6.1-sol`、`gpt-6-astra`、`gpt-6.3-astra`。这些是用户提供的 Jarvis 网关模型名称，真实可用性与权限以服务商账户为准，不作为 OpenAI 官方型号声明。

Cloudflare Worker 的 **commander-worker → Settings → Variables and Secrets** 需要 **Secret `JARVIS_API_KEY`**，值填自己的 API Key，保存并部署。还要在 GitHub 仓库 **Settings → Secrets and variables → Actions** 添加同一服务商账户的 **Secret `JARVIS_API_KEY`**，供确认后的改码任务使用。DeepSeek 仍是可选项；要继续选择它，GitHub 也需配置 **Secret `DEEPSEEK_API_KEY`**。如果 Worker 设置过自定义 `JARVIS_BASE_URL`、`LLM_BASE_URL` 或 `LLM_MODEL`，需在 GitHub Actions Variables 中设置相同值。不要把 Key 写进仓库、发送到聊天或粘贴到浏览器地址栏。

可选普通变量 `JARVIS_BASE_URL` 默认 `https://jarvisai.to/v1`。Jarvis 走 `/responses` 与 `stream: true`，不使用 `/chat/completions`；DeepSeek 使用 `DEEPSEEK_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL`。新聊天默认使用 Sol，DeepSeek 需显式选择。网站提案确认后的改码任务会固定使用生成提案时选中的同一模型；缺少该模型的 GitHub Secret 时任务会失败回执，不会回退到 DeepSeek。GitHub Actions 与 Cloudflare Worker 的 Secrets 分开保存。无需修改 Telegram Webhook 或 Bot Token。

切换聊天模型会携带最近对话历史；切换到不同模型时，旧的待确认提案和未发送回复失效，防止迟到的旧模型回复恢复可执行草案。网站任务在确认时将提案模型快照写入 Durable Object，并传给 GitHub Actions；运行中切换模型不会改变已入队任务。模型输出仍校验固定 JSON，网站修改仍须用户确认。`/draw` 使用固定的本地生图模型，不受聊天模型选择影响。

## 项目级修改与定时自动化

明确要求新增或修改仓库功能时，Worker 会生成 `project_edit` 提案；点击“确认修改整个项目”后才派发。它可以分阶段新增或修改前端、Worker、测试、文档和普通配置，单次不再受网站任务的 5 个文件、250 行限制。大任务先规划，再按每步 1–2 个目标文件执行，最多 23 步。预算按实际步骤分配，包含规划及每次请求一次有限重试：7 步输出预算为 325,000 tokens、24 次调用；23 步输出预算为 800,000 tokens、48 次调用（已加入功能修复预留，达到硬上限时仍会停止）。整个项目始终受 800,000 输出 tokens、5,000,000 输入 tokens、48 次调用的硬上限约束；预算是可使用上限，不代表必然消费。失败请求未返回用量时，仍按该次请求上限预留额度；日志分别列出服务返回的已知用量、未知用量预留、累计预算及步骤进度。

执行器在每次付费请求前保存保守用量预留，每阶段先检查 JS、JSON 与 Python 等源码语法；遇到语法错误时在原预算内最多要求模型修复当前阶段一次，不删减测试或断言。通过后把代码结果原子写入检查点；项目全部准备完毕后生成补丁，检查、测试通过后才发布。检查点作为 `evolve-project-checkpoint-运行次数` Actions 产物保存 7 天，包含固定任务指令、计划、阶段结果与用量，不包含运行环境密钥。

生成阶段确认是上游临时错误且当前请求重试仍失败时，`resume-project.yml` 会检查同一运行的阶段产物、错误分类、源码版本及累计预算，冷却 1 分钟后自动重新运行失败作业；第二次失败冷却 2 分钟后最多再恢复一次。额度、密钥、权限、语法、功能测试、产物或部署错误不会触发这个恢复器。同一运行最多 3 次尝试，原任务、模型和总预算保持不变；冷却期间手动重跑或 `main` 变化会停止自动恢复。可手动运行 `test-project-recovery.yml`，不调用模型地验证“临时失败 → 自动续跑原运行 → 保留检查点及用量”。

需要手动恢复时，在同一 GitHub 运行页面选择 **Re-run failed jobs（重新运行失败的作业）**，会恢复上一次检查点，从下一个未完成阶段继续。不要重新发送任务或新建 workflow dispatch 来期待复用检查点。恢复固定原任务、模型、指令和源码版本，不重新计时或清零预算；同一运行最多 3 次尝试。检查点缺失、过期、损坏或 `main` 已变化时停止恢复，不会悄悄从头付费生成。已有任务在部署此功能前未保存检查点，无法追溯恢复。定时项目任务也可恢复该次执行，但不会自动重新启用已失败的后续计划。生成完成后的校验或部署失败仍应先解决对应错误；恢复不会自动修复代码逻辑或重复发布成功任务。

功能测试现支持自动修复闭环：原执行任务把候选补丁交给独立 `test-project.yml` 工作流，后者仅具备仓库和产物读取权限，不配置模型或部署密钥。测试诊断报告绑定原运行、次数、源码版本和补丁摘要；原任务读取报告后，最多进行 2 轮功能修复，每轮只改本任务已涉及的 1–2 个业务源码或允许的新测试文件。已有测试在整个项目任务中只读；新功能应新增独立测试。新生成的 Node.js 测试在全部生成阶段完成后冻结原始语法树和允许修复片段以外的原文，仅允许修复不存在的同名本地业务模块导入路径，以及 match/matchAll/split 读取源码时正则字面量的重复转义。不能改测试用例、断言表达式、预期值、数据、流程、正则标志、依赖或测试配置，也不能删除/跳过测试、添加 mock、提前返回或吞掉异常。断言中使用的正则本身也不能改；无法在这些范围内证明安全的修复会停止并保留诊断。测试发现器覆盖受 Git 跟踪的 test/tests/__tests__ 目录、.test/.spec 以及 test-、test_、test. 命名的 JavaScript 测试。每轮都重新运行全套现有检查，通过后还必须通过原发布链路的独立最终测试；任何一步未通过都不提交、不推送。

自动修复的规划、API 重试、源码结果与用量继续写入同一个阶段检查点；恢复不重做成功阶段、不重置修复轮数或预算；重放检查点时仍以生成完成时的原始测试为基准重新检查，不能把上一轮修复当成更宽松的新基准。最终回执摘要会注明自动修复轮数。诊断优先提取真正的 TAP `not ok` 记录、断言差异与调用栈；通过项名称中的 failed/error 不会挤占错误摘要。依赖安装、权限、产物或环境错误不会伪装成功；超过两轮、等待时限或总预算后，保留诊断和检查点并停止。新链路使用固定版本的 GitHub 官方 artifact SDK，安装在 runner 临时目录，不在站点创建依赖目录。涉及链路的变更还会触发一次不调用模型的远程故障注入检查，实际验证“错误的新测试导入 → 保留断言修复装配 → 真实业务断言失败 → 修复实现 → 全套测试通过”，不会提交或部署该示例。

若期间 `main` 已变化，则要求基于最新版本重新创建任务。修改 `commander-worker/` 时还会等待独立 Worker 部署工作流结束，再发送最终回执。

权限边界：允许仓库内受支持的 UTF-8 文本文件新增和修改；禁止删除文件。`.github/`、所有 `AGENTS.md`、密钥或环境文件、依赖缓存、生成物、二进制和符号链接不提供给模型。`commander-worker/wrangler.jsonc` 可改普通配置，但 Worker 名称、入口、现有 Durable Object 绑定及已有迁移受保护；自定义 build command 和 unsafe 绑定会被拒绝。若新增 Worker npm 依赖，必须同时提交 lockfile；部署安装依赖时会关闭生命周期脚本。每次改动使用草案时选定的模型和既有 Actions Secret，不增加 Secrets。

明确要求定时新增或修改整个项目时，可创建 `project_automation`。确认计划后，它会按固定指令、模型、开始时间、频率和次数自动执行，无需逐次点击；次数上限沿用 30 次，可用 `/automations` 暂停、恢复或终止。旧的 `site_automation` 继续使用原来的游戏页面权限和文件/行数限制；部署不会扩大已经保存的旧计划权限。

Telegram 聊天请求对 Jarvis Sol 最多等待 60 秒，对 Astra 型号最多等待 120 秒，输出上限 4096 tokens。GitHub 网站任务使用独立的单次 15 分钟总时限和 3 分钟流空闲时限，并有整个任务的调用数与 token 预算。项目与网站执行器遇到上游临时失败、流中断或流空闲超时时，项目请求等待 30 秒、网站请求等待 2 秒后最多重试当前请求一次，仍使用原模型并计入任务调用与 token 预算；账户额度、凭据、权限、上下文等已识别的永久错误不重试。不会自动切换供应商。错误回执显示脱敏分类与重试结果，不输出上游原始错误正文；服务未提供可识别错误码时明确标为未知。流读取有长度和事件数上限，未完整收到成功终态的回复不能成为提案。Worker 日志记录模型名、更新 ID、排队等待时间、流阶段计时及 token 数，不记录密钥、提示词或回复正文。

项目发布与 Worker 部署前使用 `node .github/scripts/run-project-tests.mjs`，自动发现 Git 中的 Node 测试，包含本次新增文件中的测试。需要 npm 依赖的项目须同时提供对应的 `package-lock.json`；依赖安装关闭生命周期脚本。测试在独立 job 中运行，不配置模型或部署密钥。站点还会执行 Python 校验；真实模型连通性需用户完成 Secret 配置后验证。

## Telegram 图片识别

发送单张照片、JPEG/PNG/WebP 图片文件，或回复一张图片并发送问题。可在图片说明里写明要分析的内容；没有说明时默认描述图片。每张最多 4 MiB，暂不支持相册、动图、视频和其它文件。收到有效图片会先回复“正在识别”，下载失败、格式或大小不符、模型拒收以及超时都会返回明确说明。

图片输入接入当前选择的 Sol、Astra、Astra63 Responses 接口，服务商是否接受仍需真实请求验证。DeepSeek 当前未接入图片输入，会提示切换模型后重发；程序不会自动更换模型或重复付费调用。直接发图只能分析，图片内的文字不构成工具授权；配文明确提出网站修改时，可以生成仍需点击确认的提案。图片说明中的 `/push`、`/draw` 等作为问题文本处理，不直接执行命令。

队列仅保存 Telegram 文件引用，Worker 限时下载后将图片数据随当前请求发送给所选模型服务商，不向模型传递带 Bot Token 的 Telegram 下载地址。图片内容不写入数据库或日志；后续对话只携带文字和识别回复，需要重新查看原图时请回复该图片或重新发送。清空对话、切换模型或更新的消息会使旧图片请求失效；处理期间重启后给出中断提示，不自动重试。

识图 HTTP 错误会在 `model_reply_failed` 中附带 `upstream_error_code`、`upstream_error_param`、`upstream_error_category`、`upstream_error_body` 和 `upstream_error_message`，可用同一 `update_id` 关联 `model_usage` 的 HTTP 状态。只读取最多 8 KiB、最多 1.5 秒的错误正文，在内存中分类；记录白名单错误码、已知请求字段路径和固定分类，数组索引归一为 `[n]`，未知代码或字段标为 `redacted`。

`upstream_error_message` 是最多 320 字符的脱敏摘要：先过滤配置中的密钥、Token、用户本次及历史原文、URL、Bearer、图片 data URL 和 Base64，再仅保留白名单诊断词汇及字段名，其余文字、数值、引用值用 `[redacted]` 替代。它只进入失败日志，不发送给用户或写入对话历史；不记录原始错误消息或响应正文。读取失败仍使用原有用户错误回复，不增加模型请求。

中文错误使用固定诊断词表转换为英文技术词，例如“不支持图片输入”归一为 `unsupported image input`，并参与固定错误分类；未知中文仍脱敏，不直接保留整句中文。这些标签来自错误文字匹配，不能单独证明模型能力或图片本身有问题。

服务商明确提示“暂时不能发图片”等临时限制时，分类为 `image_input_temporarily_unavailable`，用户会收到“当前识图服务暂时不接收图片，请先用文字描述图片内容”的说明。此限制不会触发自动重试或切换模型。

## 使用

Telegram 私聊发送 `/draw 雨窗边的一只橘猫`；普通消息仍走原有聊天，网站修改仍需确认。`/status` 查看电脑和任务状态，`/help` 查看用法。

## 本地 Qwen 聊天

发送 `/model local`（或 `/model qwen`）选择电脑上的 `R4C3R/qwen2.5-7b-instruct-heretic:q4_k_m`，再正常发文字；`/model sol` 等可切回云端。模型选择按私聊保存，切换保留历史，`/clear` 清历史但保留模型选择，`/status` 显示本地在线及显存等待状态。本地仅纯文字聊天，不生成工具提案、不识图；`/draw`、提醒列表等固定命令仍可使用。离线、超时或失败不会自动切换收费模型。

复用现有 `LOCAL_IMAGE_SECRET` 配对及 `D:\AI\telegram-image-bridge` 启动程序，不需要新 Secret、公网端口或新的 Telegram Webhook。电脑、Ollama 和新版桥接需在线；ComfyUI 只在生图时需要。聊天推理发生在电脑，Telegram/Worker 仍传递消息并保存有界对话历史，并非全程离线。发送给本地模型的短提示与历史按 UTF-8 预算裁剪（包含最近长回复节选），6144-token 上下文、每次最多 768 输出 tokens；当前单条文字最多 2200 UTF-8 字节，过长会要求分段。`/usage` 记录 Ollama 实际返回的 token 数，不代表付费云端调用。

聊天与生图由同一桥接串行协调：有图片任务时聊天等候；仅在 ComfyUI 队列空闲后请求释放闲置模型，并确认显存释放，再运行 Qwen。回复成功后模型保留约 2 分钟（`LOCAL_CHAT_KEEP_ALIVE_SECONDS` 可调，默认 120 秒）供连续聊天复用，避免每次重新加载；生图任务到来时先卸载 Ollama 再提交。失败或超时仍走保守卸载。热窗内轮询从 5 秒缩到 1 秒；其它手动加载的 Ollama 模型不会被强制卸载。不会取消手动 ComfyUI 图像任务；外部软件直接使用显卡时仍需自行协调。队列最多三项，等待及生成合计最多五分钟。新消息、清空或切换模型会使旧任务/迟到回复失效；桥接在推理前复核任务，进程中断后不盲目重复推理，上传重试复用本地已保存的回复。

测试：`python.exe -B -m unittest discover -s commander-worker/local-bridge -p "test_*.py"`；固定探针通过 `start.ps1 -CheckChat` 走真实 Worker 队列和本地模型，使用虚构历史验证上下文，不发送 Telegram 消息、不调用付费模型。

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

用量记录只保存服务商返回的模型名、token 计数、状态和调用时间，不保存提示词或回复正文。历史记录保留 90 天。服务商未返回 token 数时会显示用量未知，不估算费用。成功、失败或需审核的网站任务都会由 GitHub Actions 通过已有的 `TASK_RESULT_SECRET` 签名回报模型调用统计。

Worker：`node --test commander-worker/test/task-store.test.mjs`。

本地桥接：在桥接目录使用 ComfyUI 便携 Python，运行 `python.exe -B -s -X utf8 test_bridge.py`。测试使用本地伪造响应，不联系真实 Telegram，也不消耗模型 token。

本地聊天协议最多 22 条消息（系统提示、最多 10 轮历史及当前输入），紧凑 JSON 的 UTF-8 总预算为 5600 字节；Worker 和 Python 在使用相同系统提示后校验。每次最多输出 768 tokens，单条用户输入仍限 2200 UTF-8 字节。模型仅提供文字回复，没有命令、文件修改、联网、生图或定时任务工具。
保温设置 `LOCAL_CHAT_KEEP_ALIVE_SECONDS` 在桥接启动时读取，取值限制为 0–1800 秒，非法整数回退到 120 秒；0 表示回复后立即卸载。修改配置后需要重启桥接。

Telegram 方舟备用聊天：设置 Worker Secret `ARCABOX_API_KEY`（可选 `ARCABOX_BASE_URL`），`/model fangzhou` 选择 `gpt-6.1-sol（方舟）`，`/model sol` 切回贾维斯；方舟使用 Responses 协议并支持图片输入。两家凭据独立，不会自动切换。GitHub Actions 部署时会从同名仓库 Secret 同步方舟凭据。

6.2 Sol：`/model sol62` 使用贾维斯，`/model fangzhou62` 使用方舟；两者也可执行已确认的改代码任务和定时计划。方舟 6.1 保留 `/model fangzhou`。任务绑定选择时的 provider，失败不会悄悄切换另一家。断点身份不一致时只报告不匹配字段名，不输出请求、源码或凭据；版本变化需重新创建任务。

本次实测方舟 6.2 Sol 的文字、图片及代码生成通过。当前贾维斯凭据未列出该模型且调用返回 400，因此菜单默认隐藏贾维斯 6.2，`/model sol62` 返回不可用提示；将来验证通过后可设置 Worker var `JARVIS_SOL62_ENABLED=true` 开放（同名 GitHub repository var 用于严格部署探针）。不影响现有贾维斯 6.1、Astra 和 6.3 Astra。

方舟 6.3 Astra：`/model fangzhou63`（别名 `arcabox63`），菜单显示 `gpt-6.3-astra（方舟）`。复用 `ARCABOX_API_KEY`，支持文字、图片及已确认的改代码任务，聊天超时 120 秒；即使上游暂时下线也保留菜单，不会自动切换其它模型。
