// 运行方式：node --test tests/football-integration.test.mjs
// 只读取仓库静态文件；不要求启动服务，也不将文件存在等同于浏览器交互已验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const homepagePath = resolve(ROOT, 'index.html');
const gamePath = resolve(ROOT, 'games/football.html');
const controllerPath = resolve(ROOT, 'js/football.js');

function read(path) {
  return readFileSync(path, 'utf8');
}

function attr(tag, name) {
  const match = tag.match(new RegExp('\\b' + name + '\\s*=\\s*[\\x27\\x22]([^\\x27\\x22]+)[\\x27\\x22]', 'i'));
  return match ? match[1] : null;
}

function tags(source, name) {
  return [...source.matchAll(new RegExp('<' + name + '\\b[^>]*>', 'gi'))]
    .map(match => match[0]);
}

function localFile(fromFile, reference) {
  assert.ok(reference, `${fromFile} 存在空资源引用`);
  const url = new URL(reference, pathToFileURL(fromFile));
  assert.equal(url.protocol, 'file:', `资源应为本地文件：${reference}`);
  assert.equal(url.search, '', `本地资源不应带查询串：${reference}`);
  assert.equal(url.hash, '', `本地资源不应带片段：${reference}`);
  const target = resolve(fileURLToPath(url));
  const rel = relative(ROOT, target);
  assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel),
    `资源引用不得越出仓库：${reference}`);
  assert.equal(statSync(target).isFile(), true, `引用目标必须是文件：${reference}`);
  return target;
}

function hasId(source, id) {
  return new RegExp('\\bid=[\\x27\\x22]' + id + '[\\x27\\x22]', 'i').test(source);
}

test('首页提供指向足球游戏页面的有效入口', () => {
  const homepage = read(homepagePath);
  const entry = tags(homepage, 'a')
    .find(tag => attr(tag, 'href') === 'games/football.html');
  assert.ok(entry, '首页必须提供指向足球游戏页面的入口');
  assert.equal(localFile(homepagePath, attr(entry, 'href')), gamePath);
});

test('足球游戏页面引用的样式、交互脚本和规则模块路径均有效', () => {
  const gamePage = read(gamePath);
  const styleRefs = tags(gamePage, 'link')
    .filter(tag => (attr(tag, 'rel') || '').toLowerCase().split(/\s+/).includes('stylesheet'))
    .map(tag => attr(tag, 'href'));
  assert.ok(styleRefs.length >= 2, '页面应引用共享样式和足球游戏专属样式');
  for (const reference of styleRefs) localFile(gamePath, reference);

  const scriptTags = tags(gamePage, 'script');
  const moduleScript = scriptTags.find(tag => (attr(tag, 'type') || '').toLowerCase() === 'module');
  assert.ok(moduleScript, '页面必须引用足球游戏交互模块');
  assert.equal(attr(moduleScript, 'src'), '../js/football.js');
  assert.equal(localFile(gamePath, attr(moduleScript, 'src')), controllerPath);

  const controller = read(controllerPath);
  const imports = [...controller.matchAll(/\bimport\s+(?:[^'\x22]+?\s+from\s+)?['\x22]([^'\x22]+)['\x22]/g)]
    .map(match => match[1]);
  assert.ok(imports.includes('./football-core.mjs'), '交互脚本必须引用足球点球规则模块');
  for (const reference of imports) localFile(controllerPath, reference);
});

test('游戏页面包含开始、射门、结果和重新开始所需界面元素', () => {
  const gamePage = read(gamePath);
  const requiredIds = [
    'screen-start', 'start-game',
    'screen-play', 'shoot',
    'screen-result', 'final-score', 'result-message', 'restart-game'
  ];
  for (const id of requiredIds) {
    assert.ok(hasId(gamePage, id), `页面缺少游戏流程所需元素：${id}`);
  }

  const buttons = tags(gamePage, 'button');
  for (const id of ['start-game', 'shoot', 'restart-game']) {
    const button = buttons.find(tag => attr(tag, 'id') === id);
    assert.ok(button, `${id} 必须是可操作按钮`);
    assert.equal(attr(button, 'type'), 'button', `${id} 必须声明 type=button`);
  }

  const controller = read(controllerPath);
  const referencedIds = [...controller.matchAll(/getElementById\(\s*['\x27\x22]([^'\x27\x22]+)['\x27\x22]\s*\)/g)]
    .map(match => match[1]);
  assert.ok(referencedIds.length > 0, '交互脚本应通过 DOM id 获取页面元素');
  for (const id of new Set(referencedIds)) {
    assert.ok(hasId(gamePage, id), `交互脚本引用的 DOM id 未在页面声明：${id}`);
  }
});
