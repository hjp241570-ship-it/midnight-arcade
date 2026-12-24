import assert from "node:assert/strict";
import test from "node:test";
import { createDomEnvironment, parseHtmlDocument, shareWriteLog } from "./helpers/dom-fixture.mjs";

test("parseHtmlDocument supports compound/descendant selectors, dataset, classList and closest", () => {
  const doc = parseHtmlDocument(`
    <!doctype html>
    <html lang="zh-CN">
      <body>
        <section id="stage" class="panel active">
          <div class="board" data-board-mode="strict">
            <button id="act-1" class="btn primary" data-action="forge" type="button">锻打 &amp; 升级</button>
            <button id="act-2" class="btn" data-action="heat" disabled>鼓风</button>
          </div>
          <output id="score-out">0</output>
          <canvas id="view" width="640" height="360"></canvas>
        </section>
      </body>
    </html>
  `);

  const stage = doc.getElementById("stage");
  assert.ok(stage);
  assert.equal(stage.classList.contains("active"), true);
  stage.classList.toggle("active");
  assert.equal(stage.classList.contains("active"), false);

  const forgeBtn = doc.querySelector("section.panel .board button[data-action='forge']");
  assert.ok(forgeBtn);
  assert.equal(forgeBtn.textContent, "锻打 & 升级");
  assert.equal(forgeBtn.dataset.action, "forge");
  assert.equal(forgeBtn.closest("[data-board-mode]")?.dataset.boardMode, "strict");

  const heatBtn = doc.getElementById("act-2");
  assert.equal(heatBtn.disabled, true);

  const canvas = doc.getElementById("view");
  assert.equal(canvas.width, 640);
  assert.equal(canvas.height, 360);
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, 640, 360);
  ctx.fillText("READY", 10, 20);
  assert.equal(ctx.calls.length, 2);
});

test("DOM fixture bubbles events, blocks clicks on disabled controls, detaches replaced nodes and logs write order", () => {
  const env = createDomEnvironment(`
    <!doctype html>
    <html>
      <body>
        <div id="board">
          <button id="card-1" data-card="1">?</button>
          <button id="card-2" data-card="2" disabled>?</button>
        </div>
        <input id="name-input" value="player">
        <output id="score">0</output>
        <output id="round">1</output>
      </body>
    </html>
  `);
  const { document, window } = env;
  const board = document.getElementById("board");
  const card1 = document.getElementById("card-1");
  const card2 = document.getElementById("card-2");
  const input = document.getElementById("name-input");
  const score = document.getElementById("score");
  const round = document.getElementById("round");

  const log = shareWriteLog([score, round]);
  const clickedCards = [];
  board.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-card]");
    if (!btn) return;
    clickedCards.push(btn.dataset.card);
    score.textContent = "10";
    round.value = "2";
  });

  assert.equal(card2.click(), null, "disabled buttons must not dispatch user click events");
  assert.deepEqual(clickedCards, []);

  card1.click();
  assert.deepEqual(clickedCards, ["1"]);
  assert.deepEqual(log.map((item) => [item.id, item.value]), [["score", "10"], ["round", "2"]]);

  board.replaceChildren(document.createElement("span"));
  assert.equal(card1.parentNode, null, "replaceChildren must detach removed child nodes");

  const keyEvents = [];
  window.addEventListener("keydown", (event) => {
    if (["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName)) return;
    event.preventDefault();
    keyEvents.push(event.key);
  });
  input.focus();
  const inInput = input.keydown("ArrowUp");
  assert.equal(inInput.defaultPrevented, false);
  assert.deepEqual(keyEvents, []);

  const onBody = document.body.keydown("ArrowUp");
  assert.equal(onBody.defaultPrevented, true);
  assert.deepEqual(keyEvents, ["ArrowUp"]);

  let pausedByVisibility = false;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pausedByVisibility = true;
  });
  env.setVisibility(false);
  assert.equal(pausedByVisibility, true);

  let ticks = 0;
  window.requestAnimationFrame((ts) => { ticks += ts; });
  assert.equal(env.stepAnimationFrame(32), 1);
  assert.equal(ticks, 32);
});
