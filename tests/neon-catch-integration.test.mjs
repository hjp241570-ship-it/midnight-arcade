// 运行方式：node --test tests/neon-catch-integration.test.mjs
// 沿用仓库的 Node.js 内置测试与静态文件检查方式，无浏览器、服务或网络依赖。
// 本文件验证页面接线契约，不将源码匹配等同于真实浏览器交互验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const gamePath = resolve(ROOT, 'games/neon-catch.html');
const controllerPath = resolve(ROOT, 'js/neon-catch.js');
const corePath = resolve(ROOT, 'js/neon-catch-core.mjs');
const read = path => readFileSync(path, 'utf8');

function tags(source, name) {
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

function localFile(fromFile, reference) {
  assert.ok(reference, '资源引用不能为空');
  const url = new URL(reference, pathToFileURL(fromFile));
  assert.equal(url.protocol, 'file:', `资源必须来自本地：${reference}`);
  assert.equal(url.search, '', `资源不得携带查询串：${reference}`);
  assert.equal(url.hash, '', `资源不得携带片段：${reference}`);
  const target = resolve(fileURLToPath(url));
  const rel = relative(ROOT, target);
  assert.ok(rel && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel),
    `资源不得越出仓库：${reference}`);
  assert.equal(statSync(target).isFile(), true, `资源必须是文件：${reference}`);
  return target;
}

function binding(page, name, tagName) {
  const attribute = `data-neon-${name}`;
  const matches = tags(page, '[a-z][a-z0-9-]*').filter(tag => hasAttribute(tag, attribute));
  assert.equal(matches.length, 1, `${attribute} 必须在页面唯一声明`);
  assert.match(matches[0], new RegExp('^<' + tagName + '\\b', 'i'),
    `${attribute} 必须绑定到 ${tagName}`);
  return matches[0];
}

test('霓虹接球页面加载共享及专属样式、公共脚本和模块控制器', () => {
  const page = read(gamePath);
  assert.match(page, /<title>霓虹接球[^<]*<\/title>/);
  assert.ok((attr(tags(page, 'body')[0], 'class') || '').split(/\s+/).includes('neon-catch'),
    '页面必须保留专属样式作用域');
  const styles = tags(page, 'link')
    .filter(tag => (attr(tag, 'rel') || '').split(/\s+/).includes('stylesheet'))
    .map(tag => attr(tag, 'href'));
  for (const required of ['../css/style.css', '../css/neon-catch.css']) {
    assert.ok(styles.includes(required), `缺少样式入口：${required}`);
  }
  for (const reference of styles) localFile(gamePath, reference);
  const scripts = tags(page, 'script');
  assert.ok(scripts.some(tag => attr(tag, 'src') === '../js/common.js'), '保留公共脚本');
  const controllers = scripts.filter(tag => attr(tag, 'src') === '../js/neon-catch.js');
  assert.equal(controllers.length, 1, '游戏控制器只能加载一次');
  assert.equal(attr(controllers[0], 'type'), 'module');
  assert.equal(localFile(gamePath, attr(controllers[0], 'src')), controllerPath);
  for (const script of scripts) {
    const reference = attr(script, 'src');
    if (reference) localFile(gamePath, reference);
  }
});

test('画布可聚焦且有有效说明，成绩与状态有独立显示区域', () => {
  const page = read(gamePath);
  const canvas = binding(page, 'canvas', 'canvas');
  assert.equal(attr(canvas, 'id'), 'neon-catch-canvas');
  assert.equal(attr(canvas, 'tabindex'), '0');
  assert.ok(attr(canvas, 'aria-label'), '画布需要可访问名称');
  assert.ok(Number(attr(canvas, 'width')) > 0);
  assert.ok(Number(attr(canvas, 'height')) > 0);
  const ids = tags(page, '[a-z][a-z0-9-]*').map(tag => attr(tag, 'id')).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, '页面 id 不得重复');
  const descriptions = (attr(canvas, 'aria-describedby') || '').split(/\s+/).filter(Boolean);
  for (const required of ['keyboard-help', 'touch-help', 'rules-help', 'status']) {
    assert.ok(descriptions.includes(required), `画布必须关联 ${required}`);
  }
  for (const id of descriptions) assert.ok(ids.includes(id), `说明目标不存在：${id}`);
  for (const name of ['score', 'lives', 'combo']) {
    assert.ok(attr(binding(page, name, 'output'), 'aria-label'), `${name} 必须有名称`);
  }
  const status = binding(page, 'status', 'p');
  assert.equal(attr(status, 'role'), 'status');
  assert.equal(attr(status, 'aria-live'), 'polite');
  assert.equal(attr(status, 'aria-atomic'), 'true');
});

test('开始、暂停、重开与左右触控均为关联画布的真实按钮', () => {
  const page = read(gamePath);
  for (const name of ['start', 'pause', 'restart', 'left', 'right']) {
    const button = binding(page, name, 'button');
    assert.equal(attr(button, 'type'), 'button', `${name} 必须声明按钮类型`);
    assert.equal(attr(button, 'aria-controls'), 'neon-catch-canvas');
    if (name === 'left' || name === 'right') {
      assert.ok(attr(button, 'aria-label'), `${name} 触控按钮需要可访问名称`);
    }
  }
  assert.ok(hasAttribute(binding(page, 'pause', 'button'), 'disabled'), '未开始时暂停按钮应禁用');
  assert.equal(hasAttribute(binding(page, 'start', 'button'), 'disabled'), false);
  assert.equal(hasAttribute(binding(page, 'restart', 'button'), 'disabled'), false);
});

test('控制器选择器完整且与页面唯一元素逐项一致', () => {
  const page = read(gamePath);
  const controller = read(controllerPath);
  const block = controller.match(/const\s+selectors\s*=\s*\{([\s\S]*?)\};/);
  assert.ok(block, '控制器必须声明元素选择器映射');
  const entries = [...block[1].matchAll(/\b(\w+)\s*:\s*['"]\[data-neon-([a-z-]+)\]['"]/g)];
  const expected = {
    canvas: 'canvas', score: 'output', lives: 'output', combo: 'output', status: 'p',
    start: 'button', pause: 'button', restart: 'button', left: 'button', right: 'button'
  };
  assert.deepEqual(entries.map(match => match[1]).sort(), Object.keys(expected).sort(),
    '控制器必须绑定全部游戏控件，且不得重复');
  for (const [, key, name] of entries) {
    assert.equal(name, key, `控制器 ${key} 绑定到了错误的数据属性`);
    binding(page, name, expected[key]);
  }
  assert.match(controller, /Object\.entries\(selectors\)/, '必须实际遍历绑定映射');
  assert.match(controller, /doc\.querySelector\(selector\)/, '必须实际查询页面元素');
  assert.match(controller, /document\.addEventListener\('DOMContentLoaded'/);
  assert.match(controller, /initializeNeonCatch\(document\)/, '页面加载后必须初始化控制器');
});

test('模块控制器导入本地核心规则并将其接入生命周期和动画更新', () => {
  const controller = read(controllerPath);
  const imports = [...controller.matchAll(/\bimport\s+(?:[^'"]+?\s+from\s+)?['"]([^'"]+)['"]/g)]
    .map(match => match[1]);
  assert.ok(imports.includes('./neon-catch-core.mjs'), '控制器必须接入游戏核心模块');
  for (const reference of imports) localFile(controllerPath, reference);
  assert.equal(localFile(controllerPath, './neon-catch-core.mjs'), corePath);
  const coreImport = controller.match(/\bimport\s*\{([^}]+)\}\s*from\s*['"]\.\/neon-catch-core\.mjs['"]/);
  assert.ok(coreImport, '核心 API 应通过具名导入接入');
  const names = coreImport[1].split(',').map(name => name.trim()).filter(Boolean);
  const core = read(corePath);
  for (const name of ['createInitialState', 'startGame', 'pauseGame', 'restartGame', 'updateGame', 'GAME_STATES', 'RULES']) {
    assert.ok(names.includes(name), `缺少核心导入：${name}`);
    assert.match(core, new RegExp('\\bexport\\s+(?:function|const)\\s+' + name + '\\b'),
      `核心模块必须导出 ${name}`);
  }
  for (const name of ['createInitialState', 'startGame', 'pauseGame', 'restartGame', 'updateGame']) {
    assert.match(controller, new RegExp('\\b' + name + '\\s*\\('), `不能只导入而不调用 ${name}`);
  }
  assert.match(controller, /requestAnimationFrame\(tick\)/, '动画循环必须调度游戏帧');
  assert.match(controller, /state\s*=\s*updateGame\(state,\s*\{\s*direction:/,
    '帧更新必须把方向输入传入核心并保存返回状态');
});
