// 运行方式：node --test tests/tidal-passage-core.test.mjs
// 仅使用 Node.js 内置测试模块，并直接调用潮汐导航核心逻辑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROUTES,
  createInitialState,
  planRoute,
  advanceTurn,
  restartGame
} from '../js/tidal-passage-core.mjs';

test('初态字段、资源与首回合环境明确；重开得到独立初态', () => {
  const state = createInitialState();
  assert.deepEqual(state, {
    status: 'ready',
    turn: 0,
    fuel: 8,
    hull: 3,
    position: 0,
    route: null,
    tide: 'rising',
    weather: 'clear',
    message: '读取潮汐与天气，选择第一段航线。',
    score: 0
  });
  assert.deepEqual(ROUTES, ['channel', 'shoal', 'open']);

  const restarted = restartGame();
  assert.deepEqual(restarted, state);
  assert.notStrictEqual(restarted, state);
  restarted.fuel = 0;
  assert.equal(state.fuel, 8);
});

test('合法规划开始航程但不结算；非法航线及终局外规划不改变状态', () => {
  const initial = createInitialState();
  const planned = planRoute(initial, 'channel');
  assert.equal(planned.status, 'playing');
  assert.equal(planned.route, 'channel');
  assert.equal(planned.position, initial.position);
  assert.equal(planned.fuel, initial.fuel);
  assert.equal(planned.hull, initial.hull);
  assert.equal(initial.status, 'ready');
  assert.equal(initial.route, null);

  const invalid = planRoute(planned, 'reef');
  assert.deepEqual(invalid, planned);
  assert.notStrictEqual(invalid, planned);
  assert.deepEqual(planRoute(initial, null), initial);
  assert.throws(() => planRoute(null, 'channel'), TypeError);

  const terminal = { ...planned, status: 'won' };
  assert.deepEqual(planRoute(terminal, 'open'), terminal);
});

test('航行结算推进位置、资源和回合，并轮替潮汐天气', () => {
  const planned = planRoute(createInitialState(), 'channel');
  const next = advanceTurn(planned);
  assert.equal(next.status, 'playing');
  assert.equal(next.turn, 1);
  assert.equal(next.position, 2);
  assert.equal(next.fuel, 7);
  assert.equal(next.hull, 3);
  assert.equal(next.tide, 'high');
  assert.equal(next.weather, 'crosswind');
  assert.equal(next.route, null);
  assert.equal(next.score, 2 * 100 + 3 * 25 + 7 * 5);
  assert.equal(planned.position, 0);

  const second = advanceTurn(planRoute(next, 'channel'));
  assert.equal(second.turn, 2);
  assert.equal(second.position, 4);
  assert.equal(second.tide, 'falling');
  assert.equal(second.weather, 'squall');
  assert.equal(second.hull, 2);
});

test('浅滩按水位与天气结算，外海在退潮时不增加航程', () => {
  const shoal = advanceTurn(planRoute(createInitialState(), 'shoal'));
  assert.equal(shoal.position, 2);
  assert.equal(shoal.fuel, 8);
  assert.equal(shoal.hull, 3);

  const fallingOpen = {
    ...createInitialState(), status: 'playing', turn: 2,
    position: 1, tide: 'falling', weather: 'clear', route: 'open'
  };
  const result = advanceTurn(fallingOpen);
  assert.equal(result.position, 2);
  assert.equal(result.fuel, 6);
  assert.equal(result.turn, 3);
});

test('低潮主航道额外耗油；船体损耗至零时失败且资源不为负', () => {
  const lowChannel = {
    ...createInitialState(), status: 'playing', turn: 3,
    tide: 'low', weather: 'clear', route: 'channel'
  };
  const lowResult = advanceTurn(lowChannel);
  assert.equal(lowResult.fuel, 6);
  assert.equal(lowResult.position, 1);
  assert.equal(lowResult.tide, 'rising');
  assert.equal(lowResult.weather, 'clear');

  const hullFailure = {
    ...createInitialState(), status: 'playing', turn: 2,
    hull: 1, tide: 'falling', weather: 'squall', route: 'channel'
  };
  const failed = advanceTurn(hullFailure);
  assert.equal(failed.status, 'lost');
  assert.equal(failed.hull, 0);
  assert.equal(failed.fuel, 7);
  assert.equal(failed.position, 1);
});

test('燃料耗尽时失败；到达终点优先判为胜利', () => {
  const fuelFailure = {
    ...createInitialState(), status: 'playing', fuel: 1,
    tide: 'rising', weather: 'crosswind', route: 'open'
  };
  const failed = advanceTurn(fuelFailure);
  assert.equal(failed.status, 'lost');
  assert.equal(failed.fuel, 0);
  assert.equal(failed.position, 1);

  const finalPassage = {
    ...createInitialState(), status: 'playing', position: 5, fuel: 1,
    tide: 'rising', weather: 'clear', route: 'channel'
  };
  const won = advanceTurn(finalPassage);
  assert.equal(won.status, 'won');
  assert.equal(won.position, 6);
  assert.equal(won.fuel, 0);
  assert.match(won.message, /抵达灯塔港/);
});

test('连续规划可抵达灯塔港并获胜', () => {
  let state = createInitialState();
  for (let i = 0; i < 4; i++) {
    state = advanceTurn(planRoute(state, 'channel'));
  }
  assert.equal(state.status, 'won');
  assert.equal(state.position, 6);
  assert.equal(state.turn, 4);
  assert.ok(state.fuel > 0);
});

test('ready、未规划状态及终局状态推进均不结算；终局不可规划或继续推进', () => {
  const initial = createInitialState();
  assert.deepEqual(advanceTurn(initial), initial);
  const unplanned = { ...initial, status: 'playing' };
  assert.deepEqual(advanceTurn(unplanned), unplanned);

  for (const status of ['won', 'lost']) {
    const terminal = {
      ...initial, status, turn: 4, position: 6, route: null,
      message: `终局：${status}`
    };
    assert.deepEqual(advanceTurn(terminal), terminal);
    assert.deepEqual(planRoute(terminal, 'channel'), terminal);
  }
});

