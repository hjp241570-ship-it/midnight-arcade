# Automated project acceptance

Production project tasks and frozen autonomous verification enable `PROJECT_REQUIREMENTS_AUDIT=true`. Before implementation, a separate model conversation compares the complete plan against the original request, including exact source quotations and explicit boundary/state traces. It may request one plan revision and then reviews again; persistent drift stops without generating code. This is model-assisted review, not a proof of natural-language correctness. The checkpoint retains the candidate, pending revision, reviews and approval digest; recovery keeps the cumulative ledger and does not reinterpret an already approved contract. Auditing adds at most six authorized calls to the task budget, within the unchanged 48-call hard ceiling.

Plans declare DOM bindings (`page`, `selector`, `attribute`, allowed `values`, `when: loaded|started`). Every generation/repair stage receives those bindings and original requirements. Actual HTML source contracts expose machine attribute values as well as IDs. The independent browser validates declared selectors/values on desktop and mobile, rejecting absent selectors and label-as-ID wiring. The approval digest and patch digest travel with the candidate artifact; repair cannot edit the acceptance contract. These declared checks complement tests; they do not establish complete event-handler or business correctness.

Malformed repair diagnoses now report the exact invalid/missing fields. One bounded correction receives both that feedback and the previous invalid JSON, with the complete diagnosis schema shown in the planner instruction. Evidence, expected/observed behavior and previous-fix analysis remain mandatory; no values are fabricated. Multi-phase diagnostics retain browser failures alongside TAP failures through repeated sanitization, with credential redaction and the existing size ceiling.

Plans and functional repair plans use the same `PlanFormatError` classification and at most one correction. Malformed JSON, invalid steps, duplicate/oversized references and unknown ordinary reference paths are correctable. Explicit forbidden paths, locked tests, deletion and credentials remain hard failures. Every paid request retains the existing cumulative budget and checkpoint ledger.

The planner records a shared `contract` covering canonical paths, exports, DOM names, state transitions and boundary behavior. Every stage and functional repair receives that contract and the exports/HTML IDs extracted from its actual source inputs. This is generation guidance; behavioral correctness is established by tests, not by accepting the model's declaration.

Independent acceptance applies the candidate in a checkout without model or deployment credentials, then runs:

1. Existing path, credential, operation and syntax checks.
2. Local links/dependencies and named/default module export checks without executing generated modules.
3. Existing and new Node tests, Python tests and site validation.
4. Real Chromium on affected HTML pages, including transitive JS dependencies, at 1280px and 390px. It checks uncaught errors, missing local resources, duplicate IDs, viewport overflow, and common start/pause/resume/restart controls. Arbitrary links are not clicked, external HTTP requests and WebSockets are blocked, and service workers are disabled.

Browser observations and failure screenshots are retained for seven days. Candidate failures can enter the existing two functional repair rounds; assertions and existing tests remain locked. Missing/broken browser infrastructure stops acceptance without spending model calls on code repair. Browser smoke checks do not prove visual quality or every possible game interaction; rule and boundary tests remain required.

Node assertion failures do not prevent browser diagnostics from being collected in the same isolated check. Their diagnostics are combined so a repair can see both rule failures and real page failures. Nested validator regression fixtures use their own browser artifact directories, preventing fixture screenshots from impersonating candidate acceptance.

## Incident regression coverage

| Previous failure | Regression |
| --- | --- |
| 429 / interrupted model connection | `model-retry.test.mjs`, `project-recovery.test.mjs`, checkpoint and cumulative-budget tests |
| Invalid planning fields/references | Table-driven tests in `evolve-project.test.mjs`, plus repair-planner correction in `project-functional.test.mjs` |
| Ambiguous/overlapping patch anchors or unchanged output | `evolve-project.test.mjs` bounded correction and no-op tests |
| Wrong homepage path / mismatched module exports | `project-contracts.test.mjs` |
| Pause/resume, RangeError, turn-count mismatch | `project-incidents.test.mjs`: real failing assertions followed by corrected implementation, without changing assertions |
| Missing DOM node or failure after start | `project-browser.test.mjs` in actual Chromium |
| Broken test DOM fixture | `project-incidents.test.mjs` diagnostic preservation; guarded test-repair AST tests still reject changing mocks, control flow or assertions |
| Main changed / repeated recovery / exhausted budget | Existing recovery, checkpoint and test-client suites |

Run the full suite with `PROJECT_BROWSER_RUNTIME` pointing to a trusted installation containing `playwright@1.58.2`. `PROJECT_BROWSER_EXECUTABLE` may select an installed Chromium for local tests. Browser jobs pin Ubuntu 24.04 rather than the moving ubuntu-latest alias. CI installs its browser outside candidate sources before applying the patch; candidate dependencies are never installed for browser acceptance.

`Verify real model project reliability` is a manually dispatched, bounded, two-task verification (memory game and harvest game). Real model generation and candidate execution occur in different jobs. It retains patches/checkpoints and independent acceptance reports; it does not publish the demonstration games or bypass Telegram authorization. Passing this small sample is evidence, not a long-term success-rate estimate.

The first real sample (run `51292253794`, Fangzhou 6.2) generated both tasks successfully but both failed their generated Node tests: memory controller/fixture behavior differed, and harvest final-state arithmetic/render order differed. Neither candidate was published. This establishes working failure detection, not stable generation quality. `reuse_run_id` revalidates those exact saved patches with updated trusted checks, without regenerating or paying for additional model calls.
