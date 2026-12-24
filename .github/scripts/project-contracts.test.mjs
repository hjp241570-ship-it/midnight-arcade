import assert from "node:assert/strict";
import test from "node:test";
import { projectFixture } from "./project-test-fixture.mjs";
import { projectWebGraph, sourceContract } from "./project-contracts.mjs";

function web(t) {
  const f = projectFixture(t);
  f.write(f.baseline, "index.html", '<a href="games/moon-tide-post.html">Game</a>');
  f.write(f.baseline, "games/moon-tide-post.html", '<button id="start">Start</button><script type="module" src="../js/game.mjs"></script>');
  f.write(f.baseline, "js/game.mjs", "import { start } from './core.mjs'; document.getElementById('start').onclick = start;");
  f.write(f.baseline, "js/core.mjs", "export const start = () => {};\n");
  f.git(f.baseline, "add", "-A");
  return f;
}
test("incident: homepage links to courier while actual page is post", (t) => {
  const f = web(t);
  f.write(f.baseline, "index.html", '<a href="games/moon-tide-courier.html">Game</a>');
  assert.throws(() => projectWebGraph(f.baseline, ["index.html"]), /index.html -> games\/moon-tide-courier.html/);
});
test("module exports are checked without executing generated code", (t) => {
  const f = web(t);
  f.write(f.baseline, "js/core.mjs", "export const begin = () => {}; throw new Error('must never execute');");
  assert.throws(() => projectWebGraph(f.baseline, ["js/core.mjs"]), /missing export.*start/);
});
test("shared core changes select dependent browser pages transitively", (t) => {
  const f = web(t);
  assert.deepEqual(projectWebGraph(f.baseline, ["js/core.mjs"]).pages, ["games/moon-tide-post.html"]);
});
test("cross-file source contracts expose actual DOM IDs and destructured exports", () => {
  assert.deepEqual(sourceContract("a.html", '<button data-route="stable-id" value="next">Visible label</button>').machine_values,
    { "data-route": ["stable-id"], value: ["next"] });
  assert.deepEqual(sourceContract("a.html", '<main id="game"><button id="start">Go</button></main>').ids, ["game", "start"]);
  assert.deepEqual(sourceContract("a.mjs", "export const {state, score: points} = {}; export default 1;").exports, ["state", "points", "default"]);
});
test("local links cannot expose private files or escape the root", (t) => {
  const f = web(t);
  for (const href of ["../.env", "../../outside.html", "%2e%2e/.env"]) {
    f.write(f.baseline, "index.html", '<a href="' + href + '">Bad</a>');
    assert.throws(() => projectWebGraph(f.baseline, ["index.html"]), /Contract invalid/);
  }
});
