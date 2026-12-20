// 运行方式：node --test tests/football-core.test.mjs
// 仅测试纯规则模块，不依赖浏览器、网络、随机数或第三方素材。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialState,
  startChallenge,
  shoot,
  RULES,
  GAME_STATES
} from '../js/football-core.mjs';

function start() {
  const initial = createInitialState();
  const started = startChallenge(initial);
  assert.equal(started.ok, true);
  return started.state;
}

function takeShot(state, outcome) {
  const shots = {
    goal: { direction: 0, power: 1, goalkeeperPosition: 1 },
    saved: { direction: 0, power: 1, goalkeeperPosition: 0 },
    miss: { direction: 0.9, power: 1, goalkeeperPosition: -1 }
  };
  const attempt = shoot(state, shots[outcome]);
  assert.equal(attempt.ok, true);
  assert.equal(attempt.feedback.outcome, outcome);
  return attempt;
}

test('创建初始状态：尚未开始、比分和射门数为零', () => {
  const state = createInitialState();
  assert.deepEqual(state, {
    status: GAME_STATES.READY,
    round: 1,
    totalRounds: RULES.rounds,
    goals: 0,
    shotsTaken: 0,
    lastShot: null,
    result: null
  });
  assert.equal(RULES.rounds, 5);
});

test('开始挑战只允许从未开始的初始状态进行', () => {
  const initial = createInitialState();
  const started = startChallenge(initial);
  assert.equal(started.ok, true);
  assert.equal(started.state.status, GAME_STATES.RUNNING);
  assert.equal(started.state.round, 1);
  assert.equal(started.state.shotsTaken, 0);
  assert.equal(started.state.goals, 0);
  assert.equal(started.state.result, null);
  assert.equal(initial.status, GAME_STATES.READY, '开始挑战不应改写传入状态');

  const duplicate = startChallenge(started.state);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'challenge-not-ready');
  assert.equal(duplicate.state, started.state);

  const invalid = startChallenge(null);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'challenge-not-ready');
});

test('进球、扑救和射偏均正确判定并推进一轮', () => {
  let state = start();
  const goal = takeShot(state, 'goal');
  assert.equal(goal.feedback.reason, 'keeper-out-of-reach');
  assert.equal(goal.feedback.round, 1);
  assert.equal(goal.feedback.goals, 1);
  assert.equal(goal.feedback.finished, false);
  assert.equal(goal.state.status, GAME_STATES.RUNNING);
  assert.equal(goal.state.round, 2);
  assert.equal(goal.state.shotsTaken, 1);
  assert.equal(goal.state.goals, 1);
  assert.equal(goal.state.result, null);
  state = goal.state;

  const saved = takeShot(state, 'saved');
  assert.equal(saved.feedback.reason, 'goalkeeper-reached-shot');
  assert.equal(saved.feedback.round, 2);
  assert.equal(saved.state.round, 3);
  assert.equal(saved.state.shotsTaken, 2);
  assert.equal(saved.state.goals, 1);
  assert.equal(saved.state.status, GAME_STATES.RUNNING);
  state = saved.state;

  const miss = takeShot(state, 'miss');
  assert.equal(miss.feedback.reason, 'outside-goal-frame');
  assert.equal(miss.feedback.round, 3);
  assert.equal(miss.state.round, 4);
  assert.equal(miss.state.shotsTaken, 3);
  assert.equal(miss.state.goals, 1);
  assert.equal(miss.state.status, GAME_STATES.RUNNING);
  assert.equal(miss.state.result, null);
});

for (const scenario of [
  { outcomes: ['goal', 'goal', 'goal', 'saved', 'miss'], goals: 3, outcome: 'win' },
  { outcomes: ['goal', 'goal', 'saved', 'miss', 'saved'], goals: 2, outcome: 'draw' },
  { outcomes: ['goal', 'saved', 'miss', 'saved', 'miss'], goals: 1, outcome: 'loss' }
]) {
  test(`五轮完整结束并给出一致结果：${scenario.outcome}`, () => {
    let state = start();
    let finalFeedback;

    scenario.outcomes.forEach((outcome, index) => {
      const attempt = takeShot(state, outcome);
      finalFeedback = attempt.feedback;
      assert.equal(attempt.feedback.round, index + 1);
      assert.equal(attempt.feedback.finished, index === RULES.rounds - 1);
      assert.equal(attempt.state.shotsTaken, index + 1);
      assert.equal(attempt.state.goals,
        scenario.outcomes.slice(0, index + 1).filter(value => value === 'goal').length);
      if (index < RULES.rounds - 1) {
        assert.equal(attempt.state.status, GAME_STATES.RUNNING);
        assert.equal(attempt.state.round, index + 2);
        assert.equal(attempt.state.result, null);
      }
      state = attempt.state;
    });

    assert.equal(state.status, GAME_STATES.FINISHED);
    assert.equal(state.shotsTaken, RULES.rounds);
    assert.equal(state.round, RULES.rounds);
    assert.equal(state.goals, scenario.goals);
    assert.deepEqual(state.result, {
      goals: scenario.goals,
      total: RULES.rounds,
      outcome: scenario.outcome
    });
    assert.equal(finalFeedback.finished, true);
    assert.equal(finalFeedback.goals, state.result.goals);
    assert.equal(finalFeedback.totalRounds, state.result.total);
    assert.equal(state.lastShot, finalFeedback);
  });
}

test('力量过低时被扑救并给出对应原因', () => {
  const attempt = shoot(start(), {
    direction: 0,
    power: 0,
    goalkeeperPosition: 0
  });
  assert.equal(attempt.ok, true);
  assert.equal(attempt.feedback.outcome, 'saved');
  assert.equal(attempt.feedback.reason, 'shot-too-soft');
  assert.equal(attempt.state.shotsTaken, 1);
  assert.equal(attempt.state.goals, 0);
});

test('越界参数、缺失输入和非运行状态不会消耗射门', () => {
  const initial = createInitialState();
  const notStarted = shoot(initial, {
    direction: 0,
    power: 1,
    goalkeeperPosition: 0
  });
  assert.equal(notStarted.ok, false);
  assert.equal(notStarted.reason, 'challenge-not-running');
  assert.equal(notStarted.state, initial);

  const state = start();
  const invalidShots = [
    null,
    undefined,
    {},
    { direction: -1.01, power: 1, goalkeeperPosition: 0 },
    { direction: 1.01, power: 1, goalkeeperPosition: 0 },
    { direction: NaN, power: 1, goalkeeperPosition: 0 },
    { direction: 0, power: -0.01, goalkeeperPosition: 0 },
    { direction: 0, power: 1.01, goalkeeperPosition: 0 },
    { direction: 0, power: Infinity, goalkeeperPosition: 0 },
    { direction: 0, power: 1, goalkeeperPosition: -1.01 },
    { direction: 0, power: 1, goalkeeperPosition: 1.01 },
    { direction: 0, power: 1, goalkeeperPosition: NaN }
  ];

  for (const shot of invalidShots) {
    const attempt = shoot(state, shot);
    assert.equal(attempt.ok, false, `应拒绝输入：${String(shot)}`);
    assert.equal(attempt.reason, 'invalid-shot-input');
    assert.equal(attempt.state, state, '无效输入应保留原状态');
    assert.equal(attempt.state.shotsTaken, 0);
    assert.equal(attempt.state.goals, 0);
  }
});

test('结束后重复射门会被拒绝，最终结果和已完成状态保持一致', () => {
  let state = start();
  for (let i = 0; i < RULES.rounds; i++) {
    state = takeShot(state, i < 3 ? 'goal' : 'saved').state;
  }

  assert.equal(state.status, GAME_STATES.FINISHED);
  assert.deepEqual(state.result, { goals: 3, total: 5, outcome: 'win' });
  const finishedState = state;
  const repeated = shoot(state, {
    direction: 0,
    power: 1,
    goalkeeperPosition: 1
  });
  assert.equal(repeated.ok, false);
  assert.equal(repeated.reason, 'challenge-not-running');
  assert.equal(repeated.state, finishedState);
  assert.equal(repeated.state.status, GAME_STATES.FINISHED);
  assert.equal(repeated.state.shotsTaken, RULES.rounds);
  assert.equal(repeated.state.goals, finishedState.result.goals);
  assert.deepEqual(repeated.state.result, finishedState.result);
});
