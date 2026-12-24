import { PlanFormatError } from "./project-plan.mjs";

const kinds = new Set(["implementation", "test_harness", "contract_conflict", "environment"]);
const nonempty = (value) => typeof value === "string" && value.trim() && value.length <= 4000;
export function validateRepairDiagnosis(value, { previousRepairs = 0 } = {}) {
  const invalid = [];
  if (!value || !kinds.has(value.kind)) invalid.push("diagnosis.kind (implementation|test_harness|contract_conflict|environment)");
  for (const key of ["evidence", "expected_behavior", "observed_behavior", ...(previousRepairs > 0 ? ["previous_fix_analysis"] : [])]) {
    if (!nonempty(value?.[key])) invalid.push("diagnosis." + key + " (nonempty string, at most 4000 characters)");
  }
  if (invalid.length) throw new PlanFormatError("Invalid or missing fields: " + invalid.join("; ") + ". Return the complete plan including diagnosis; do not invent evidence or change assertions.");
  if (["contract_conflict", "environment"].includes(value.kind)) {
    const error = new Error("模型调用失败：自动诊断发现" + (value.kind === "contract_conflict" ? "契约/断言冲突" : "验收环境问题") +
      "。保留原断言和产物，停止业务改写；不计为任务成功。");
    error.modelFailureCode = value.kind === "contract_conflict" ? "project_contract_conflict" : "project_environment_failure";
    error.repairDiagnosis = { kind: value.kind, evidence: value.evidence, expected_behavior: value.expected_behavior,
      observed_behavior: value.observed_behavior, ...(previousRepairs ? { previous_fix_analysis: value.previous_fix_analysis } : {}) };
    throw error;
  }
  return { kind: value.kind, evidence: value.evidence.trim(), expected_behavior: value.expected_behavior.trim(),
    observed_behavior: value.observed_behavior.trim(), ...(previousRepairs ? { previous_fix_analysis: value.previous_fix_analysis.trim() } : {}) };
}
