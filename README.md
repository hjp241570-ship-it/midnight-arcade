# 深夜游戏厅 — 手写代码版

不是套模板，不是单文件作品页。这是一个多文件、多页面的完整网站，全部手写代码，零框架、零依赖、零后端。

## 选题
凌晨四点也不打烊的深夜游戏厅：5 个游戏都能真玩，最高分存在浏览器本地。

## 文件结构
```
midnight-arcade/
├── index.html            首页：游戏卡片 + 最高分榜
├── css/style.css         全站样式（深色霓虹风，手机自适应）
├── js/common.js          公共代码：本地最高分保存 / 读取 / 榜单
├── js/snake.js           贪吃蛇：Canvas + 循环 + 碰撞
├── js/game2048.js        2048：4x4 滑动合并算法
├── js/memory.js          记忆翻牌：洗牌 + 配对
├── js/whack.js           打地鼠：随机计时器
├── js/reaction.js        反应测试：时间戳对比，5 次取平均
├── games/snake.html
├── games/2048.html
├── games/memory.html
├── games/whack.html
└── games/reaction.html
```

## 本地运行
```bash
cd midnight-arcade
python3 -m http.server 8000
# 打开 http://localhost:8000
```
直接双击 index.html 也能打开，但用 http.server 更接近线上效果。

## 部署到 xingxi.ggff.net（Cloudflare）
1. 把 `midnight-arcade` 这个文件夹整个上传（Direct Upload / 拖文件夹）
2. 首页就是 `index.html`，不用改名
3. 每个文件都远小于 25MB，不用拼成一个大文件
4. 域名、绑定都不用动，上传完部署即生效

## 游戏说明
- 贪吃蛇：方向键 / WASD / 屏幕按钮，吃红点 +10 分，越吃越快
- 2048：方向键 / 滑动合并，拼出 2048
- 记忆翻牌：16 张牌找 8 对，得分 = 1000 − 步数×10
- 打地鼠：30 秒，点中 +1 分
- 反应测试：5 次取平均，越小越好，提前点算犯规

最高分存在 `localStorage`，只在你自己的浏览器里，不上传、不登录。
