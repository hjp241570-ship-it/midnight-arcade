// Shared lightweight DOM fixture for Node integration tests. Zero external dependencies;
// reuses the bubbling event and write-order primitives from ./dom-events.mjs.
import { dispatchBubblingEvent, shareWriteLog } from "./dom-events.mjs";

export { dispatchBubblingEvent, shareWriteLog };

const voidTags = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, "\u00a0")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function toCamelDataKey(attrName) {
  return attrName.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function toDashDataAttr(propName) {
  return "data-" + String(propName).replace(/[A-Z]/g, (ch) => "-" + ch.toLowerCase());
}

class FixtureClassList {
  constructor(element) {
    this.element = element;
  }
  _tokens() {
    const raw = this.element.getAttribute("class") ?? "";
    return raw.trim() ? raw.trim().split(/\s+/) : [];
  }
  _commit(tokens) {
    this.element.setAttribute("class", tokens.join(" "));
  }
  contains(token) {
    return this._tokens().includes(String(token));
  }
  add(...tokens) {
    const set = new Set(this._tokens());
    for (const token of tokens) if (token) set.add(String(token));
    this._commit([...set]);
  }
  remove(...tokens) {
    const drop = new Set(tokens.map(String));
    this._commit(this._tokens().filter((item) => !drop.has(item)));
  }
  toggle(token, force) {
    const key = String(token);
    const present = this.contains(key);
    const shouldAdd = force === undefined ? !present : Boolean(force);
    if (shouldAdd) this.add(key);
    else this.remove(key);
    return shouldAdd;
  }
  [Symbol.iterator]() {
    return this._tokens()[Symbol.iterator]();
  }
}

function parseCompoundSelector(compound) {
  const trimmed = compound.trim();
  if (!trimmed) return null;
  let rest = trimmed;
  let tag = null;
  const tagMatch = /^([a-zA-Z][\w-]*|\*)/.exec(rest);
  if (tagMatch) {
    tag = tagMatch[1] === "*" ? "*" : tagMatch[1].toUpperCase();
    rest = rest.slice(tagMatch[0].length);
  }
  const ids = [];
  const classes = [];
  const attrs = [];
  const tokenPattern = /#([\w-]+)|\.([\w-]+)|\[\s*([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\s*\]/y;
  let cursor = 0;
  while (cursor < rest.length) {
    tokenPattern.lastIndex = cursor;
    const match = tokenPattern.exec(rest);
    if (!match) return null;
    cursor = tokenPattern.lastIndex;
    if (match[1]) ids.push(match[1]);
    else if (match[2]) classes.push(match[2]);
    else if (match[3]) {
      const hasValue = match[4] !== undefined || match[5] !== undefined || match[6] !== undefined;
      attrs.push({ name: match[3].toLowerCase(), value: hasValue ? (match[4] ?? match[5] ?? match[6] ?? "") : null });
    }
  }
  return { tag, ids, classes, attrs };
}

function matchesCompound(element, spec) {
  if (!spec || !(element instanceof FixtureElement) || element.tagName.startsWith("#")) return false;
  if (spec.tag && spec.tag !== "*" && element.tagName !== spec.tag) return false;
  for (const id of spec.ids) if (element.id !== id) return false;
  for (const cls of spec.classes) if (!element.classList.contains(cls)) return false;
  for (const attr of spec.attrs) {
    if (!element.hasAttribute(attr.name)) return false;
    if (attr.value !== null && element.getAttribute(attr.name) !== attr.value) return false;
  }
  return true;
}

function matchesChain(element, parts, index = parts.length - 1) {
  if (!matchesCompound(element, parts[index])) return false;
  if (index === 0) return true;
  for (let ancestor = element.parentNode; ancestor; ancestor = ancestor.parentNode) {
    if (matchesChain(ancestor, parts, index - 1)) return true;
  }
  return false;
}

function compileSelectorList(selectorText) {
  if (typeof selectorText !== "string" || !selectorText.trim()) {
    throw new SyntaxError("Invalid empty CSS selector");
  }
  const branches = [];
  let current = "";
  let inBrackets = false;
  let quote = "";
  for (const ch of selectorText) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "[") {
      inBrackets = true;
      current += ch;
    } else if (ch === "]") {
      inBrackets = false;
      current += ch;
    } else if (ch === "," && !inBrackets) {
      branches.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) branches.push(current.trim());
  return branches.map((branch) => {
    const tokens = [];
    let part = "";
    let bracket = false;
    let q = "";
    for (const ch of branch) {
      if (q) {
        part += ch;
        if (ch === q) q = "";
      } else if (ch === '"' || ch === "'") {
        q = ch;
        part += ch;
      } else if (ch === "[") {
        bracket = true;
        part += ch;
      } else if (ch === "]") {
        bracket = false;
        part += ch;
      } else if ((/\s/.test(ch) || ch === ">") && !bracket) {
        if (part) { tokens.push(part); part = ""; }
      } else {
        part += ch;
      }
    }
    if (part) tokens.push(part);
    const compiled = tokens.map(parseCompoundSelector);
    if (!compiled.length || compiled.some((item) => item === null)) {
      throw new SyntaxError("Unsupported selector in DOM fixture: " + selectorText);
    }
    return compiled;
  });
}

function createCanvas2dContextStub(canvas) {
  const calls = [];
  const noop = (name) => (...args) => { calls.push({ name, args }); };
  const gradient = { addColorStop: noop("addColorStop") };
  return {
    canvas,
    calls,
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    font: "12px sans-serif",
    textAlign: "start",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    shadowBlur: 0,
    shadowColor: "transparent",
    clearRect: noop("clearRect"),
    fillRect: noop("fillRect"),
    strokeRect: noop("strokeRect"),
    beginPath: noop("beginPath"),
    closePath: noop("closePath"),
    moveTo: noop("moveTo"),
    lineTo: noop("lineTo"),
    arc: noop("arc"),
    arcTo: noop("arcTo"),
    quadraticCurveTo: noop("quadraticCurveTo"),
    bezierCurveTo: noop("bezierCurveTo"),
    rect: noop("rect"),
    roundRect: noop("roundRect"),
    fill: noop("fill"),
    stroke: noop("stroke"),
    clip: noop("clip"),
    save: noop("save"),
    restore: noop("restore"),
    scale: noop("scale"),
    rotate: noop("rotate"),
    translate: noop("translate"),
    setTransform: noop("setTransform"),
    resetTransform: noop("resetTransform"),
    fillText: noop("fillText"),
    strokeText: noop("strokeText"),
    drawImage: noop("drawImage"),
    setLineDash: noop("setLineDash"),
    measureText: (text) => ({ width: String(text ?? "").length * 8 }),
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
  };
}

export class FixtureElement {
  constructor(tagName, attributes = new Map(), ownerDocument = null) {
    this.tagName = String(tagName).toUpperCase();
    this.nodeName = this.tagName;
    this.attributes = new Map(attributes);
    this.children = [];
    this.parentNode = null;
    this.ownerDocument = ownerDocument;
    this.listeners = new Map();
    this.style = {};
    this.classList = new FixtureClassList(this);
    this._value = this.attributes.get("value") ?? null;
    this._checked = this.attributes.has("checked");
    this._canvasContext = null;
    this.dataset = new Proxy({}, {
      get: (_target, prop) => typeof prop === "string" ? (this.attributes.get(toDashDataAttr(prop)) ?? undefined) : undefined,
      set: (_target, prop, val) => {
        if (typeof prop === "string") this.setAttribute(toDashDataAttr(prop), String(val));
        return true;
      },
      deleteProperty: (_target, prop) => {
        if (typeof prop === "string") this.removeAttribute(toDashDataAttr(prop));
        return true;
      },
      ownKeys: () => [...this.attributes.keys()].filter((k) => k.startsWith("data-")).map(toCamelDataKey),
      getOwnPropertyDescriptor: (_target, prop) => typeof prop === "string" && this.attributes.has(toDashDataAttr(prop))
        ? { enumerable: true, configurable: true, value: this.attributes.get(toDashDataAttr(prop)) } : undefined,
    });
  }

  get id() { return this.attributes.get("id") ?? ""; }
  set id(val) { this.setAttribute("id", String(val)); }

  get className() { return this.attributes.get("class") ?? ""; }
  set className(val) { this.setAttribute("class", String(val)); }

  get disabled() { return this.attributes.has("disabled"); }
  set disabled(val) {
    if (val) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }

  get hidden() { return this.attributes.has("hidden"); }
  set hidden(val) {
    if (val) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }

  get checked() { return this._checked; }
  set checked(val) { this._checked = Boolean(val); }

  get width() { return Number(this.attributes.get("width") ?? 300) || 300; }
  set width(val) { this.setAttribute("width", String(val)); }

  get height() { return Number(this.attributes.get("height") ?? 150) || 150; }
  set height(val) { this.setAttribute("height", String(val)); }

  get isContentEditable() {
    const attr = this.attributes.get("contenteditable");
    return attr === "" || attr === "true";
  }

  getAttribute(name) { return this.attributes.get(String(name).toLowerCase()) ?? null; }
  hasAttribute(name) { return this.attributes.has(String(name).toLowerCase()); }
  setAttribute(name, value) { this.attributes.set(String(name).toLowerCase(), String(value)); }
  removeAttribute(name) { this.attributes.delete(String(name).toLowerCase()); }

  get textContent() {
    return this.children.map((child) => typeof child === "string" ? child : child.textContent).join("");
  }
  set textContent(value) {
    for (const child of this.children) if (child instanceof FixtureElement) child.parentNode = null;
    const str = String(value ?? "");
    this.children = str ? [str] : [];
    if (Array.isArray(this.writeLog)) {
      this.writeLog.push({ id: this.id, tagName: this.tagName, property: "textContent", value: str });
    }
  }

  get innerText() { return this.textContent; }
  set innerText(value) { this.textContent = value; }

  get value() {
    if (this.tagName === "INPUT" || this.tagName === "SELECT" || this.tagName === "TEXTAREA") {
      return this._value ?? "";
    }
    return this._value ?? this.textContent;
  }
  set value(val) {
    const str = String(val ?? "");
    this._value = str;
    if (this.tagName === "OUTPUT") {
      for (const child of this.children) if (child instanceof FixtureElement) child.parentNode = null;
      this.children = str ? [str] : [];
    }
    if (Array.isArray(this.writeLog)) {
      this.writeLog.push({ id: this.id, tagName: this.tagName, property: "value", value: str });
    }
  }

  get innerHTML() {
    return this.children.map((child) => typeof child === "string" ? child : child.outerHTML).join("");
  }
  set innerHTML(markup) {
    for (const child of this.children) if (child instanceof FixtureElement) child.parentNode = null;
    this.children = [];
    if (!markup) return;
    const fragment = parseHtmlFragment(String(markup), this.ownerDocument);
    for (const node of fragment) this.appendChild(node);
  }

  get outerHTML() {
    const tag = this.tagName.toLowerCase();
    const attrs = [...this.attributes.entries()].map(([k, v]) => v === "" ? k : `${k}="${v}"`).join(" ");
    const open = attrs ? `<${tag} ${attrs}>` : `<${tag}>`;
    if (voidTags.has(tag)) return open;
    return `${open}${this.innerHTML}</${tag}>`;
  }

  get firstElementChild() {
    return this.children.find((child) => child instanceof FixtureElement) ?? null;
  }
  get childElementCount() {
    return this.children.filter((child) => child instanceof FixtureElement).length;
  }

  appendChild(node) {
    if (typeof node === "string") {
      this.children.push(node);
      return node;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    if (this.ownerDocument) assignOwnerDocument(node, this.ownerDocument);
    this.children.push(node);
    return node;
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(typeof node === "string" ? node : node);
  }

  prepend(...nodes) {
    const prepared = [];
    for (const node of nodes) {
      if (typeof node === "string") {
        prepared.push(node);
      } else {
        if (node.parentNode) node.parentNode.removeChild(node);
        node.parentNode = this;
        if (this.ownerDocument) assignOwnerDocument(node, this.ownerDocument);
        prepared.push(node);
      }
    }
    this.children.unshift(...prepared);
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      if (child instanceof FixtureElement) child.parentNode = null;
    }
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  replaceChildren(...nodes) {
    for (const child of this.children) if (child instanceof FixtureElement) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }

  focus() {
    if (!this.disabled && this.ownerDocument) this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }

  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, width: this.width, height: this.height, right: this.width, bottom: this.height };
  }

  getContext(kind) {
    if (this.tagName === "CANVAS" && kind === "2d") {
      this._canvasContext ??= createCanvas2dContextStub(this);
      return this._canvasContext;
    }
    return null;
  }

  addEventListener(type, listener, options) {
    if (typeof listener !== "function") return;
    const key = String(type);
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    const list = this.listeners.get(key);
    const wrapped = options?.once
      ? function onceWrapper(event) {
        const idx = list.indexOf(onceWrapper);
        if (idx >= 0) list.splice(idx, 1);
        return listener.call(this, event);
      }
      : listener;
    wrapped._original = listener;
    list.push(wrapped);
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(String(type));
    if (!list) return;
    const idx = list.findIndex((fn) => fn === listener || fn._original === listener);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(eventOrType, extra = {}) {
    if (typeof eventOrType === "string") return dispatchBubblingEvent(this, eventOrType, extra);
    const type = eventOrType?.type;
    if (!type) throw new TypeError("Event type is required");
    return dispatchBubblingEvent(this, type, eventOrType);
  }

  click() {
    if (this.disabled) return null;
    return dispatchBubblingEvent(this, "click");
  }

  keydown(key, extra = {}) {
    if (this.disabled) return null;
    return dispatchBubblingEvent(this, "keydown", { key, code: extra.code ?? key, ...extra });
  }

  matches(selector) {
    const branches = compileSelectorList(selector);
    return branches.some((chain) => matchesChain(this, chain));
  }

  closest(selector) {
    const branches = compileSelectorList(selector);
    for (let node = this; node instanceof FixtureElement; node = node.parentNode) {
      if (branches.some((chain) => matchesChain(node, chain))) return node;
    }
    return null;
  }

  querySelectorAll(selector) {
    const branches = compileSelectorList(selector);
    const results = [];
    function walk(parent) {
      for (const child of parent.children) {
        if (!(child instanceof FixtureElement)) continue;
        if (branches.some((chain) => matchesChain(child, chain))) results.push(child);
        walk(child);
      }
    }
    walk(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getElementById(id) {
    const target = String(id);
    return this.querySelectorAll("[id]").find((el) => el.id === target) ?? null;
  }
}

function assignOwnerDocument(node, doc) {
  if (!(node instanceof FixtureElement)) return;
  node.ownerDocument = doc;
  for (const child of node.children) assignOwnerDocument(child, doc);
}

function parseHtmlFragment(source, ownerDocument = null) {
  const root = new FixtureElement("#fragment", new Map(), ownerDocument);
  const stack = [root];
  const cleaned = String(source).replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, (block) => {
    const openEnd = block.indexOf(">");
    const closeStart = block.lastIndexOf("</");
    return block.slice(0, openEnd + 1) + block.slice(closeStart);
  });
  const tokens = /<!--[\s\S]*?-->|<![^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>|([^<]+)|</g;
  for (const match of cleaned.matchAll(tokens)) {
    const [token, closing, rawName, rawAttrs, textNode] = match;
    const parent = stack.at(-1);
    if (!rawName) {
      if (textNode !== undefined) parent.children.push(decodeEntities(textNode));
      else if (token === "<") parent.children.push("<");
      continue;
    }
    const tag = rawName.toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const attrs = new Map();
    for (const [, key, dq, sq, uq] of rawAttrs.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      attrs.set(key.toLowerCase(), decodeEntities(dq ?? sq ?? uq ?? ""));
    }
    const selfClosing = /\/\s*$/.test(rawAttrs) || voidTags.has(tag);
    const el = new FixtureElement(tag, attrs, ownerDocument);
    el.parentNode = parent;
    parent.children.push(el);
    if (!selfClosing) stack.push(el);
  }
  for (const child of root.children) if (child instanceof FixtureElement) child.parentNode = null;
  return root.children;
}

export function parseHtmlDocument(htmlSource) {
  const doc = new FixtureElement("#document");
  doc.ownerDocument = doc;
  doc.visibilityState = "visible";
  doc.hidden = false;
  doc.createElement = (tag) => new FixtureElement(tag, new Map(), doc);
  doc.createTextNode = (text) => String(text ?? "");
  for (const node of parseHtmlFragment(htmlSource, doc)) doc.appendChild(node);
  doc.documentElement = doc.querySelector("html") ?? doc;
  doc.head = doc.querySelector("head") ?? null;
  doc.body = doc.querySelector("body") ?? doc.documentElement;
  doc.activeElement = doc.body;
  return doc;
}

export function createDomEnvironment(htmlSource = "<!doctype html><html><body></body></html>") {
  const document = parseHtmlDocument(htmlSource);
  const store = new Map();
  const localStorage = {
    getItem: (key) => store.has(String(key)) ? store.get(String(key)) : null,
    setItem: (key, val) => { store.set(String(key), String(val)); },
    removeItem: (key) => { store.delete(String(key)); },
    clear: () => { store.clear(); },
  };
  let rafId = 0;
  const frames = new Map();
  const window = new FixtureElement("#window", new Map(), document);
  window.parentNode = null;
  document.parentNode = window;
  Object.assign(window, {
    document,
    localStorage,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame(callback) {
      const id = ++rafId;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
  });
  return {
    window,
    document,
    localStorage,
    stepAnimationFrame(timestamp = 16) {
      const batch = [...frames.entries()];
      frames.clear();
      for (const [, cb] of batch) cb(timestamp);
      return batch.length;
    },
    setVisibility(visible) {
      document.visibilityState = visible ? "visible" : "hidden";
      document.hidden = !visible;
      return dispatchBubblingEvent(document, "visibilitychange");
    },
  };
}
