// 运行方式：node --test tests/penguin-fishing-integration.test.mjs
// 静态页面接线检查，无浏览器、网络或额外依赖。
// 源码契约检查不等同于真实浏览器交互测试；计分及计时行为由核心规则测试覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const homePath = resolve(ROOT, 'index.html');
const pagePath = resolve(ROOT, 'games/penguin-fishing.html');
const controllerPath = resolve(ROOT, 'js/penguin-fishing.js');
const read = path => readFileSync(path, 'utf8');

function tags(source, name = '[a-z][a-z0-9-]*') {
  return [...source.matchAll(new RegExp('<' + name + '\\b[^>]*>', 'gi'))]
    .map(match => match[0]);
}

function attr(tag, name) {
  const match = tag.match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*[\x27\x22]([^\x27\x22]*)[\x27\x22]', 'i'));
  return match ? match[1] : null;
}

function hasAttribute(tag, name) {
  return new RegExp('\\s' + name + '(?=\\s|=|/?>)', 'i').test(tag);
}

function localFile(from, reference) {
  assert.ok(reference, '本地资源引用不能为空');
  const url = new URL(reference, pathToFileURL(from));
  assert.equal(url.protocol, 'file:', `必须引用本地文件：${reference}`);
  assert.equal(url.search, '', '资源引用不得携带查询串');
  assert.equal(url.hash, '', '资源引用不得携带片段');
  const target = fileURLToPath(url);
  const rel = relative(ROOT, target);
  assert.ok(rel && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel),
    `资源必须位于仓库内：${reference}`);
  assert.ok(statSync(target).isFile(), `资源必须存在且为文件：${reference}`);
  return target;
}

function binding(page, name, tagName) {
  const attribute = `data-penguin-fishing-${name}`;
  const matches = tags(page).filter(tag => hasAttribute(tag, attribute));
  assert.equal(matches.length, 1, `${attribute} 必须唯一声明`);
  assert.match(matches[0], new RegExp('^<' + tagName + '\\b', 'i'));
  return matches[0];
}

function byId(page, id) {
  const matches = tags(page).filter(tag => attr(tag, 'id') === id);
  assert.equal(matches.length, 1, `${id} 必须唯一存在`);
  return matches[0];
}

test('首页企鹅钓鱼卡片提供唯一链接、NEW 标记及休闲搜索信息', () => {
  const home = read(homePath);
  const cards = home.match(/<article\b[^>]*>[\s\S]*?<\/article>/gi) || [];
  const matches = cards.filter(card => tags(card, 'a').some(tag => attr(tag, 'href') === 'games/penguin-fishing.html'));
  assert.equal(matches.length, 1, '企鹅钓鱼应仅有一张入口卡片');
  const card = matches[0];
  assert.equal(tags(home, 'a').filter(tag => attr(tag, 'href') === 'games/penguin-fishing.html').length, 1);
  assert.equal(attr(tags(card, 'article')[0], 'data-cat'), 'casual');
  assert.match(attr(tags(card, 'article')[0], 'data-name'), /企鹅钓鱼/);
  assert.match(attr(tags(card, 'article')[0], 'data-name'), /penguin fishing/);
  assert.match(card, /<h3>企鹅钓鱼<\/h3>/);
  assert.match(card, /<span\b[^>]*aria-label="新游戏"[^>]*>\s*NEW\s*<\/span>/);
  assert.equal(localFile(homePath, 'games/penguin-fishing.html'), pagePath);
});

test('首页仍保留代表性现有游戏入口', () => {
  const home = read(homePath);
  const links = tags(home, 'a').map(tag => attr(tag, 'href'));
  const expected = {
    snake: 2, '2048': 2, racing: 2, sandbox: 2,
    'cat-sushi': 1, 'neon-catch': 1, 'dinosaur-delivery': 1,
    'shadow-tailor': 1, 'air-hockey': 1, 'aurora-circuit': 1
  };
  for (const [name, count] of Object.entries(expected)) {
    const reference = `games/${name}.html`;
    assert.equal(links.filter(link => link === reference).length, count,
      `${name} 必须保留原有入口数量（包括精选卡片）`);
    localFile(homePath, reference);
  }
});

test('游戏页加载公共及专属 CSS、模块控制器与本地核心模块', () => {
  const page = read(pagePath);
  assert.match(page, /<title>企鹅钓鱼[^<]*<\/title>/);
  assert.ok((attr(tags(page, 'body')[0], 'class') || '').split(/\s+/).includes('penguin-fishing'));
  const styles = tags(page, 'link')
    .filter(tag => (attr(tag, 'rel') || '').split(/\s+/).includes('stylesheet'))
    .map(tag => attr(tag, 'href'));
  for (const reference of ['../css/style.css', '../css/penguin-fishing.css']) {
    assert.ok(styles.includes(reference), `缺少样式：${reference}`);
    localFile(pagePath, reference);
  }
  const scripts = tags(page, 'script');
  assert.ok(scripts.some(tag => attr(tag, 'src') === '../js/common.js'));
  const controllers = scripts.filter(tag => attr(tag, 'src') === '../js/penguin-fishing.js');
  assert.equal(controllers.length, 1);
  assert.equal(attr(controllers[0], 'type'), 'module');
  assert.equal(localFile(pagePath, attr(controllers[0], 'src')), controllerPath);
  const controller = read(controllerPath);
  assert.match(controller, /\bimport\s*\{[^}]+\}\s*from\s*['"]\.\/penguin-fishing-core\.mjs['"]/);
  localFile(controllerPath, './penguin-fishing-core.mjs');
  assert.match(controller, /document\.addEventListener\('DOMContentLoaded'/);
  assert.match(controller, /initializePenguinFishing\(document\)/);
});

test('画布关联真实玩法说明，HUD 和结束面板具备独立成绩区域', () => {
  const page = read(pagePath);
  const canvas = binding(page, 'canvas', 'canvas');
  assert.equal(attr(canvas, 'id'), 'penguin-fishing-canvas');
  assert.equal(attr(canvas, 'tabindex'), '0');
  assert.ok(attr(canvas, 'aria-label'));
  assert.ok(Number(attr(canvas, 'width')) > 0);
  assert.ok(Number(attr(canvas, 'height')) > 0);
  const ids = tags(page).map(tag => attr(tag, 'id')).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, '页面 ID 不得重复');
  const descriptions = (attr(canvas, 'aria-describedby') || '').split(/\s+/);
  for (const id of ['penguin-fishing-input-help', 'penguin-fishing-rules', 'penguin-fishing-status']) {
    assert.ok(descriptions.includes(id));
    byId(page, id);
  }
  byId(page, 'instructions');
  assert.match(page, /鼠标点击游戏画布/);
  assert.match(page, /手机上直接点按/);
  assert.match(page, /空格收竿/);
  assert.match(page, /每局60秒/);
  assert.match(page, /不同鱼有不同分值/);
  assert.match(page, /垃圾会扣分/);
  assert.match(page, /倒计时都会冻结/);
  assert.match(page, /最高纪录保存在当前浏览器本地/);
  for (const name of ['score', 'catches', 'time', 'best']) {
    assert.ok(attr(binding(page, name, 'output'), 'aria-label'));
  }
  const status = binding(page, 'status', 'p');
  assert.equal(attr(status, 'role'), 'status');
  assert.equal(attr(status, 'aria-live'), 'polite');
  assert.ok(hasAttribute(binding(page, 'result', 'section'), 'hidden'));
  for (const name of ['final-score', 'final-catches', 'final-best']) binding(page, name, 'dd');
});

test('开始、暂停、重新开始和收竿均提供真实且可聚焦的按钮入口', () => {
  const page = read(pagePath);
  for (const name of ['start', 'pause', 'restart', 'reel']) {
    const button = binding(page, name, 'button');
    assert.equal(attr(button, 'type'), 'button');
    assert.equal(attr(button, 'aria-controls'), 'penguin-fishing-canvas');
    assert.ok(attr(button, 'aria-label'));
    assert.equal(hasAttribute(button, 'disabled'), name === 'pause' || name === 'reel');
  }
  assert.equal(attr(binding(page, 'pause', 'button'), 'aria-pressed'), 'false');
  assert.match(page, />开始游戏<\/button>/);
  assert.match(page, />暂停<\/button>/);
  assert.match(page, />重新开始<\/button>/);
});

test('控制器绑定页面元素并接入点击、触屏合成点击和空格收竿', () => {
  const page = read(pagePath);
  const controller = read(controllerPath);
  const block = controller.match(/const\s+names\s*=\s*\[([^\]]+)\]/);
  assert.ok(block, '应声明页面绑定名称列表');
  const names = [...block[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
  const expected = ['stage', 'canvas', 'score', 'catches', 'time', 'best', 'status', 'reel',
    'start', 'pause', 'restart', 'result', 'final-score', 'final-catches', 'final-best'];
  assert.deepEqual([...names].sort(), [...expected].sort());
  for (const name of names) binding(page, name, '[a-z][a-z0-9-]*');
  assert.ok(controller.includes('doc.querySelector(`[data-penguin-fishing-${name}]`)'));
  for (const statement of [
    "listen(canvas, 'click', reel)", "listen(el.reel, 'click', reel)",
    "listen(el.start, 'click', begin)", "listen(el.restart, 'click', restart)",
    "listen(el.pause, 'click',", "listen(canvas, 'keydown',"
  ]) assert.ok(controller.includes(statement), `缺少事件入口：${statement}`);
  // 标准 click 同时覆盖鼠标、触摸合成点击与辅助技术，无需另绑 touchend。
  assert.match(read(resolve(ROOT, 'css/penguin-fishing.css')), /touch-action:\s*manipulation/);
  assert.match(controller, /event\.code\s*!==\s*'Space'/);
  assert.match(controller, /event\.key\s*!==\s*' '/);
  assert.match(controller, /event\.preventDefault\(\)/);
  assert.match(controller, /if\s*\(!event\.repeat\)\s*reel\(\)/);
  assert.match(controller, /const\s+result\s*=\s*reelIn\(state,\s*now\(\)\)/);
  assert.match(controller, /commit\(result\.nextState\)/);
  for (const name of ['startGame', 'pauseGame', 'resumeGame', 'restartGame', 'updateGame']) {
    assert.match(controller, new RegExp('\\b' + name + '\\s*\\('), `核心操作必须实际调用：${name}`);
  }
});
