# Reviewed repair of existing real tasks

Historical audit only. These manually reviewed corrections are not evidence of autonomous repair. The legacy verification workflow no longer exposes the reviewed-repair switch; fresh autonomous verification uses `verify-autonomous-project.yml`, which cannot apply these patches.

Source run: `51292253794`. No stages are regenerated and no provider key or model call is needed for replay.

## Memory

The controller delegates click/keyboard events to the board. The generated fixture dispatched only on the card, so its events never reached that listener. The real browser had already passed. The reviewed correction uses the shared DOM-event fixture dispatcher, preserves the event propagation path/currentTarget/target, blocks simulated user clicks on disabled controls, and detaches replaced nodes. All original assertion ASTs are identical.

## Harvest

The declared rule is harvest score += 2 + pre-action stamina, then stamina -= 1 (minimum zero); rest adds two stamina (maximum five). For the unchanged sequence H,R,H,H,R,H:

| Action | Score after action | Stamina after action |
| --- | ---: | ---: |
| H | 5 | 2 |
| R | 5 | 4 |
| H | 11 | 3 |
| H | 16 | 2 |
| R | 16 | 4 |
| H | 22 | 3 |

The original exact oracle incorrectly expected 20 and 2. Those two values in that one `deepEqual` are corrected. The keyboard integration sequence H,R,H,R also incorrectly expected stamina 4 rather than 5, so that exact `equal` expectation is corrected to `5 / 5`. The strict comparators, test inputs, case counts, all other expectations and all business rules remain unchanged. This is a reviewed mathematical correction, not a permission for models to modify assertions.

The write-order fixture also used separate logs but asserted that one log contained all elements' assignments. It now shares a real-write log. The controller writes score, stamina and round on every render, including start when those numbers have not changed, as its declared render-order contract requires.

## Replay boundary

`apply_reviewed_repairs` explicitly enables the trusted replay path in `Verify real model project reliability`, together with `reuse_run_id`. Corrections are bound to the original run identity, stage counts, target allowlist and exact SHA-256 source/output hashes. Different bytes stop before applying corrections. The original checkpoint results and usage ledger are retained, and `repair-audit.json` records zero regenerated stages and unchanged model-call counts.

The model's existing test-repair permissions remain narrow. Unknown assertion/contract conflicts do not automatically gain these reviewed exceptions. New DOM fixtures can reuse the tested `tests/helpers/dom-events.mjs` primitives instead of inventing incomplete event or logging behavior. Actual browser evidence and a rule/fixture/contract diagnosis checklist are supplied to automatic repair planning.

Replay regressions remove inherited `NODE_TEST_CONTEXT` before launching a child Node test runner, and verify its TAP case count and zero skipped tests. A zero exit code alone is insufficient evidence that nested tests actually ran.
