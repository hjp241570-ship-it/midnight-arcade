import assert from "node:assert/strict";
import test from "node:test";
import { validateRepairDiagnosis } from "./project-repair-diagnosis.mjs";
import { PlanFormatError } from "./project-plan.mjs";
const valid = { kind: "implementation", evidence: "source subtracts operands", expected_behavior: "addition", observed_behavior: "subtraction" };
test("invalid diagnosis identifies missing fields precisely without inventing evidence", () => {
  assert.throws(() => validateRepairDiagnosis({ kind: "implementation", evidence: "log" }, { previousRepairs: 1 }), (error) => {
    assert.match(error.message, /diagnosis.expected_behavior/); assert.match(error.message, /diagnosis.observed_behavior/);
    assert.match(error.message, /diagnosis.previous_fix_analysis/); assert.doesNotMatch(error.message, /diagnosis.evidence \(/); return true;
  });
});
test("automatic repairs require bounded evidence and a reason for repeating a failed fix", () => {
  assert.equal(validateRepairDiagnosis(valid).kind, "implementation");
  for (const value of [null, {}, { ...valid, kind: "guess" }, { ...valid, evidence: "" }, { ...valid, evidence: "x".repeat(4001) }]) {
    assert.throws(() => validateRepairDiagnosis(value), PlanFormatError);
  }
  assert.throws(() => validateRepairDiagnosis(valid, { previousRepairs: 1 }), PlanFormatError);
  assert.equal(validateRepairDiagnosis({ ...valid, previous_fix_analysis: "previous change touched the wrong function" }, { previousRepairs: 1 }).kind, "implementation");
});
test("contract conflicts and infrastructure errors stop before rewriting business logic", () => {
  for (const [kind, code] of [["contract_conflict", "project_contract_conflict"], ["environment", "project_environment_failure"]]) {
    assert.throws(() => validateRepairDiagnosis({ ...valid, kind }), (error) => error.modelFailureCode === code);
  }
});
