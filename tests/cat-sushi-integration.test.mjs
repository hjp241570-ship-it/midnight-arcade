// 运行：node --test tests/cat-sushi-integration.test.mjs
// 不启动服务或访问外部服务。轻量 DOM 用于控制器集成，不代替真机布局测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script, createContext } from 'node:vm';
import * as core from '../js/cat-sushi-core.mjs';

const page = readFileSync(new URL('../games/cat-sushi.html', import.meta.url), 'utf8');
const controller = readFileSync(new URL('../js/cat-sushi.js', import.meta.url), 'utf8');
const hooks = [
  'canvas', 'time', 'income', 'satisfaction', 'orders', 'status', 'customer',
  'order-name', 'order-recipe', 'making', 'deliver', 'start', 'pause',
  'restart', 'best', 'result', 'final-income', 'final-orders', 'rating', 'play-again'
];

function openingTags(source, name = '[a-z][a-z0-9-]*') {
  return [...source.matchAll(new RegExp('<(' + name + ')\\b[^>]*>', 'gi'))].map(match => match[0]);
}

function attribute(tag, name) {
  const match = tag.match(new RegExp('(?:\\s)' + name + '(?:\\s*=\\s*(?:"([^"]*)"|\x27([^\x27]*)\x27))?(?=\\s|/?>)', 'i'));
  return match ? (match[1] ?? match[2] ?? '') : null;
}

function tagFor(hook) {
  return openingTags(page).filter(tag => attribute(tag, `data-cat-sushi-${hook}`) !== null);
}

class Element {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.hidden = false;
    this.dataset = {};
    this.style = {};
    this.children = [];
    this.listeners = new Map();
    this.attributes = new Map();
  }
  setAttribute(name, value) { this.attributes.set(name, value); }
  addEventListener(type, handler) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(handler);
    this.listeners.set(type, listeners);
  }
  click() {
    if (!this.disabled) {
      for (const handler of this.listeners.get('click') || []) handler({ type: 'click', target: this });
    }
  }
  append(child) { this.children.push(child); }
  prepend(child) { this.children.unshift(child); }
  getBoundingClientRect() { return { width: 360, height: 240 }; }
  getContext() { return null; }
}

function fromTag(tag) {
  const element = new Element(tag.match(/^<([\w-]+)/)[1]);
  element.disabled = /\sdisabled(?:\s|>)/.test(tag);
  element.hidden = /\shidden(?:\s|>)/.test(tag);
  const ingredient = attribute(tag, 'data-cat-sushi-ingredient');
  if (ingredient !== null) element.dataset.catSushiIngredient = ingredient;
  return element;
}

function mount({ storage = new Map(), unavailableStorage = false, loading = false } = {}) {
  const elements = Object.fromEntries(hooks.map(hook => {
    const tags = tagFor(hook);
    assert.equal(tags.length, 1, `页面必须唯一提供 ${hook}`);
    return [hook, fromTag(tags[0])];
  }));
  const ingredients = openingTags(page, 'button')
    .filter(tag => attribute(tag, 'data-cat-sushi-ingredient') !== null)
    .map(fromTag);
  const ingredientGroup = new Element();
  ingredientGroup.append = button => { ingredients.push(button); };
  const documentEvents = new Map();
  const document = {
    readyState: loading ? 'loading' : 'complete',
    querySelector(selector) {
      if (selector === '.cs-ingredients') return ingredientGroup;
      const hook = selector.match(/^\[data-cat-sushi-([\w-]+)\]$/)?.[1];
      return elements[hook] || null;
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-cat-sushi-ingredient]');
      return ingredients;
    },
    createElement: name => new Element(name),
    addEventListener: (type, handler) => documentEvents.set(type, handler)
  };
  let nextFrame = 0;
  let timestamp = 1000;
  const frames = new Map();
  const writes = [];
  const windowEvents = new Map();
  const window = {
    devicePixelRatio: 1,
    localStorage: {
      getItem(key) {
        if (unavailableStorage) throw new Error('Storage blocked');
        return storage.get(key) ?? null;
      },
      setItem(key, value) {
        if (unavailableStorage) throw new Error('Storage blocked');
        writes.push([key, value]);
        storage.set(key, value);
      }
    },
    requestAnimationFrame(handler) {
      frames.set(++nextFrame, handler);
      return nextFrame;
    },
    cancelAnimationFrame: id => frames.delete(id),
    addEventListener: (type, handler) => windowEvents.set(type, handler)
  };
  // 只将真实控制器的规则导入替换为已导入的命名空间，不复制任何游戏逻辑。
  const importPattern = /^import\s*\{([\s\S]*?)\}\s*from\s*'\.\/cat-sushi-core\.mjs';/;
  assert.match(controller, importPattern);
  const executable = controller.replace(importPattern, 'const {$1} = __core;');
  const deterministicMath = Object.create(Math);
  deterministicMath.random = () => 0;
  new Script(executable, { filename: 'cat-sushi.js' }).runInContext(createContext({
    document, window, __core: core, Math: deterministicMath
  }), { timeout: 1000 });
  if (loading) {
    assert.equal(frames.size, 0, 'DOM 就绪前不应启动控制器');
    assert.ok(documentEvents.has('DOMContentLoaded'));
    documentEvents.get('DOMContentLoaded')();
  }
  function frame(milliseconds = 1000) {
    timestamp += milliseconds;
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(timestamp);
  }
  frame(0);
  return {
    elements, ingredients, storage, writes, frames, windowEvents,
    click: hook => elements[hook].click(),
    seconds(count) { for (let index = 0; index < count; index++) frame(); },
    makeSalmon() {
      for (const ingredient of core.RECIPES.salmonNigiri.ingredients) {
        const button = ingredients.find(item => item.dataset.catSushiIngredient === ingredient);
        assert.ok(button, `制作台缺少 ${ingredient}`);
        button.click();
      }
      assert.equal(elements.deliver.disabled, false);
      elements.deliver.click();
    }
  };
}

test('页面唯一提供控制器挂载元素、模块脚本与样式入口', () => {
  for (const hook of hooks) assert.equal(tagFor(hook).length, 1, hook);
  const scripts = openingTags(page, 'script');
  assert.ok(scripts.some(tag => attribute(tag, 'type') === 'module' &&
    attribute(tag, 'src') === '../js/cat-sushi.js'));
  const links = openingTags(page, 'link');
  for (const href of ['../css/style.css', '../css/cat-sushi.css']) {
    assert.ok(links.some(tag => attribute(tag, 'rel') === 'stylesheet' && attribute(tag, 'href') === href));
  }
  assert.match(controller, /document\.createElement\('canvas'\)/);
  assert.match(controller, /getContext\?\.\('2d'\)/);
  assert.match(page, /新手开店指南/);
  assert.match(page, /90 秒/);
});

test('DOM 就绪后初始化，开始按钮驱动倒计时与订单显示', () => {
  const app = mount({ loading: true });
  const e = app.elements;
  assert.equal(e.time.textContent, '90');
  assert.equal(e.income.textContent, '0');
  assert.equal(e.result.hidden, true);
  assert.equal(e.pause.disabled, true);
  assert.equal(e.canvas.children[0].tagName, 'CANVAS');
  app.seconds(3);
  assert.equal(e.time.textContent, '90');
  app.click('start');
  assert.equal(e.start.disabled, true);
  assert.equal(e.pause.disabled, false);
  assert.equal(e['order-name'].textContent, core.RECIPES.salmonNigiri.name);
  app.seconds(2);
  assert.equal(e.time.textContent, '88');
});

test('暂停冻结营业、顾客等待和输入，继续后恢复；重新开始清空本局', () => {
  const app = mount();
  const e = app.elements;
  app.click('start');
  app.seconds(2);
  app.click('pause');
  assert.equal(e.pause.textContent, '继续营业');
  app.ingredients.find(button => button.dataset.catSushiIngredient === 'rice').click();
  app.seconds(25);
  assert.equal(e.time.textContent, '88');
  assert.equal(e.satisfaction.textContent, '100');
  assert.equal(e.making.textContent, '待制作');
  app.click('pause');
  assert.equal(e.pause.textContent, '暂停');
  app.seconds(2);
  assert.equal(e.time.textContent, '87');
  app.makeSalmon();
  assert.equal(e.income.textContent, String(core.RECIPES.salmonNigiri.income));
  assert.equal(e.orders.textContent, '1');
  app.click('restart');
  assert.equal(e.time.textContent, '90');
  assert.equal(e.income.textContent, '0');
  assert.equal(e.orders.textContent, '0');
  assert.equal(e.satisfaction.textContent, '100');
  assert.equal(e.start.disabled, false);
  assert.equal(e.pause.disabled, true);
  assert.equal(e.result.hidden, true);
});

test('90 秒营业结束显示真实结算，禁止继续计分，再开一局恢复准备状态', () => {
  const app = mount();
  const e = app.elements;
  app.click('start');
  app.makeSalmon();
  app.seconds(90);
  assert.equal(e.time.textContent, '0');
  assert.equal(e.result.hidden, false);
  assert.equal(e['final-income'].textContent, String(core.RECIPES.salmonNigiri.income));
  assert.equal(e['final-orders'].textContent, '1');
  const expected = core.calculateEvaluation({
    income: Number(e.income.textContent), ordersCompleted: 1,
    satisfaction: Number(e.satisfaction.textContent)
  });
  assert.equal(e.rating.textContent, expected.rating);
  assert.match(e.status.textContent, /营业结束/);
  assert.equal(e.start.disabled, true);
  assert.equal(e.pause.disabled, true);
  const income = e.income.textContent;
  app.click('deliver');
  app.seconds(5);
  assert.equal(e.income.textContent, income);
  app.click('play-again');
  assert.equal(e.result.hidden, true);
  assert.equal(e.time.textContent, '90');
  assert.equal(e.income.textContent, '0');
  assert.equal(e.start.disabled, false);
});

test('最高收入写入浏览器本地存储，重新挂载可读取且低收入不覆盖纪录', () => {
  const first = mount();
  first.click('start');
  first.makeSalmon();
  first.seconds(90);
  assert.equal(first.writes.length, 1);
  const [key, value] = first.writes[0];
  assert.match(key, /cat-sushi/);
  assert.equal(value, String(core.RECIPES.salmonNigiri.income));
  assert.equal(first.elements.best.textContent, value);
  const second = mount({ storage: first.storage });
  assert.equal(second.elements.best.textContent, value);
  second.click('start');
  second.seconds(90);
  assert.equal(second.writes.length, 0);
  second.click('restart');
  assert.equal(second.elements.best.textContent, value);
});

test('存储被禁用时仍能开始、计分并完成结算', () => {
  const app = mount({ unavailableStorage: true });
  assert.equal(app.elements.best.textContent, '0');
  app.click('start');
  app.makeSalmon();
  app.seconds(90);
  assert.equal(app.elements.result.hidden, false);
  assert.equal(app.elements.best.textContent, String(core.RECIPES.salmonNigiri.income));
});

test('手机使用原生按钮 click 输入，无需鼠标移动或键盘即可制作交付', () => {
  assert.ok(openingTags(page, 'meta').some(tag => attribute(tag, 'name') === 'viewport' &&
    /width=device-width/.test(attribute(tag, 'content') || '')));
  for (const hook of ['start', 'pause', 'restart', 'deliver', 'play-again']) {
    const tag = tagFor(hook)[0];
    assert.match(tag, /^<button\b/i);
    assert.equal(attribute(tag, 'type'), 'button');
  }
  const app = mount();
  for (const button of app.ingredients) {
    assert.equal(button.tagName, 'BUTTON');
    assert.ok(button.listeners.has('click'), '每个食材必须可点击');
  }
  app.click('start');
  app.makeSalmon();
  assert.equal(app.elements.orders.textContent, '1');
  assert.match(page, /触屏/);
  assert.match(page, /Tab/);
});

test('页面卸载取消动画循环', () => {
  const app = mount();
  assert.equal(app.frames.size, 1);
  app.windowEvents.get('pagehide')();
  assert.equal(app.frames.size, 0);
});
