// 运行方式：node --test tests/neon-catch-core.test.mjs
// 使用确定性的纯游戏规则模块和 Node.js 内置测试能力，无需浏览器或第三方包。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialState,
  startGame,
  pauseGame,
  restartGame,
  updateGame,
  difficultyAtTime,
  GAME_STATES,
  RULES
} from '../js/neon-catch-core.mjs';

function runningState() {
  return startGame(createInitialState());
}

function stateWithBall(overrides = {}, state = runningState()) {
  return {
    ...state,
    ball: { ...state.ball, ...overrides }
  };
}

test('挡板按方向移动，并限制在游戏区域边界内', () => {
  const initial = runningState();
  const left = updateGame(initial, { direction: -1 }, 1);
  assert.equal(left.paddleX, RULES.paddleWidth / 2);

  const right = updateGame(initial, { direction: 1 }, 1);
  assert.equal(right.paddleX, 1 - RULES.paddleWidth / 2);

  const pointerLeft = updateGame(initial, { pointerX: -10 }, 0.01);
  assert.equal(pointerLeft.paddleX, RULES.paddleWidth / 2);
  const pointerRight = updateGame(initial, { pointerX: 10 }, 0.01);
  assert.equal(pointerRight.paddleX, 1 - RULES.paddleWidth / 2);

  assert.equal(initial.paddleX, 0.5, '更新不应改写传入状态');
});

test('接住能量球得分，连续接球增加连击得分', () => {
  const nearPaddle = RULES.paddleY - RULES.ballRadius - 0.001;
  const firstSetup = stateWithBall({ x: 0.5, y: nearPaddle, vx: 0, vy: 0.36 });
  const first = updateGame(firstSetup, {}, 0.01);
  assert.equal(first.score, 1);
  assert.equal(first.combo, 1);
  assert.equal(first.lives, RULES.initialLives);
  assert.equal(first.status, GAME_STATES.RUNNING);
  assert.ok(first.ball.vy < 0, '接球后球应向上反弹');

  const secondSetup = stateWithBall({ x: first.paddleX, y: nearPaddle, vx: 0, vy: 0.36 }, first);
  const second = updateGame(secondSetup, {}, 0.01);
  assert.equal(second.combo, 2);
  assert.equal(second.score, 3, '第二次连续接球应按连击数增加两分');
  assert.equal(second.lives, RULES.initialLives);
});

test('漏接扣除一条生命并清零连击', () => {
  const setup = stateWithBall({ x: 0.5, y: 1.03, vx: 0, vy: 0.36 });
  const state = { ...setup, combo: 4, score: 7 };
  const missed = updateGame(state, {}, 0.01);
  assert.equal(missed.lives, RULES.initialLives - 1);
  assert.equal(missed.combo, 0);
  assert.equal(missed.score, 7, '漏接不应增加得分');
  assert.equal(missed.status, GAME_STATES.RUNNING);
  assert.equal(missed.serveIndex, state.serveIndex + 1);
});

test('失去最后一条生命后进入游戏结束状态', () => {
  const setup = stateWithBall({ x: 0.5, y: 1.03, vx: 0, vy: 0.36 });
  const lastLife = { ...setup, lives: 1, score: 5, combo: 2 };
  const finished = updateGame(lastLife, {}, 0.01);
  assert.equal(finished.lives, 0);
  assert.equal(finished.combo, 0);
  assert.equal(finished.status, GAME_STATES.GAME_OVER);

  const unchanged = updateGame(finished, { direction: 1 }, 0.5);
  assert.equal(unchanged.status, GAME_STATES.GAME_OVER);
  assert.equal(unchanged.score, finished.score);
  assert.equal(unchanged.lives, finished.lives);
});

test('难度随时间提高并受球速上限约束', () => {
  assert.equal(difficultyAtTime(0), 1);
  assert.ok(difficultyAtTime(30) > difficultyAtTime(10));
  assert.equal(
    difficultyAtTime(1_000_000),
    RULES.maximumBallSpeed / RULES.initialBallSpeed
  );
  assert.throws(() => difficultyAtTime(-1), RangeError);
  assert.throws(() => difficultyAtTime(Infinity), RangeError);

  const advanced = updateGame(runningState(), {}, 0.5);
  assert.ok(advanced.elapsedSeconds > 0);
  assert.equal(advanced.difficulty, difficultyAtTime(advanced.elapsedSeconds));
  assert.ok(advanced.difficulty > 1);
});

test('开始、暂停和继续按预期转换状态，非运行状态不推进模拟', () => {
  const ready = createInitialState();
  assert.equal(ready.status, GAME_STATES.READY);
  assert.equal(startGame(ready).status, GAME_STATES.RUNNING);
  assert.equal(ready.status, GAME_STATES.READY, '开始游戏不应修改原状态');
  assert.strictEqual(startGame(null), null);

  const running = startGame(ready);
  const paused = pauseGame(running);
  assert.equal(paused.status, GAME_STATES.PAUSED);
  assert.equal(running.status, GAME_STATES.RUNNING);
  assert.strictEqual(pauseGame(ready), ready, '非运行状态暂停应保持原状态');

  const whilePaused = updateGame(paused, { direction: 1 }, 0.5);
  assert.equal(whilePaused.status, GAME_STATES.PAUSED);
  assert.equal(whilePaused.elapsedSeconds, paused.elapsedSeconds);
  assert.equal(whilePaused.paddleX, paused.paddleX);
  assert.equal(startGame(paused).status, GAME_STATES.RUNNING);
  assert.equal(updateGame(running, {}, 0).elapsedSeconds, running.elapsedSeconds);
});

test('重新开始重置比分、生命、连击与计时，并回到待开始状态', () => {
  const active = {
    ...runningState(),
    score: 23,
    lives: 1,
    combo: 5,
    elapsedSeconds: 42,
    difficulty: 1.5,
    paddleX: 0.8
  };
  const restarted = restartGame(active);
  assert.deepEqual(restarted, createInitialState());
  assert.equal(restarted.status, GAME_STATES.READY);
  assert.equal(restarted.score, 0);
  assert.equal(restarted.lives, RULES.initialLives);
  assert.equal(restarted.combo, 0);
  assert.equal(restarted.elapsedSeconds, 0);
  assert.equal(restarted.paddleX, 0.5);
  assert.equal(active.score, 23, '重新开始不应改写旧状态');
});
