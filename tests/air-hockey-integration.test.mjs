// 运行方式：node --test tests/air-hockey-integration.test.mjs
// 本文件只检查静态入口、资源和模块引用，不将文件存在等同于浏览器交互正常。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const homepagePath = resolve(ROOT, 'index.html');
const gamePath = resolve(ROOT, 'games/air-hockey.html');
const controllerPath = resolve(ROOT, 'js/air-hockey.js');

function read(path) {
  return readFileSync(path, 'utf8');
}

function assertFile(path, message = path) {
  assert.equal(statSync(path).isFile(), true, `${message} 必须是文件`);
}

function attr(tag, name) {
  const match = tag.match(new RegExp('\\b' + name + '\\s*=\\s*[\\x27\\x22]([^\\x27\\x22]+)[\\x27\\x22]', 'i'));
  return match ? match[1] : null;
}

function localFile(fromFile, reference) {
  assert.ok(reference, `${fromFile} 存在空引用`);
  const url = new URL(reference, pathToFileURL(fromFile));
  assert.equal(url.protocol, 'file:', `只允许本地文件引用：${reference}`);
  assert.equal(url.search, '', `本地资源不应带查询串：${reference}`);
  assert.equal(url.hash, '', `本地资源不应带片段：${reference}`);
  const target = resolve(fileURLToPath(url));
  const rel = relative(ROOT, target);
  assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel),
    `引用不得越出仓库：${reference}`);
  return target;
}

function tags(source, name) {
  return [...source.matchAll(new RegExp('<' + name + '\\b[^>]*>', 'gi'))]
    .map(match => match[0]);
}

function hasId(source, id) {
  return new RegExp('\\bid=[\\x27\\x22]' + id + '[\\x27\\x22]', 'i').test(source);
}

test('首页存在可解析到霓虹气垫球页面的入口，游戏页可以返回首页', () => {
  const homepage = read(homepagePath);
  const anchors = tags(homepage, 'a').map(tag => ({ tag, href: attr(tag, 'href') }));
  const entry = anchors.find(item => item.href === 'games/air-hockey.html');
  assert.ok(entry, '首页必须提供霓虹气垫球入口');
  assert.equal(localFile(homepagePath, entry.href), gamePath);

  const gamePage = read(gamePath);
  const returnLinks = tags(gamePage, 'a').map(tag => attr(tag, 'href'))
    .filter(Boolean);
  assert.ok(returnLinks.includes('../index.html'), '游戏页必须提供返回首页链接');
  assert.equal(localFile(gamePath, '../index.html'), homepagePath);
});

test('气垫球页面引用的本地样式、脚本和模块文件均存在', () => {
  const gamePage = read(gamePath);
  const styleRefs = tags(gamePage, 'link')
    .filter(tag => (attr(tag, 'rel') || '').toLowerCase().split(/\s+/).includes('stylesheet'))
    .map(tag => attr(tag, 'href'));
  const scriptTags = tags(gamePage, 'script');
  const scriptRefs = scriptTags.map(tag => attr(tag, 'src')).filter(Boolean);

  assert.ok(styleRefs.length >= 2, '游戏页应同时引用共享样式和专属样式');
  for (const reference of styleRefs) assertFile(localFile(gamePath, reference), reference);
  for (const reference of scriptRefs) assertFile(localFile(gamePath, reference), reference);

  const moduleScript = scriptTags.find(tag => attr(tag, 'type') === 'module');
  assert.ok(moduleScript, '游戏页必须引用 ES 模块控制器');
  assert.equal(attr(moduleScript, 'src'), '../js/air-hockey.js');

  const controller = read(controllerPath);
  const imports = [...controller.matchAll(/\bimport\s+(?:[^'\x22]+?\s+from\s+)?['\x22]([^'\x22]+)['\x22]/g)]
    .map(match => match[1]);
  assert.ok(imports.includes('./air-hockey-core.mjs'), '控制器必须引用气垫球核心模块');
  for (const reference of imports) assertFile(localFile(controllerPath, reference), reference);
});

test('页面具备控制器需要的控件，并且 DOM id 与控制器引用一致', () => {
  const gamePage = read(gamePath);
  const controller = read(controllerPath);
  const requiredIds = [
    'air-hockey-canvas', 'status', 'start', 'pause', 'restart', 'mute',
    'player-score', 'computer-score', 'best'
  ];

  for (const id of requiredIds) {
    assert.ok(hasId(gamePage, id), `页面缺少必要控件：${id}`);
  }

  const buttonTags = tags(gamePage, 'button');
  for (const id of ['start', 'pause', 'restart', 'mute']) {
    const button = buttonTags.find(tag => attr(tag, 'id') === id);
    assert.ok(button, `${id} 必须是按钮控件`);
    assert.equal(attr(button, 'type'), 'button', `${id} 必须显式声明 type=button`);
  }
  assert.match(gamePage, /\brole=['\x27\x22]status['\x27\x22]/i,
    '页面必须提供状态播报区域');
  assert.match(gamePage, /<canvas\b[^>]*\baria-label=['\x27\x22]/i,
    'Canvas 必须提供可识别的 aria-label');

  const controllerIds = [...controller.matchAll(/getElementById\(\s*['\x27\x22]([^'\x27\x22]+)['\x27\x22]\s*\)/g)]
    .map(match => match[1]);
  assert.ok(controllerIds.length > 0, '控制器应通过 id 获取页面控件');
  for (const id of new Set(controllerIds)) {
    assert.ok(hasId(gamePage, id), `控制器引用的 DOM id 未在页面声明：${id}`);
  }
});

test('静态集成检查不伪装成浏览器验证', () => {
  const gamePage = read(gamePath);
  const controller = read(controllerPath);
  assert.match(gamePage, /<script\b[^>]*\btype=['\x27\x22]module['\x27\x22][^>]*\bsrc=['\x27\x22]\.\.\/js\/air-hockey\.js['\x27\x22]/i);
  assert.match(controller, /requestAnimationFrame\(frame\)/,
    '控制器应包含动画驱动，但静态测试不据此断言浏览器交互正常');
});
