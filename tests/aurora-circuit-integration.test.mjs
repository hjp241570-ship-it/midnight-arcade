// 运行方式：node --test tests/aurora-circuit-integration.test.mjs
// 只读取仓库静态文件；不启动服务，也不调用浏览器或外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const homepagePath = resolve(ROOT, 'index.html');
const gamePath = resolve(ROOT, 'games/aurora-circuit.html');
const controllerPath = resolve(ROOT, 'js/aurora-circuit.js');

function read(path) {
  return readFileSync(path, 'utf8');
}

function tags(source, name) {
  return [...source.matchAll(new RegExp('<' + name + '\\b[^>]*>', 'gi'))]
    .map(match => match[0]);
}

function attr(tag, name) {
  const match = tag.match(new RegExp('\\b' + name + '\\s*=\\s*[\\x27\\x22]([^\\x27\\x22]+)[\\x27\\x22]', 'i'));
  return match ? match[1] : null;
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

test('首页提供指向轨道折光页面的有效入口', () => {
  const homepage = read(homepagePath);
  const entry = tags(homepage, 'a')
    .find(tag => attr(tag, 'href') === 'games/aurora-circuit.html');
  assert.ok(entry, '首页必须提供指向轨道折光页面的入口');
  assert.equal(localFile(homepagePath, attr(entry, 'href')), gamePath);
});

test('轨道折光页面引用有效的控制器和样式资源', () => {
  const gamePage = read(gamePath);
  const styleRefs = tags(gamePage, 'link')
    .filter(tag => (attr(tag, 'rel') || '').toLowerCase().split(/\s+/).includes('stylesheet'))
    .map(tag => attr(tag, 'href'));
  assert.ok(styleRefs.includes('../css/aurora-circuit.css'), '页面必须引用轨道折光专属样式');
  assert.ok(styleRefs.includes('../css/style.css'), '页面必须引用共享样式');
  for (const reference of styleRefs) localFile(gamePath, reference);

  const moduleScript = tags(gamePage, 'script')
    .find(tag => (attr(tag, 'type') || '').toLowerCase() === 'module');
  assert.ok(moduleScript, '页面必须引用轨道折光浏览器控制器');
  assert.equal(attr(moduleScript, 'src'), '../js/aurora-circuit.js');
  assert.equal(localFile(gamePath, attr(moduleScript, 'src')), controllerPath);
});
