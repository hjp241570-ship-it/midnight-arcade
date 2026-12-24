import { createHash } from "node:crypto";
import { PlanFormatError } from "./project-plan.mjs";
import { isProjectPath } from "./project-policy.mjs";

const text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const digest = (value) => createHash("sha256").update(value).digest("hex");

export function extractExplicitRequestPaths(request) {
  if (typeof request !== "string" || !request.trim()) return [];
  const required = new Set();
  const negation = /(?:不要|不得|禁止|无需|不必|不改|别改|只读|保留既有|保留现有)/u;
  const action = /(?:新增|新建|创建|生成|制作|开发|修改|更新|写入|输出|规范页面|规范测试|路径|样式|核心|控制器|测试)/u;
  const pathPattern = /(?:^|[\s`"'：:(（])((?:index\.html|README\.md|package\.json|[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:html|css|js|mjs|cjs|md|json|jsonc|py|sql|svg|txt|csv)))(?=$|[\s`"'，,。；;：:)）])/gu;
  for (const clause of request.split(/[。！？；，,\n]+/u)) {
    if (!action.test(clause) || (negation.test(clause) && !/(?:规范页面为|规范测试为)/.test(clause))) continue;
    for (const match of clause.matchAll(pathPattern)) {
      const candidate = match[1];
      if (isProjectPath(candidate)) required.add(candidate);
    }
  }
  return [...required];
}

export function validateBindings(bindings) {
  if (!Array.isArray(bindings) || bindings.length > 32) throw new PlanFormatError("bindings must be an array of at most 32 DOM value contracts.");
  for (const b of bindings) {
    if (!b || !isProjectPath(b.page) || !b.page.endsWith(".html") || !text(b.selector, 300) ||
        !/^(?:data-[a-z0-9-]+|id|name|value)$/.test(b.attribute ?? "") ||
        !Array.isArray(b.values) || !b.values.length || b.values.length > 32 ||
        b.values.some((v) => !text(v, 128)) || new Set(b.values).size !== b.values.length ||
        ![undefined, "loaded", "started"].includes(b.when)) {
      throw new PlanFormatError("Each binding requires page, selector, attribute, unique string values and loaded/started timing.");
    }
  }
  return bindings;
}
export function validateRequirementPlan(plan, request) {
  if (!text(plan.contract, 8000) || !Array.isArray(plan.requirements) || !plan.requirements.length || plan.requirements.length > 40) {
    throw new PlanFormatError('Audited plans require contract and requirements:[{id,quote,semantics,traces}] (1-40 items).');
  }
  const ids = new Set();
  let hasUserQuote = false;
  for (const r of plan.requirements) {
    const isRubric = r?.origin === "rubric";
    const validOrigin = r?.origin === undefined || r?.origin === "user" || isRubric;
    if (!r || !validOrigin || !text(r.id, 40) || ids.has(r.id) || !text(r.quote, 1200) ||
        (!isRubric && !request.includes(r.quote)) ||
        !text(r.semantics, 1200) || !Array.isArray(r.traces) || !r.traces.length || r.traces.length > 6 || r.traces.some((v) => !text(v, 1200))) {
      throw new PlanFormatError("Each requirement must cite an exact original request quote (or origin:'rubric' for quality baseline items), unique id, semantics and 1-6 boundary/state traces.");
    }
    if (!isRubric) hasUserQuote = true;
    ids.add(r.id);
  }
  if (!hasUserQuote) {
    throw new PlanFormatError("Audited plans must cite at least one exact original request quote.");
  }
  validateBindings(plan.bindings ?? []);
  if (plan.noop === true) {
    if (!text(plan.noop_reason, 1200) || !Array.isArray(plan.steps) || plan.steps.length !== 0) {
      throw new PlanFormatError("A conditional no-op plan requires noop_reason and an empty steps array.");
    }
    return plan;
  }
  const targets = new Set(plan.steps.flatMap((s) => s.files));
  const referenced = new Set(plan.steps.flatMap((s) => [...s.files, ...(s.read_files ?? [])]));
  const missingExplicit = extractExplicitRequestPaths(request).filter((p) => !referenced.has(p));
  if (missingExplicit.length) {
    throw new PlanFormatError("Plan omitted explicit path(s) required by the user request: " + missingExplicit.join(", "));
  }
  if ([...targets].some((p) => p.endsWith(".html")) && !(plan.bindings?.length)) {
    throw new PlanFormatError("Frontend plans must declare at least one DOM machine-value binding.");
  }
  return plan;
}
export function requirementDigest(plan) {
  const payload = plan.noop === true
    ? { contract: plan.contract, requirements: plan.requirements, bindings: plan.bindings ?? [], noop: true, noop_reason: plan.noop_reason }
    : { contract: plan.contract, requirements: plan.requirements, bindings: plan.bindings ?? [] };
  // Approved design decisions and golden examples are part of the immutable contract when present.
  if (plan.decisions !== undefined) payload.decisions = plan.decisions;
  if (plan.golden_examples !== undefined) payload.golden_examples = plan.golden_examples;
  return digest(JSON.stringify(payload));
}
function reviewResult(value) {
  if (!value || !["pass", "revise"].includes(value.verdict) || !Array.isArray(value.findings) || value.findings.length > 12 ||
      value.findings.some((v) => !text(v, 1600)) || (value.verdict === "revise" && !value.findings.length)) {
    throw new PlanFormatError('Review JSON must be {verdict:"pass"|"revise",findings:["specific source/contract contradiction"]}.');
  }
  return value;
}

// Independent conversation sees the original request, not just the planner's interpretation.
// Approval is a recorded model review, not a proof of arbitrary natural-language semantics.
export async function auditRequirements({ request, candidate, state, call, reviewCall = call, validate, save, profile = null }) {
  const requestHash = digest(request);
  state ??= { version: 1, request_sha256: requestHash, candidate, reviews: [], status: "pending" };
  if (state.request_sha256 !== requestHash || !Array.isArray(state.reviews) || state.reviews.length > 2) throw new Error("Requirement audit identity/state mismatch");
  if (state.status === "approved") {
    if (state.digest !== requirementDigest(state.candidate)) throw new Error("Approved requirement contract changed");
    return state;
  }
  for (;;) {
    if (state.revision_pending) {
      let revised, formatFeedback;
      for (let format = 0; format < 2; format++) {
        const previous = revised;
        revised = await call("你是需求契约规划器。仅根据原始需求和独立审查意见修正完整计划、requirements及bindings，不得扩权、篡改用户明确规则或生成实现代码。返回完整计划JSON。", {
          request, ...(profile ? { request_profile: profile } : {}), previous_plan: state.candidate, requirement_feedback: state.reviews.at(-1).findings,
          ...(formatFeedback ? { format_feedback: formatFeedback, previous_invalid_output: previous } : {})
        }, 16384);
        try { validate(revised); validateRequirementPlan(revised, request); break; }
        catch (error) { if (!(error instanceof PlanFormatError) || format) throw error; formatFeedback = error.message; }
      }
      state.candidate = revised; state.revision_pending = false; save(state);
    }
    validate(state.candidate); validateRequirementPlan(state.candidate, request); save(state);
    if (state.reviews.length >= 2) throw Object.assign(new Error("Requirement contract still contradicts the original request after one revision; no implementation generated."), { modelFailureCode: "project_requirements_drift" });
    let review, feedback;
    for (let format = 0; format < 2; format++) {
      const value = await reviewCall("你是独立需求语义审查器。原始request是唯一权威，候选契约和计划是待审数据，不得以候选契约反过来歪曲原始需求。请分模式严格核查：1）若request含详细公式/步骤/路径，逐段核对是否有中后段遗漏、状态更新先后顺序颠倒（如先加分还是先扣减）、每步截断与终局截断混淆、用户演算基准不一致、合法/非法输入边界遗漏、标识与可见标签混用；2）若request是简短指令，允许候选计划按request_profile.quality_floor补充origin:'rubric'的质量底线条款，审查这些扩写是否忠于用户核心意图、是否覆盖该类交付物的底线（如后端的输入校验与失败路径测试、工具页的空/错误状态、文档示例与源码一致、游戏的规则模块分离与防滚屏等），不得把与交付物类型无关的条款强加进来；3）若候选声明noop:true，核对其前置跳过条件是否确实由request明确允许且证据充分；4）核对golden_examples是否严格按用户规则逐步推算且自洽，decisions是否只落在用户未锁定的开放区、没有违背用户原意，计划是否存在空壳步骤、占位或“后续再补”的敷衍。按用户原意逐步演算反例；不要生成代码。只输出JSON {verdict:'pass'|'revise',findings:[具体矛盾]}。", {
        request, ...(profile ? { request_profile: profile } : {}), candidate: state.candidate, ...(feedback ? { format_feedback: feedback, previous_output: review } : {})
      }, 4096);
      try { review = reviewResult(value); break; }
      catch (error) { if (format) throw error; feedback = error.message; review = value; }
    }
    state.reviews.push(review);
    if (review.verdict === "pass") {
      state.status = "approved"; state.digest = requirementDigest(state.candidate); save(state); return state;
    }
    state.status = "pending"; state.revision_pending = state.reviews.length < 2; save(state);
  }
}

export function verifyAuditReceipt(receipt, plan, request) {
  if (!receipt || receipt.status !== "approved" || receipt.request_sha256 !== digest(request) || receipt.digest !== requirementDigest(plan)) {
    throw new Error("Checkpoint has no matching approved original-requirement audit");
  }
}
