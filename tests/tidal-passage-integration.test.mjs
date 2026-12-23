// 运行：node --test tests/tidal-passage-core.test.mjs tests/tidal-passage-integration.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import test from 'node:test';

const repo = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, repo), 'utf8');
const pagePath = '/games/tidal-passage.html';
const site = new URL('https://arcade.test/');
const page = new URL(pagePath, site);
const html = read('games/tidal-passage.html');

class Element extends EventTarget {
  constructor(tagName, attributes = new Map()) {
    super();
    this.tagName = tagName.toUpperCase();
    this.attributes = attributes;
    this.children = [];
  }

  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }

  get dataset() {
    return Object.fromEntries([...this.attributes]
      .filter(([name]) => name.startsWith('data-'))
      .map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()), value]));
  }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(value) { this.toggleBoolean('disabled', value); }
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(value) { this.toggleBoolean('hidden', value); }
  toggleBoolean(name, value) {
    if (value) this.setAttribute(name, '');
    else this.removeAttribute(name);
  }

  get textContent() {
    return this.children.map(child => typeof child === 'string' ? child : child.textContent).join('');
  }
  set textContent(value) { this.children = [String(value)]; }
  get value() { return this.textContent; }
  set value(value) { this.textContent = value; }

  querySelectorAll(selector) {
    const id = /^#([\w-]+)$/.exec(selector);
    const attr = /^\[([\w-]+)\]$/.exec(selector);
    assert.ok(id || attr || /^[a-z][\w-]*$/i.test(selector), `夹具不支持选择器：${selector}`);
    const matches = [];
    function visit(parent) {
      for (const child of parent.children) {
        if (!(child instanceof Element)) continue;
        if (id ? child.getAttribute('id') === id[1]
          : attr ? child.hasAttribute(attr[1]) : child.tagName === selector.toUpperCase()) {
          matches.push(child);
        }
        visit(child);
      }
    }
    visit(this);
    return matches;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  click() {
    assert.equal(this.tagName, 'BUTTON');
    if (!this.disabled) this.dispatchEvent(new Event('click', { cancelable: true }));
  }
}

// 仅解析这两个静态页面所用的显式 HTML；保留实际层级、属性和文本。
// 不执行内联脚本或内联事件处理器；交互由实际控制器注册的监听器驱动。
function parsePage(source) {
  const root = new Element('#document');
  const stack = [root];
  const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
  const markup = source.replace(/(<script\b[^>]*>)[\s\S]*?(<\/script\s*>)/gi, '$1$2');
  const tokens = /<!--[\s\S]*?-->|<![^>]*>|<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>|[^<]+|</gi;
  for (const [token, closing, name, rawAttributes] of markup.matchAll(tokens)) {
    const parent = stack.at(-1);
    if (!name) {
      if (!token.startsWith('<!')) parent.children.push(token);
      continue;
    }
    const tag = name.toLowerCase();
    if (closing) {
      assert.equal(parent.tagName, tag.toUpperCase(), `未正确嵌套的结束标签：${token}`);
      stack.pop();
      continue;
    }
    const attributes = new Map();
    for (const [, key, double, single, unquoted] of rawAttributes.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attributes.set(key.toLowerCase(), double ?? single ?? unquoted ?? '');
    }
    const element = new Element(tag, attributes);
    parent.children.push(element);
    if (!voidTags.has(tag)) stack.push(element);
  }
  assert.equal(stack.length, 1, '页面不应留下未闭合标签');
  return root;
}

function one(root, selector, tag) {
  const matches = root.querySelectorAll(selector);
  assert.equal(matches.length, 1, `页面必须恰有一个 ${selector}`);
  if (tag) assert.equal(matches[0].tagName, tag.toUpperCase());
  return matches[0];
}

function fixture() {
  const doc = parsePage(html);
  const root = one(doc, '#tidal-game', 'section');
  const elements = { root };
  for (const [key, id, tag] of [
    ['status', 'game-status', 'p'], ['turn', 'turn-value', 'output'],
    ['hull', 'hull-value', 'output'], ['fuel', 'fuel-value', 'output'],
    ['tide', 'tide-value', 'output'], ['weather', 'weather-hint', 'p'],
    ['message', 'game-message', 'p'], ['start', 'start-button', 'button'],
    ['pause', 'pause-button', 'button'], ['restart', 'restart-button', 'button'],
    ['panel', 'end-panel', 'section']
  ]) {
    elements[key] = one(root, `#${id}`, tag);
  }
  elements.endTitle = one(elements.panel, '#end-title', 'h2');
  elements.endRestart = one(elements.panel, '#end-restart-button', 'button');
  for (const id of ['end-title', 'end-restart-button']) one(root, `#${id}`);
  const routes = root.querySelectorAll('[data-route]');
  assert.deepEqual(routes.map(button => button.dataset.route).sort(), ['channel', 'north', 'south']);
  assert.ok(routes.every(button => button.tagName === 'BUTTON' && button.getAttribute('type') === 'button'));
  elements.routes = Object.fromEntries(routes.map(button => [button.dataset.route, button]));
  return elements;
}

async function importController() {
  // 浏览器将 .js 作为 ES 模块加载。为避免依赖 Node 对 .js 的包类型判定，
  // 以模块 URL 导入实际源码，仅将真实核心模块的相对导入换成文件 URL。
  const controller = new URL('js/tidal-passage.js', repo);
  const source = readFileSync(controller, 'utf8');
  const coreImport = /\bfrom\s+(['"])(\.\/tidal-passage-core\.mjs)\1/g;
  assert.equal([...source.matchAll(coreImport)].length, 1);
  const moduleSource = source.replace(coreImport, (_, quote, path) => `from ${quote}${new URL(path, controller).href}${quote}`);
  return import(`data:text/javascript,${encodeURIComponent(moduleSource)}`);
}

async function setup(t) {
  const ui = fixture();
  const { createTidalNavigationController } = await importController();
  const game = createTidalNavigationController(ui.root);
  t.after(() => game.destroy());
  return { ui, game };
}

function assertRoutesDisabled(ui, disabled) {
  for (const button of Object.values(ui.routes)) assert.equal(button.disabled, disabled);
}

function assertHud(ui, { turn, hull, fuel }, tide) {
  for (const [element, value] of [[ui.turn, turn], [ui.hull, hull], [ui.fuel, fuel], [ui.tide, tide]]) {
    assert.equal(element.textContent, String(value));
    assert.equal(element.value, String(value));
  }
}

const progress = ({ status, turn, fuel, hull, position, route, tide, weather, score }) =>
  ({ status, turn, fuel, hull, position, route, tide, weather, score });

function assertLocalReference(reference, from, expectedPath) {
  assert.ok(reference, `缺少 ${expectedPath} 的引用`);
  const url = new URL(reference, from);
  assert.equal(url.href, new URL(expectedPath, site).href);
  assert.ok(statSync(new URL(expectedPath.slice(1), repo)).isFile(), `${expectedPath} 必须存在`);
}

test('首页益智卡片指向真实游戏页；页面引用共享样式、游戏样式和控制器模块', () => {
  const home = parsePage(read('index.html'));
  const grid = one(home, '#gameGrid');
  const cards = grid.querySelectorAll('article').filter(card => (card.getAttribute('data-name') ?? '').includes('潮汐航迹'));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].getAttribute('data-cat'), 'puzzle');
  assertLocalReference(one(cards[0], 'a').getAttribute('href'), site, pagePath);

  const doc = parsePage(html);
  const styles = doc.querySelectorAll('link').filter(link => (link.getAttribute('rel') ?? '').split(/\s+/).includes('stylesheet'));
  for (const path of ['/css/style.css', '/css/tidal-passage.css']) {
    const links = styles.filter(link => new URL(link.getAttribute('href'), page).pathname === path);
    assert.equal(links.length, 1, `缺少或重复引用 ${path}`);
    assertLocalReference(links[0].getAttribute('href'), page, path);
  }
  const modules = doc.querySelectorAll('script').filter(script => script.getAttribute('type') === 'module');
  assert.equal(modules.length, 1);
  assertLocalReference(modules[0].getAttribute('src'), page, '/js/tidal-passage.js');
});

test('窄屏适配静态检查：设备视口、双栏内容与媒体查询存在', () => {
  const doc = parsePage(html);
  const viewport = doc.querySelectorAll('meta').find(meta => meta.getAttribute('name') === 'viewport');
  assert.match(viewport?.getAttribute('content') ?? '', /\bwidth\s*=\s*device-width\b/);
  const root = one(doc, '#tidal-game', 'section');
  assert.ok(root.children.some(child => child instanceof Element && (child.getAttribute('class') ?? '').split(/\s+/).includes('tp-stage')));
  assert.equal(one(root, '#rules', 'aside').tagName, 'ASIDE');
  const css = read('css/tidal-passage.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /@media\b[^{]*\(\s*(?:max-width\s*:|width\s*<=)/i);
});

test('开始、合法及非法路线、暂停、继续和重开联动真实页面元素', async t => {
  const { ui, game } = await setup(t);
  const initial = game.getState();
  assert.equal(initial.status, 'ready');
  assert.equal(ui.start.disabled, false);
  assert.equal(ui.pause.disabled, true);
  assert.equal(ui.panel.hidden, true);
  assertRoutesDisabled(ui, true);
  assertHud(ui, { turn: 0, hull: 3, fuel: 8 }, '涨潮');
  ui.routes.north.click();
  assert.deepEqual(game.getState(), initial);

  ui.start.click();
  assert.equal(game.getState().status, 'playing');
  assert.equal(ui.start.disabled, true);
  assert.equal(ui.pause.disabled, false);
  assertRoutesDisabled(ui, false);
  assert.match(ui.status.textContent, /航行开始/);
  assert.match(ui.weather.textContent, /晴朗/);

  const beforeInvalid = progress(game.getState());
  assert.equal(game.chooseRoute('invalid-route'), false);
  assert.deepEqual(progress(game.getState()), beforeInvalid);
  assert.match(ui.message.textContent, /无法选择航线.*invalid-route/);

  ui.routes.channel.click();
  assertHud(ui, { turn: 1, hull: 3, fuel: 8 }, '高潮');
  assert.equal(game.getState().position, 2);
  assert.match(ui.message.textContent, /浅滩捷径/);
  assert.match(ui.weather.textContent, /^横风/);

  ui.pause.click();
  const paused = game.getState();
  assert.equal(paused.status, 'paused');
  assert.equal(ui.pause.textContent, '继续');
  assert.equal(ui.pause.getAttribute('aria-pressed'), 'true');
  assert.equal(ui.pause.disabled, false);
  assertRoutesDisabled(ui, true);
  ui.routes.north.click();
  assert.deepEqual(game.getState(), paused);
  assert.equal(game.chooseRoute('channel'), false);
  assert.deepEqual(progress(game.getState()), progress(paused));

  ui.pause.click();
  assert.equal(game.getState().status, 'playing');
  assert.equal(game.getState().turn, paused.turn);
  assert.equal(ui.pause.textContent, '暂停');
  assert.equal(ui.pause.getAttribute('aria-pressed'), 'false');
  assertRoutesDisabled(ui, false);
  ui.routes.north.click();
  assertHud(ui, { turn: 2, hull: 3, fuel: 7 }, '退潮');
  assert.match(ui.message.textContent, /主航道/);

  ui.restart.click();
  assert.deepEqual(game.getState(), initial);
  assertHud(ui, { turn: 0, hull: 3, fuel: 8 }, '涨潮');
  assert.equal(ui.start.disabled, false);
  assert.equal(ui.pause.disabled, true);
  assert.equal(ui.panel.hidden, true);
  assertRoutesDisabled(ui, true);
});

for (const { outcome, routes, title, message, position, hull, fuel, tide } of [
  { outcome: 'won', routes: ['channel', 'north', 'north', 'south'], title: '抵达灯塔港！', message: /抵达灯塔港/, position: 6, hull: 2, fuel: 4, tide: '涨潮' },
  { outcome: 'lost', routes: ['channel', 'channel', 'channel'], title: '航行结束', message: /船体失去浮力/, position: 5, hull: 0, fuel: 8, tide: '低潮' }
]) {
  test(`${title}：终局面板、输入保护和面板重开`, async t => {
    const { ui, game } = await setup(t);
    const initial = game.getState();
    ui.start.click();
    for (const route of routes) {
      assert.equal(ui.routes[route].disabled, false);
      ui.routes[route].click();
    }
    const final = game.getState();
    assert.equal(final.status, outcome);
    assert.equal(final.position, position);
    assertHud(ui, { turn: routes.length, hull, fuel }, tide);
    assert.equal(ui.panel.hidden, false);
    assert.equal(ui.panel.getAttribute('data-result'), outcome);
    assert.equal(ui.endTitle.textContent, title);
    assert.match(ui.message.textContent, message);
    assert.equal(ui.pause.disabled, true);
    assert.equal(ui.start.disabled, true);
    assertRoutesDisabled(ui, true);

    for (const button of [...Object.values(ui.routes), ui.start, ui.pause]) button.click();
    assert.deepEqual(game.getState(), final);
    assert.equal(game.start(), false);
    assert.equal(game.pause(), false);
    assert.equal(game.resume(), false);
    assert.equal(game.chooseRoute('open'), false);
    // 控制器可更新拒绝提示，但不能改变航程、资源、终局结果或面板标题。
    assert.deepEqual(progress(game.getState()), progress(final));
    assert.equal(ui.panel.hidden, false);
    assert.equal(ui.panel.getAttribute('data-result'), outcome);
    assert.equal(ui.endTitle.textContent, title);

    ui.endRestart.click();
    assert.deepEqual(game.getState(), initial);
    assert.equal(ui.panel.hidden, true);
    assert.equal(ui.panel.getAttribute('data-result'), null);
    assert.equal(ui.start.disabled, false);
    assert.equal(ui.pause.disabled, true);
    assertRoutesDisabled(ui, true);
  });
}
