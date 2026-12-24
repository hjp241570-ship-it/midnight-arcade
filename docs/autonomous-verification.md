# Autonomous repair verification

The benchmark uses the production `evolveProject` engine and `projectTestController`, including independent candidate testing, a maximum of two functional repair rounds, guarded new-test repairs, and the original cumulative model budgets. Candidate tests/browser execution occur in `test-project.yml`, without model or deployment credentials.

Functional repair plans must contain an evidence-based diagnosis (`implementation`, `test_harness`, `contract_conflict`, or `environment`). A second fix must explain why the previous fix failed. Harness diagnoses cannot rewrite business logic, implementation diagnoses cannot edit tests, and existing assertion/fixture permissions remain locked. Contract conflicts and environment diagnoses stop honestly instead of silently changing expectations. Legacy pending plans without a diagnosis are re-diagnosed under the retained budget; completed stages are not regenerated.

`Verify autonomous project repair` accepts only a case, model and exact frozen commit. It has no reviewed-patch, old-artifact, assertion-override or publishing input. Each run gets unique product filenames. The legacy real-project workflow no longer exposes the reviewed product-repair option; historical repair fixtures remain only as audit/regression records.

## Protocol, fixed before observing outcomes

1. Finish mechanism changes and regression testing, commit, push and deploy.
2. Freeze the exact deployed SHA. Define fresh tasks in `autonomous-task-cases.json` before running them. The next batch uses `packing` and `signals`; previous `post`/`sokoban` failures remain historical evidence and are not repaired or rerun to count as success.
3. Dispatch both tasks at that SHA. After dispatch the operator only reads status, logs and artifacts. No product edits, manual fixture repairs, expectation changes, reruns, source updates or requirement adjustments are allowed for those experiments.
4. The system generates, diagnoses, repairs and independently revalidates automatically. It retains candidate patches/checkpoints and `result.json`, including failed checks, repair diagnoses, model-call counts, frozen task hash and final acceptance evidence.
5. Count success only when the independent report passes and its patch SHA matches the exported final candidate. Generation-only completion, a passing recovery workflow, browser-only success, manual repair or a rerun to green does not count as autonomous success.
6. A model failure, assertion conflict, exhausted budget, environment failure or main-version drift is retained as a failure/aborted run and reported with its cause. The benchmark's workflow attempt is fixed to one; production transient-request retry within the engine remains enabled. Do not change code after observing a failed experiment and count that same experiment as successful.

The two tasks are a small observation sample, not a reliable long-term success-rate estimate. Frozen verification candidates are not automatically published to the game site.
