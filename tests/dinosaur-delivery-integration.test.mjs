// 运行：node --test tests/dinosaur-delivery-integration.test.mjs
// 沿用现有 Node 内置测试与静态源码检查，不依赖 DOM、服务或网络。
// 静态契约检查不能替代真实浏览器交互测试。接线缺陷必须使测试失败，不能跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const homePath = resolve(ROOT, 'index.html');
const pagePath = resolve(ROOT, 'games/dinosaur-delivery.html');
const controllerPath = resolve(ROOT, 'js/dinosaur-delivery.js');
const read = path => readFileSync(path, 'utf8');

function tags(source, name = '[a-z][a-z0-9-]*') {
  return [...source.matchAll(new RegExp('<' + name + '\\b[^>]*>', 'gi'))].map(match => match[0]);
}

function attr(tag, name) {
  const match = tag.match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*[\x27\x22]([^\x27\x22]*)[\x27\x22]', 'i'));
  return match ? match[1] : null;
}

function has(tag, name) {
  return new RegExp('\\s' + name + '(?=\\s|=|/?>)', 'i').test(tag);
}

function binding(page, name, kind) {
  const matches = tags(page).filter(tag => has(tag, `data-dino-${name}`));
  assert.equal(matches.length, 1, `data-dino-${name} 必须唯一`);
  assert.match(matches[0], new RegExp('^<' + kind + '\\b', 'i'));
  return matches[0];
}

function localFile(from, reference) {
  assert.ok(reference, '本地资源引用不能为空');
  const url = new URL(reference, pathToFileURL(from));
  assert.equal(url.protocol, 'file:');
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
  const target = resolve(fileURLToPath(url));
  const rel = relative(ROOT, target);
  assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\'),
    `引用不得越出仓库：${reference}`);
  assert.equal(statSync(target).isFile(), true, `资源必须存在：${reference}`);
  return target;
}

test('首页同一卡片包含恐龙快递员、有效入口与 NEW 标记，并支持分类搜索', () => {
  const home = read(homePath);
  const cards = [...home.matchAll(/<article\b[^>]*>[\s\S]*?<\/article>/gi)]
    .map(match => match[0])
    .filter(card => tags(card, 'a').some(tag => attr(tag, 'href') === 'games/dinosaur-delivery.html'));
  assert.equal(cards.length, 1, '恐龙快递员入口必须唯一');
  const card = cards[0];
  assert.match(card, /<h3>恐龙快递员<\/h3>/);
  assert.match(card, /<span\b[^>]*>\s*NEW\s*<\/span>/);
  const article = tags(card, 'article')[0];
  assert.equal(attr(article, 'data-cat'), 'action');
  assert.ok(attr(article, 'data-name').includes('恐龙快递员'));
  const entry = tags(card, 'a').find(tag => attr(tag, 'href') === 'games/dinosaur-delivery.html');
  assert.equal(localFile(homePath, attr(entry, 'href')), pagePath);
  const gridStart = home.indexOf('id="gameGrid"');
  assert.ok(gridStart >= 0 && home.indexOf(card) > gridStart && home.indexOf(card) < home.indexOf('id="emptyTip"'),
    '入口必须位于可筛选的游戏列表中');
});

test('页面加载共享资源、独立样式与唯一模块控制器', () => {
  const page = read(pagePath);
  assert.match(page, /<title>恐龙快递员[^<]*<\/title>/);
  const styles = tags(page, 'link').filter(tag => (attr(tag, 'rel') || '').split(/\s+/).includes('stylesheet'));
  for (const required of ['../css/style.css', '../css/dinosaur-delivery.css']) {
    assert.ok(styles.some(tag => attr(tag, 'href') === required), `缺少 ${required}`);
  }
  for (const tag of styles) localFile(pagePath, attr(tag, 'href'));
  const scripts = tags(page, 'script');
  assert.ok(scripts.some(tag => attr(tag, 'src') === '../js/common.js'));
  const controllers = scripts.filter(tag => attr(tag, 'src') === '../js/dinosaur-delivery.js');
  assert.equal(controllers.length, 1);
  assert.equal(attr(controllers[0], 'type'), 'module');
  assert.equal(localFile(pagePath, attr(controllers[0], 'src')), controllerPath);
  for (const tag of scripts) if (attr(tag, 'src')) localFile(pagePath, attr(tag, 'src'));
});

test('画布可聚焦、尺寸有效，键盘触控规则说明均可访问', () => {
  const page = read(pagePath);
  const canvas = binding(page, 'canvas', 'canvas');
  assert.equal(attr(canvas, 'tabindex'), '0');
  assert.ok(Number(attr(canvas, 'width')) > 0);
  assert.ok(Number(attr(canvas, 'height')) > 0);
  assert.ok(attr(canvas, 'aria-label'));
  const ids = tags(page).map(tag => attr(tag, 'id')).filter(Boolean);
  assert.equal(ids.length, new Set(ids).size, '页面 ID 不得重复');
  const descriptions = (attr(canvas, 'aria-describedby') || '').split(/\s+/);
  for (const id of ['keyboard-help', 'touch-help', 'rules-help', 'dino-status']) {
    assert.ok(descriptions.includes(id), `画布缺少说明关联：${id}`);
  }
  for (const id of descriptions) assert.ok(ids.includes(id), `说明目标不存在：${id}`);
  for (const text of ['新手配送指南', '空格', '鼠标', '轻触', '岩石', '倒木', '带刺植物', '送达包裹越多', '碰撞次数越少']) {
    assert.ok(page.includes(text), `缺少玩法说明：${text}`);
  }
});

test('开始暂停重开是真实按钮且关联画布，初始状态正确', () => {
  const page = read(pagePath);
  const canvasId = attr(binding(page, 'canvas', 'canvas'), 'id');
  for (const name of ['start', 'pause', 'restart']) {
    const button = binding(page, name, 'button');
    assert.equal(attr(button, 'type'), 'button');
    assert.ok((attr(button, 'aria-controls') || '').split(/\s+/).includes(canvasId));
    assert.equal(has(button, 'disabled'), name === 'pause');
  }
  for (const label of ['开始游戏', '暂停', '重新开始']) {
    assert.match(page, new RegExp('<button\\b[^>]*>' + label + '</button>'));
  }
});

test('配送数据、进度与隐藏结果页面具备完整独立标记', () => {
  const page = read(pagePath);
  for (const name of ['packages', 'collisions', 'score']) binding(page, name, 'output');
  const status = binding(page, 'status', 'p');
  assert.equal(attr(status, 'role'), 'status');
  assert.equal(attr(status, 'aria-live'), 'polite');
  const progress = binding(page, 'progress', 'progress');
  assert.equal(attr(progress, 'max'), '100');
  assert.equal(attr(progress, 'value'), '0');
  binding(page, 'progress-text', 'output');
  assert.ok(tags(page, 'label').some(tag => attr(tag, 'for') === attr(progress, 'id')));
  const result = binding(page, 'result', 'section');
  assert.ok(has(result, 'hidden'), '结果在开始前应隐藏');
  const title = binding(page, 'result-title', 'h2');
  assert.equal(attr(result, 'aria-labelledby'), attr(title, 'id'));
  binding(page, 'result-summary', 'p');
  for (const name of ['delivered', 'collisions', 'score', 'rating']) binding(page, `result-${name}`, 'output');
});

test('控制器导入核心规则并在 DOM 就绪后初始化', () => {
  const controller = read(controllerPath);
  assert.match(controller, /\bimport\s+\*\s+as\s+core\s+from\s+['"]\.\/dinosaur-delivery-core\.mjs['"]/);
  localFile(controllerPath, './dinosaur-delivery-core.mjs');
  assert.match(controller, /document\.addEventListener\('DOMContentLoaded'/);
  assert.match(controller, /initializeDinosaurDelivery\(document\)/);
  for (const name of ['createInitialState', 'startGame', 'pauseGame', 'restartGame', 'updateGame']) {
    assert.match(controller, new RegExp('core\\.' + name + '\\s*\\('));
  }
  assert.match(controller, /requestAnimationFrame\(tick\)/);
});

test('控制器实际查询的每个必需选择器必须匹配页面唯一元素', () => {
  const page = read(pagePath);
  const controller = read(controllerPath);
  // 从真实绑定声明提取名字与选择器前缀，而不是替控制器猜测别名。
  const block = controller.match(/const\s+names\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(block, '需要可检查的必需控件声明');
  const names = [...block[1].matchAll(/['"]([a-z-]+)['"]/g)].map(match => match[1]);
  assert.ok(names.length > 0);
  const query = controller.match(/doc\.querySelector\(`\[([a-z-]+)-\$\{name\}\], #([a-z-]+)-\$\{name\}`\)/);
  assert.ok(query, '必须检查控制器实际使用的选择器；绑定方式变更时应同步此契约测试');
  const allTags = tags(page);
  const failures = names.map(name => {
    const attribute = `${query[1]}-${name}`;
    const id = `${query[2]}-${name}`;
    const count = allTags.filter(tag => has(tag, attribute) || attr(tag, 'id') === id).length;
    return count === 1 ? null : `${name}: [${attribute}], #${id} 匹配 ${count} 个元素`;
  }).filter(Boolean);
  assert.deepEqual(failures, [],
    '页面与控制器接线不一致，初始化会提前返回；发布前必须修复，不能仅验证页面存在按钮。\n' + failures.join('\n'));
});
