// 运行方式：node --test tests/penguin-fishing-core.test.mjs
// 使用可控时间与随机数测试纯游戏规则，不依赖浏览器或真实计时器。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GAME_STATES,
  TARGET_TYPES,
  RULES,
  FISH_TYPES,
  createInitialState,
  startGame,
  updateGame,
  pauseGame,
  resumeGame,
  restartGame,
  reelIn
} from '../js/penguin-fishing-core.mjs';

const fixedRandom = () => 0.5;

function runningState(options = {}) {
  return startGame(createInitialState({ random: fixedRandom, ...options }), 0, fixedRandom);
}

function stateWithTarget(target, overrides = {}) {
  const state = runningState();
  return {
    ...state,
    ...overrides,
    targets: [target],
    nextTargetId: 10
  };
}

function target(overrides = {}) {
  return {
    id: 1,
    type: TARGET_TYPES.FISH,
    fishId: 'clownfish',
    name: '小丑鱼',
    points: 10,
    emoji: '🐠',
    x: RULES.hookX,
    y: RULES.hookY,
    direction: 1,
    speed: 0,
    ...overrides
  };
}

test('不同鱼种按各自分值计分，成功钓鱼增加鱼获数量', () => {
  assert.deepEqual(FISH_TYPES.map(fish => fish.points), [10, 20, 30]);
  let state = runningState();

  for (const fish of FISH_TYPES) {
    state = {
      ...state,
      targets: [target({
        fishId: fish.id,
        name: fish.name,
        points: fish.points,
        emoji: fish.emoji,
        x: RULES.hookX,
        y: RULES.hookY
      })]
    };
    const result = reelIn(state, state.lastUpdatedAt, fixedRandom);
    assert.equal(result.caught, true);
    assert.equal(result.hitTarget.points, fish.points);
    assert.equal(result.nextState.score, state.score + fish.points);
    assert.equal(result.nextState.fishCaught, state.fishCaught + 1);
    state = result.nextState;
  }

  assert.equal(state.score, 60);
  assert.equal(state.fishCaught, 3);
});

test('钓到海洋垃圾扣分，但不增加鱼获数量', () => {
  const state = stateWithTarget(target({
    type: TARGET_TYPES.TRASH,
    fishId: undefined,
    name: '海洋垃圾',
    points: -RULES.trashPenalty,
    emoji: '🗑️'
  }), { score: 12 });

  const result = reelIn(state, 0, fixedRandom);
  assert.equal(result.caught, false);
  assert.equal(result.hitTarget.type, TARGET_TYPES.TRASH);
  assert.equal(result.nextState.score, 12 - RULES.trashPenalty);
  assert.equal(result.nextState.fishCaught, 0);
});

test('钓钩范围内命中目标，范围外不命中且不改变分数或鱼获', () => {
  const inside = stateWithTarget(target({
    x: RULES.hookX + RULES.hookRange * 0.5,
    y: RULES.hookY
  }));
  const hit = reelIn(inside, 0, fixedRandom);
  assert.equal(hit.hitTarget.id, 1);
  assert.equal(hit.nextState.score, 10);
  assert.equal(hit.nextState.fishCaught, 1);

  const outside = stateWithTarget(target({
    x: RULES.hookX + RULES.hookRange + 0.01,
    y: RULES.hookY
  }), { score: 7 });
  const miss = reelIn(outside, 0, fixedRandom);
  assert.equal(miss.hitTarget, null);
  assert.equal(miss.caught, false);
  assert.equal(miss.nextState.score, 7);
  assert.equal(miss.nextState.fishCaught, 0);
});

test('目标命中使用二维钓钩距离判定，不只检查水平位置', () => {
  const state = stateWithTarget(target({
    x: RULES.hookX,
    y: RULES.hookY + RULES.hookRange + 0.01
  }));
  const result = reelIn(state, 0, fixedRandom);
  assert.equal(result.hitTarget, null);
  assert.equal(result.nextState.score, 0);
});

test('倒计时归零时结束游戏并更新最高纪录', () => {
  const state = { ...runningState({ highScore: 5 }), score: 27, fishCaught: 2 };
  const finished = updateGame(state, RULES.durationSeconds * 1000, fixedRandom);
  assert.equal(finished.status, GAME_STATES.GAME_OVER);
  assert.equal(finished.timeRemaining, 0);
  assert.equal(finished.elapsedSeconds, RULES.durationSeconds);
  assert.equal(finished.highScore, 27);
  assert.equal(finished.finishedAt, RULES.durationSeconds * 1000);

  const reelAfterEnd = reelIn(finished, RULES.durationSeconds * 1000 + 100, fixedRandom);
  assert.equal(reelAfterEnd.nextState.status, GAME_STATES.GAME_OVER);
  assert.equal(reelAfterEnd.hitTarget, null);
  assert.equal(reelAfterEnd.nextState.score, 27);
});

test('暂停期间计时冻结，恢复后仅累计恢复后的经过时间', () => {
  let state = runningState();
  state = updateGame(state, 5_000, fixedRandom);
  const paused = pauseGame(state, 8_000, fixedRandom);
  assert.equal(paused.status, GAME_STATES.PAUSED);
  assert.equal(paused.elapsedSeconds, 8);
  assert.equal(paused.timeRemaining, 52);

  const frozen = updateGame(paused, 60_000, fixedRandom);
  assert.equal(frozen.status, GAME_STATES.PAUSED);
  assert.equal(frozen.elapsedSeconds, paused.elapsedSeconds);
  assert.equal(frozen.timeRemaining, paused.timeRemaining);
  assert.deepEqual(frozen.targets, paused.targets);

  const resumed = resumeGame(frozen, 60_000);
  assert.equal(resumed.status, GAME_STATES.RUNNING);
  const continued = updateGame(resumed, 63_000, fixedRandom);
  assert.equal(continued.elapsedSeconds, 11);
  assert.equal(continued.timeRemaining, 49);
});

test('暂停和恢复边界不额外计时，暂停至时间耗尽时正确结束', () => {
  const state = runningState();
  const paused = pauseGame(state, 59_000, fixedRandom);
  assert.equal(paused.elapsedSeconds, 59);
  assert.equal(paused.status, GAME_STATES.PAUSED);
  const resumed = resumeGame(paused, 100_000);
  const finished = updateGame(resumed, 101_000, fixedRandom);
  assert.equal(finished.status, GAME_STATES.GAME_OVER);
  assert.equal(finished.elapsedSeconds, 60);
  assert.equal(finished.timeRemaining, 0);
});

test('重新开始重置本局状态并保留最高纪录', () => {
  const active = {
    ...runningState({ highScore: 42 }),
    score: 28,
    fishCaught: 3,
    elapsedSeconds: 19,
    timeRemaining: 41,
    status: GAME_STATES.PAUSED
  };
  const restarted = restartGame(active, { random: fixedRandom });

  assert.equal(restarted.status, GAME_STATES.READY);
  assert.equal(restarted.score, 0);
  assert.equal(restarted.fishCaught, 0);
  assert.equal(restarted.elapsedSeconds, 0);
  assert.equal(restarted.timeRemaining, RULES.durationSeconds);
  assert.equal(restarted.highScore, 42);
  assert.equal(restarted.lastUpdatedAt, null);
  assert.equal(restarted.finishedAt, null);
  assert.equal(active.score, 28, '重新开始不得修改旧状态');
});
