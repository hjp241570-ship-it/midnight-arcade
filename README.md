# 深夜游戏厅 — 手写代码版

多文件、多页面的静态小游戏网站，零框架、零依赖、零后端。首页目前列出 16 款游戏，成绩仅保存在当前浏览器本地。

## 游戏列表

| 游戏 | 入口 | 玩法 |
| --- | --- | --- |
| 贪吃蛇 | [开始](games/snake.html) | 吃红点，避免撞墙 |
| 2048 | [开始](games/2048.html) | 滑动合并数字 |
| 记忆翻牌 | [开始](games/memory.html) | 翻牌寻找配对 |
| 打地鼠 | [开始](games/whack.html) | 限时点击目标 |
| 反应测试 | [开始](games/reaction.html) | 测试反应速度 |
| 猜数字 | [开始](games/guess.html) | 有限次数猜中数字 |
| 赛车 | [开始](games/racing.html) | 换道躲避车辆 |
| 跳伞 | [开始](games/parachute.html) | 选择开伞时机 |
| 老虎机 | [开始](games/slot.html) | 下注并转动滚轮 |
| 跑酷 | [开始](games/runner.html) | 跳跃、下滑与收集 |
| 霓虹跑酷 | [开始](games/parkour.html) | 霓虹场景跑酷 |
| 像素炼金沙盒 | [开始](games/sandbox.html) | 涂抹元素、观察反应 |
| 霓虹方块 | [开始](games/neon-blocks.html) | 旋转方块、消行 |
| 信号观察 | [入口](games/signal-watch.html) | 首页名称与参考源码内容不一致，见下文 |
| 影子裁缝铺 | [开始](games/shadow-tailor.html) | 剪裁、匹配与缝合影子 |
| 霓虹气垫球 | [开始](games/air-hockey.html) | 单人对电脑，先得 7 分获胜 |

“信号观察”的首页描述是专注挑战，但此前提供的实际页面源码为像素炼金沙盒内容；这是保留未改的既有问题。列表按首页入口登记，不据此保证每个旧页面的实际玩法与描述一致。

## 文件结构

- `index.html`：首页卡片、分类搜索和本地战绩入口。
- `games/`：各游戏页面。
- `css/style.css`、`js/common.js`：共享样式与本地成绩工具。
- `css/air-hockey.css`：气垫球独立作用域样式。
- `js/air-hockey-core.mjs`：不依赖 DOM 的气垫球物理与状态核心。
- `js/air-hockey.js`：气垫球输入、绘制、音效和界面控制器。
- `tests/air-hockey-core.test.mjs`、`tests/air-hockey-integration.test.mjs`：核心与静态集成测试。
- `docs/air-hockey.md`：气垫球规则、验收清单及验证记录。

## 无需构建的本地使用

不需要安装 npm 依赖或执行构建。在仓库根目录启动静态 HTTP 服务，例如：

```bash
python3 -m http.server 8000
```

打开 `http://localhost:8000/`，从首页选择游戏；气垫球直达地址为 `http://localhost:8000/games/air-hockey.html`。此命令需要本机已安装 Python 3，也可使用其他支持 JavaScript 模块和 `.mjs` 正确 MIME 类型的静态服务器。

请通过 HTTP 使用气垫球；直接双击 HTML 的 `file://` 方式可能阻止 ES 模块加载，不作为受支持的完整使用方式。

## 霓虹气垫球

控制下半场青色球拍，与上半场电脑对抗。白色圆盘完整穿过对方球门得 1 分，先得 7 分获胜；进球后短暂等待再发球。

- 桌面：鼠标在球场内移动控拍；Tab 聚焦球场后，可用方向键或 WASD 移动、Enter 开始、P / Esc 暂停或继续。
- 手机和平板：在球场内按住拖动控拍；开始、暂停、重开和静音均有按钮。球场外仍可滚动页面。
- 离开窗口或隐藏页面会自动暂停，返回后需主动继续。
- 重新开始清空本局比分；结算后记录“单局最高进球数”（0–7），不是胜场数。音效需要用户交互且受浏览器支持限制。

完整规则、已知限制及人工验收项目见 [气垫球文档](docs/air-hockey.md)。

## 自动化测试

在仓库根目录，使用支持内置测试运行器的 Node.js 执行：

```bash
node --test tests/air-hockey-core.test.mjs tests/air-hockey-integration.test.mjs
```

核心测试覆盖确定性物理、计分、胜负、暂停、重开、电脑限速和异常时间输入；集成测试检查静态入口、资源引用与控件契约，不替代真实浏览器交互测试。

本次文档更新没有执行上述命令，未获得测试通过结果。浏览器、移动端与旧游戏回归均待验证，详见游戏文档的验收清单。

## 静态托管与状态边界

可将仓库静态源码目录发布到支持静态站点的服务（例如 Cloudflare Pages），保持目录结构、以 `index.html` 为首页，并确认 JavaScript 模块及 `.mjs` 的响应类型正确，无需构建产物。

上传或工作流成功不代表真实部署可用：仍需检查托管平台发布状态、实际域名、资源响应、入口往返和浏览器交互。本次未执行部署，也没有收到可信工作流或线上验收结果，部署状态待验证。

最高分使用 `localStorage`，不上传、不登录；存储隔离、禁用或清理会影响成绩留存。
