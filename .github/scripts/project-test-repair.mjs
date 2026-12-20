import path from "node:path";
import { parse } from "./vendor/acorn-8.15.0.mjs";
import { isProjectPath } from "./project-policy.mjs";

export const testRepairPolicy = "仅修复本任务新建 Node.js 测试的装配错误：不存在的本地导入路径，或 match/matchAll/split 中正则字面量的重复反斜杠转义。" +
  "测试用例、断言及其预期值、数据、条件、控制流程和正则标志必须保持原样；不能改已有测试、跳过/删除用例、改配置、添加 mock 或吞掉异常。" +
  "优先使用精确 edits，仅替换对应导入字符串或正则字面量，其余字符（包括注释和空白）保持不变。";

export function isProjectTestFile(name) {
  return isProjectPath(name) && (name.split("/").some((part) => /^(?:tests?|__tests__)$/i.test(part)) ||
    /(?:^|\/)(?:test(?:[-_.]|$)|[^/]*\.(?:test|spec)\.)/i.test(name));
}

function rejected(reason) {
  return Object.assign(new Error("模型调用失败：新生成测试修复被拒绝（" + reason +
    "）。原测试用例和断言保持锁定，本次禁止发布。"), { modelFailureCode: "project_test_repair_rejected" });
}

const metadata = new Set(["start", "end", "loc", "range", "raw"]);
const ignored = (value, key) => typeof value.type === "string" && metadata.has(key);
function clean(value) {
  if (typeof value === "bigint") return { bigintValue: String(value) };
  if (Array.isArray(value)) return value.map(clean);
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const key of Object.keys(value).sort()) {
    if (ignored(value, key) || (value.regex && key === "value")) continue;
    result[key] = clean(value[key]);
  }
  return result;
}

function walk(node, visitor, parents = []) {
  if (!node || typeof node.type !== "string") return;
  if (parents.length > 200) throw rejected("测试结构过深，无法安全检查");
  visitor(node, parents);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child.type === "string") walk(child, visitor, [...parents, node]);
    }
  }
}

function parsed(name, source) {
  if (typeof source !== "string" || Buffer.byteLength(source) > 512 * 1024) throw rejected("测试源码大小无效");
  try { return parse(source, { ecmaVersion: 2025, sourceType: name.endsWith(".cjs") ? "script" : "module" }); }
  catch { throw rejected("测试无法进行完整语法树检查"); }
}

function requiredModule(node) {
  if (node.type === "ImportDeclaration") return node.source.value;
  return node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "require" &&
    node.arguments.length === 1 && node.arguments[0]?.type === "Literal" ? node.arguments[0].value : null;
}

function memberParts(node) {
  if (node?.type === "Identifier") return [node.name];
  if (node?.type === "MemberExpression" && !node.computed) return [...memberParts(node.object), node.property.name];
  return [];
}

function frameworkInfo(tree) {
  const assertNames = new Set(), testNames = new Set();
  const registrations = new Set(["test", "it", "describe", "suite"]);
  let hasTestModule = false, hasAssertModule = false, cases = 0, assertions = 0;
  walk(tree, (node, parents) => {
    const module = requiredModule(node);
    const isAssert = /^(?:node:)?assert(?:\/strict)?$/.test(module ?? "");
    const isTest = module === "node:test";
    if (!isAssert && !isTest) return;
    hasTestModule ||= isTest; hasAssertModule ||= isAssert;
    const binding = parents.at(-1)?.type === "VariableDeclarator" ? parents.at(-1).id : null;
    const names = node.type === "ImportDeclaration" ? node.specifiers.filter((s) => !isTest || s.type !== "ImportSpecifier" ||
      registrations.has(s.imported.name ?? s.imported.value)).map((s) => s.local.name)
      : binding?.type === "Identifier" ? [binding.name]
        : binding?.type === "ObjectPattern" ? binding.properties.filter((p) => p.type === "Property" &&
          p.value.type === "Identifier" && (!isTest || registrations.has(p.key.name ?? p.key.value))).map((p) => p.value.name) : [];
    for (const name of names) (isAssert ? assertNames : testNames).add(name);
  });
  walk(tree, (node) => {
    if (node.type !== "CallExpression") return;
    const parts = memberParts(node.callee);
    if (testNames.has(parts[0]) && (parts.length === 1 || parts.length === 2 && registrations.has(parts[1]))) cases++;
    if (assertNames.has(parts[0]) || parts.includes("assert")) assertions++;
  });
  return { assertNames, testNames, cases, assertions, hasTestModule,
    supported: hasTestModule && hasAssertModule && cases > 0 && assertions > 0 };
}

export function newTestBaseline(name, source) {
  if (!isProjectTestFile(name) || !/\.(?:js|mjs|cjs)$/.test(name)) return false;
  const tree = parsed(name, source), info = frameworkInfo(tree);
  if (!info.hasTestModule) return false;
  walk(tree, (node) => {
    if (node.type === "CallExpression" && memberParts(node.callee).some((part) => ["skip", "todo", "only"].includes(part))) {
      throw rejected("新生成测试包含 skip/todo/only");
    }
    if (node.type === "Property" && ["skip", "todo", "only"].includes(node.key.name ?? node.key.value) &&
        !(node.value.type === "Literal" && node.value.value === false)) throw rejected("新生成测试包含跳过或单独运行条件");
  });
  return info.supported;
}

function localPath(name, specifier) {
  if (typeof specifier !== "string" || !/^\.\.?\//.test(specifier) || /[\\?#\0]/.test(specifier)) return null;
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier));
  return isProjectPath(target) && !isProjectTestFile(target) ? target : null;
}

function importLiteral(node, parent) {
  return parent?.type === "ImportDeclaration" && parent.source === node ||
    parent?.type === "CallExpression" && parent.callee?.type === "Identifier" && parent.callee.name === "require" &&
      parent.arguments.length === 1 && parent.arguments[0] === node;
}

export function validateNewTestRepair({ name, before, after, existingPaths, businessPaths }) {
  if (!newTestBaseline(name, before)) throw rejected("仅支持有明确 Node.js 用例和断言的新测试");
  const original = parsed(name, before), replacement = parsed(name, after), info = frameworkInfo(original);
  const existing = new Set(existingPaths), business = new Set(businessPaths);
  const originalRanges = [], replacementRanges = [];
  let changes = 0;
  const allowLiteral = (left, right) => {
    originalRanges.push([left.start, left.end]); replacementRanges.push([right.start, right.end]); changes++;
  };
  const compare = (left, right, parents = []) => {
    if (JSON.stringify(clean(left)) === JSON.stringify(clean(right))) return;
    if (left?.type === "Literal" && right?.type === "Literal") {
      const parent = parents.at(-1);
      if (typeof left.value === "string" && typeof right.value === "string" && importLiteral(left, parent)) {
        const oldPath = localPath(name, left.value), newPath = localPath(name, right.value);
        const stem = (file) => path.posix.basename(file, path.posix.extname(file));
        if (oldPath && newPath && !existing.has(oldPath) && business.has(newPath) && stem(oldPath) === stem(newPath) &&
            [...business].filter((file) => stem(file) === stem(newPath)).length === 1) {
          allowLiteral(left, right); return;
        }
        throw rejected("导入修复只能指向同名且唯一的实际业务模块，不能替换已有模块或断言库");
      }
      const directScanner = parent?.type === "CallExpression" && parent.arguments[0] === left &&
        parent.callee?.type === "MemberExpression" && !parent.callee.computed &&
        ["match", "matchAll", "split"].includes(parent.callee.property.name);
      const inAssertion = parents.some((node) => node.type === "CallExpression" &&
        (info.assertNames.has(memberParts(node.callee)[0]) || memberParts(node.callee).includes("assert")));
      const inOtherCall = parents.some((node) => {
        if (node.type !== "CallExpression" || node === parent) return false;
        const parts = memberParts(node.callee);
        return !info.testNames.has(parts[0]) ||
          (parts.length > 1 && !["test", "it", "describe", "suite"].includes(parts.at(-1)));
      });
      if (left.regex && right.regex && directScanner && !inAssertion && !inOtherCall &&
          left.regex.flags === right.regex.flags && left.regex.pattern.includes("\\\\") &&
          left.regex.pattern.replaceAll("\\\\", "\\") === right.regex.pattern) {
        allowLiteral(left, right); return;
      }
      throw rejected("不能修改断言、预期值、数据或任意正则表达式");
    }
    if (parents.length > 200 || typeof left !== typeof right || !left || !right || typeof left !== "object" ||
        Array.isArray(left) !== Array.isArray(right)) throw rejected("测试逻辑、用例或控制流程发生变化");
    const keys = (value) => Object.keys(value).filter((key) => !ignored(value, key)).sort();
    if (JSON.stringify(keys(left)) !== JSON.stringify(keys(right))) throw rejected("测试结构或节点数量发生变化");
    for (const key of keys(left)) compare(left[key], right[key], left.type ? [...parents, left] : parents);
  };
  compare(original, replacement);
  const masked = (source, ranges) => {
    let value = "", end = 0;
    for (const [index, [start, stop]] of ranges.sort((a, b) => a[0] - b[0]).entries()) {
      value += source.slice(end, start) + "\0literal-" + index + "\0";
      end = stop;
    }
    return value + source.slice(end);
  };
  if (masked(before, originalRanges) !== masked(after, replacementRanges)) {
    throw rejected("允许修复片段以外的源码、注释或格式发生变化");
  }
  return { changes, cases: info.cases, assertions: info.assertions };
}
