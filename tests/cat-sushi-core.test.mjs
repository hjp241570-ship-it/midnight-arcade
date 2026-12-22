// 运行方式：node --test tests/cat-sushi-core.test.mjs
// 仅测试猫咪寿司店纯规则模块，不依赖浏览器或第三方服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RULES,
  RECIPES,
  GAME_STATES,
  createInitialState,
  startBusiness,
  pauseBusiness,
  resumeBusiness,
  tickBusiness,
  matchesOrder,
  deliverOrder,
  customerTimedOut,
  calculateEvaluation
} from '../js/cat-sushi-core.mjs';

function runningState() {
  const result = startBusiness(createInitialState());
  assert.equal(result.ok, true);
  return result.state;
}

test('全部寿司配方均按正确食材和顺序匹配', () => {
  for (const recipe of Object.values(RECIPES)) {
    assert.equal(matchesOrder(recipe.id, [...recipe.ingredients]), true, recipe.name);
    assert.equal(matchesOrder(recipe.id, [...recipe.ingredients].reverse()),
      recipe.ingredients.length === 1, `${recipe.name} 不应接受错误顺序`);
    assert.equal(matchesOrder(recipe.id, [...recipe.ingredients, 'extra']), false);
    assert.equal(matchesOrder(recipe.id, recipe.ingredients.slice(1)), false);
  }
  assert.equal(Object.keys(RECIPES).length >= 3, true);
});

test('配方食材顺序错误不算完成订单并扣满意度', () => {
  const state = runningState();
  const recipe = RECIPES.cucumberRoll;
  const result = deliverOrder(state, {
    id: 'order-1',
    recipeId: recipe.id,
    ingredients: ['rice', 'seaweed', 'cucumber']
  });

  assert.equal(result.ok, true);
  assert.equal(result.correct, false);
  assert.equal(result.state.income, 0);
  assert.equal(result.state.ordersCompleted, 0);
  assert.equal(result.state.satisfaction,
    state.satisfaction - RULES.wrongDeliveryPenalty);
  assert.equal(result.order.status, undefined, '错误交付不应关闭订单');
});

test('正确完成每种寿司订单时按配方收入累加并增加完成数', () => {
  let state = runningState();
  let expectedIncome = 0;
  let expectedOrders = 0;

  for (const recipe of Object.values(RECIPES)) {
    const result = deliverOrder(state, {
      id: `order-${recipe.id}`,
      recipeId: recipe.id,
      ingredients: [...recipe.ingredients]
    });
    assert.equal(result.ok, true);
    assert.equal(result.correct, true);
    assert.equal(result.income, recipe.income);
    assert.equal(result.order.status, 'completed');
    expectedIncome += recipe.income;
    expectedOrders += 1;
    state = result.state;
    assert.equal(state.income, expectedIncome);
    assert.equal(state.ordersCompleted, expectedOrders);
  }
});

test('错误交付及顾客超时扣除满意度，并将满意度限制在零以上', () => {
  let state = runningState();
  const wrong = deliverOrder(state, {
    recipeId: 'salmonNigiri',
    ingredients: ['salmon', 'rice']
  });
  assert.equal(wrong.ok, true);
  assert.equal(wrong.state.satisfaction,
    RULES.initialSatisfaction - RULES.wrongDeliveryPenalty);

  const timeout = customerTimedOut(wrong.state, { id: 'late-customer' });
  assert.equal(timeout.ok, true);
  assert.equal(timeout.penalty, RULES.customerTimeoutPenalty);
  assert.equal(timeout.state.satisfaction,
    RULES.initialSatisfaction - RULES.wrongDeliveryPenalty - RULES.customerTimeoutPenalty);
  assert.equal(timeout.order.status, 'expired');

  let depleted = { ...runningState(), satisfaction: 5 };
  const expired = customerTimedOut(depleted, { id: 'last-customer' });
  assert.equal(expired.state.satisfaction, 0);
});

test('营业计时在 90 秒归零时结束并生成收入、订单数和评价', () => {
  assert.equal(RULES.businessDuration, 90);
  let state = runningState();
  const order = deliverOrder(state, {
    id: 'order-1', recipeId: 'tunaRoll', ingredients: [...RECIPES.tunaRoll.ingredients]
  });
  state = order.state;
  const tick = tickBusiness(state, RULES.businessDuration);

  assert.equal(tick.ok, true);
  assert.equal(tick.finished, true);
  assert.equal(tick.state.status, GAME_STATES.FINISHED);
  assert.equal(tick.state.timeRemaining, 0);
  assert.equal(tick.state.finishedReason, 'time-up');
  assert.deepEqual(tick.state.lastResult, {
    income: RECIPES.tunaRoll.income,
    ordersCompleted: 1,
    satisfaction: RULES.initialSatisfaction,
    rating: '人气小店'
  });
  assert.deepEqual(calculateEvaluation(tick.state), tick.state.lastResult);
});

test('评价会根据满意度等级变化并保留结算指标', () => {
  assert.deepEqual(calculateEvaluation({ income: 20, ordersCompleted: 2, satisfaction: 80 }), {
    income: 20, ordersCompleted: 2, satisfaction: 80, rating: '人气小店'
  });
  assert.equal(calculateEvaluation({ satisfaction: 50 }).rating, '温馨营业');
  assert.equal(calculateEvaluation({ satisfaction: 49 }).rating, '需要加油');
});

test('开始、暂停、继续及重新创建状态遵守营业状态边界', () => {
  const initial = createInitialState();
  assert.equal(initial.status, GAME_STATES.READY);
  assert.equal(initial.timeRemaining, 90);
  const started = startBusiness(initial);
  assert.equal(started.state.status, GAME_STATES.RUNNING);
  assert.equal(startBusiness(started.state).ok, false);
  const paused = pauseBusiness(started.state);
  assert.equal(paused.state.status, GAME_STATES.PAUSED);
  assert.equal(tickBusiness(paused.state, 1).ok, false);
  const resumed = resumeBusiness(paused.state);
  assert.equal(resumed.state.status, GAME_STATES.RUNNING);
  assert.deepEqual(createInitialState(), initial);
});

test('无效输入、未营业操作和重复结算不会修改原状态', () => {
  const initial = createInitialState();
  assert.equal(matchesOrder('unknown', ['rice']), false);
  assert.equal(matchesOrder('salmonNigiri', 'rice'), false);
  assert.equal(matchesOrder('salmonNigiri', [null]), false);
  assert.equal(deliverOrder(initial, { recipeId: 'salmonNigiri' }).ok, false);
  assert.equal(customerTimedOut(initial, {}).ok, false);
  assert.equal(tickBusiness(initial, 1).ok, false);
  assert.equal(initial.status, GAME_STATES.READY);

  const state = runningState();
  for (const seconds of [0, -1, NaN, Infinity, '1', null]) {
    const result = tickBusiness(state, seconds);
    assert.equal(result.ok, false, `应拒绝时长 ${String(seconds)}`);
    assert.equal(result.reason, 'invalid-duration');
    assert.equal(result.state, state);
  }
  assert.equal(deliverOrder(state, null).ok, false);
  assert.equal(deliverOrder(state, { recipeId: 'unknown' }).ok, false);
  assert.equal(deliverOrder(state, {
    recipeId: 'salmonNigiri', ingredients: 'rice'
  }).ok, false);
  assert.equal(customerTimedOut(state, null).ok, false);

  const completed = deliverOrder(state, {
    recipeId: 'salmonNigiri', ingredients: [...RECIPES.salmonNigiri.ingredients]
  });
  const duplicate = deliverOrder(completed.state, {
    recipeId: 'salmonNigiri', ingredients: [...RECIPES.salmonNigiri.ingredients], status: 'completed'
  });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'order-already-closed');
});
