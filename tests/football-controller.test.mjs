import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as rules from '../js/football-core.mjs';

// Runs the actual controller against a small DOM/event adapter; no browser layout
// or rendering claims are made by this test.
test('five user shots reach results, duplicate clicks cannot score twice, and restart resets the match', () => {
  function element() {
    const listeners = new Map(), classes = new Set();
    return { hidden: false, disabled: false, value: '60', min: '20', max: '100', textContent: '', dataset: {},
      classList: { add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name) },
      style: { setProperty() {}, removeProperty() {} }, setAttribute() {}, focus() {},
      addEventListener(name, listener) { listeners.set(name, listener); },
      fire(name, details = {}) { listeners.get(name)?.({ isTrusted: false, detail: 0, preventDefault() {}, ...details }); } };
  }
  const ids = new Map(), get = (id) => { if (!ids.has(id)) ids.set(id, element()); return ids.get(id); };
  const directions = ['left', 'center', 'right'].map((direction) => ({ ...element(), dataset: { direction } }));
  const keeper = element(), timers = new Map(); let sequence = 0;
  const window = { addEventListener() {}, clearTimeout: (id) => timers.delete(id),
    setTimeout: (callback) => { timers.set(++sequence, callback); return sequence; } };
  const document = { getElementById: get, querySelectorAll: () => directions, querySelector: () => keeper };
  const source = fs.readFileSync(new URL('../js/football.js', import.meta.url), 'utf8').replace(/^import[^\n]+\n/, '');
  const run = new Function('document', 'window', 'requestAnimationFrame', 'cancelAnimationFrame',
    'createInitialState', 'startChallengeRule', 'shootRule', 'GAME_STATES', 'RULES', source);
  run(document, window, () => 0, () => {}, rules.createInitialState, rules.startChallenge, rules.shoot, rules.GAME_STATES, rules.RULES);
  assert.equal(get('screen-play').hidden, true);
  get('start-game').fire('click');
  assert.equal(get('screen-play').hidden, false);
  const initialKeeper = keeper.style.left;
  for (let round = 1; round <= 5; round++) {
    directions[0].fire('click');
    get('shoot').fire('click');
    const displayed = get('score').textContent;
    get('shoot').fire('click');
    assert.equal(get('score').textContent, displayed);
    assert.equal(timers.size, 1);
    const [id, finish] = timers.entries().next().value; timers.delete(id); finish();
    if (round === 1) assert.notEqual(keeper.style.left, initialKeeper);
  }
  assert.equal(get('screen-result').hidden, false);
  assert.equal(get('screen-play').hidden, true);
  assert.match(get('final-score').textContent, /^[0-5]$/);
  get('restart-game').fire('click');
  assert.equal(get('score').textContent, '0');
  assert.equal(get('round').textContent, '1 / 5');
  assert.equal(get('screen-result').hidden, true);
  assert.equal(get('screen-play').hidden, false);
  assert.equal(keeper.style.left, initialKeeper);
});
