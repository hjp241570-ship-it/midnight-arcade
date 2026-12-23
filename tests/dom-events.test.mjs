import assert from "node:assert/strict";
import test from "node:test";
import { dispatchBubblingEvent, shareWriteLog } from "./helpers/dom-events.mjs";

const node = (parentNode = null) => ({ parentNode, listeners: new Map() });
test("delegated keyboard/click events preserve target, currentTarget, default prevention and propagation path", () => {
  const board = node(), card = node(board), seen = [];
  card.listeners.set("keydown", [(event) => { seen.push(event.currentTarget); card.parentNode = null; }]);
  board.listeners.set("keydown", [(event) => { assert.equal(event.target, card); seen.push(event.currentTarget); event.preventDefault(); }]);
  const event = dispatchBubblingEvent(card, "keydown", { key: "Enter" });
  assert.deepEqual(seen, [card, board]); assert.equal(event.key, "Enter");
  assert.equal(event.defaultPrevented, true); assert.equal(event.currentTarget, null);
});
test("stopPropagation, immediate stop and non-bubbling events retain browser semantics", () => {
  for (const mode of ["stopPropagation", "stopImmediatePropagation", "non-bubbling"]) {
    const parent = node(), child = node(parent), seen = [];
    child.listeners.set("click", [(event) => { seen.push(1); if (mode !== "non-bubbling") event[mode](); }, () => seen.push(2)]);
    parent.listeners.set("click", [() => seen.push(3)]);
    dispatchBubblingEvent(child, "click", { bubbles: mode !== "non-bubbling" });
    assert.deepEqual(seen, mode === "stopImmediatePropagation" ? [1] : [1, 2]);
  }
});
test("shared write instrumentation records actual cross-element assignment order", () => {
  const score = { writeLog: [] }, stamina = { writeLog: [] }, round = { writeLog: [] };
  const log = shareWriteLog([score, stamina, round]);
  score.writeLog.push("score"); stamina.writeLog.push("stamina"); round.writeLog.push("round");
  assert.equal(score.writeLog, stamina.writeLog); assert.deepEqual(log, ["score", "stamina", "round"]);
});
