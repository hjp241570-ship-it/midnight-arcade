# Midnight Arcade 云端编辑规则

- Gemini 只可编辑站点根目录下的 `index.html` 和 `games/`、`css/`、`js/` 内的静态资源。保留可用的首页及未涉及的游戏功能。
- `.github/`、`commander-worker/`、Wrangler 配置、此文件及其余路径均禁止修改。站点目录内也禁止创建隐藏文件、链接、依赖目录或部署配置。
- 使用文件读取和编辑工具直接完成站点变更。保留现有的 HTML、CSS、JavaScript 结构和相对链接约定。Git 提交、推送和部署交由自动化流程处理。
