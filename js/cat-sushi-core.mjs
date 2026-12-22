// 猫咪寿司店的纯规则模块：不访问浏览器 API，不依赖外部服务。
export const RULES = Object.freeze({
  businessDuration: 90,
  initialSatisfaction: 100,
  correctOrderIncome: 10,
  wrongDeliveryPenalty: 10,
  customerTimeoutPenalty: 15,
  minimumSatisfaction: 0,
  maximumSatisfaction: 100
});

export const GAME_STATES = Object.freeze({
  READY: 'ready',
  RUNNING: 'running',
  PAUSED: 'paused',
  FINISHED: 'finished'
});

// 食材顺序即制作顺序。使用独立数组，供页面直接展示及逐步制作。
export const RECIPES = Object.freeze({
  salmonNigiri: Object.freeze({
    id: 'salmonNigiri',
    name: '三文鱼握寿司',
    ingredients: Object.freeze(['rice', 'salmon']),
    income: 10
  }),
  cucumberRoll: Object.freeze({
    id: 'cucumberRoll',
    name: '黄瓜卷',
    ingredients: Object.freeze(['seaweed', 'rice', 'cucumber']),
    income: 12
  }),
  tunaRoll: Object.freeze({
    id: 'tunaRoll',
    name: '金枪鱼卷',
    ingredients: Object.freeze(['seaweed', 'rice', 'tuna']),
    income: 15
  })
});

const validRecipe = id => typeof id === 'string' &&
  Object.prototype.hasOwnProperty.call(RECIPES, id);
const validIngredients = ingredients => Array.isArray(ingredients) &&
  ingredients.every(item => typeof item === 'string' && item.length > 0);
const clampSatisfaction = value => Math.max(
  RULES.minimumSatisfaction,
  Math.min(RULES.maximumSatisfaction, value)
);

/** 创建新营业状态；可重复调用以重新开始一局。 */
export function createInitialState() {
  return {
    status: GAME_STATES.READY,
    timeRemaining: RULES.businessDuration,
    income: 0,
    ordersCompleted: 0,
    satisfaction: RULES.initialSatisfaction,
    finishedReason: null,
    lastResult: null
  };
}

/** 从准备状态开始营业。 */
export function startBusiness(state) {
  if (!state || state.status !== GAME_STATES.READY) {
    return { ok: false, reason: 'business-not-ready', state };
  }
  return { ok: true, state: { ...state, status: GAME_STATES.RUNNING } };
}

/** 暂停正在进行的营业。 */
export function pauseBusiness(state) {
  if (!state || state.status !== GAME_STATES.RUNNING) {
    return { ok: false, reason: 'business-not-running', state };
  }
  return { ok: true, state: { ...state, status: GAME_STATES.PAUSED } };
}

/** 继续已暂停的营业。 */
export function resumeBusiness(state) {
  if (!state || state.status !== GAME_STATES.PAUSED) {
    return { ok: false, reason: 'business-not-paused', state };
  }
  return { ok: true, state: { ...state, status: GAME_STATES.RUNNING } };
}

/** 按给定秒数推进营业时间；非正数或非有限数不改变状态。 */
export function tickBusiness(state, seconds = 1) {
  if (!state || state.status !== GAME_STATES.RUNNING) {
    return { ok: false, reason: 'business-not-running', state };
  }
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return { ok: false, reason: 'invalid-duration', state };
  }
  const timeRemaining = Math.max(0, state.timeRemaining - seconds);
  const finished = timeRemaining === 0;
  const next = {
    ...state,
    timeRemaining,
    status: finished ? GAME_STATES.FINISHED : GAME_STATES.RUNNING,
    finishedReason: finished ? 'time-up' : state.finishedReason
  };
  if (finished) next.lastResult = calculateEvaluation(next);
  return { ok: true, state: next, finished };
}

/** 比较制作食材与配方：必须数量相同且顺序完全一致。 */
export function matchesOrder(recipeId, ingredients) {
  if (!validRecipe(recipeId) || !validIngredients(ingredients)) return false;
  const expected = RECIPES[recipeId].ingredients;
  return ingredients.length === expected.length &&
    ingredients.every((ingredient, index) => ingredient === expected[index]);
}

/**
 * 交付订单。order 形如 { id, recipeId, ingredients, status }；ingredients
 * 省略时采用所选食谱的标准顺序。错误交付扣满意度但不消耗订单，允许重做。
 */
export function deliverOrder(state, order) {
  if (!state || state.status !== GAME_STATES.RUNNING) {
    return { ok: false, reason: 'business-not-running', state };
  }
  if (!order || typeof order !== 'object' || !validRecipe(order.recipeId)) {
    return { ok: false, reason: 'invalid-order', state };
  }
  if (order.status === 'completed' || order.status === 'expired') {
    return { ok: false, reason: 'order-already-closed', state };
  }
  const ingredients = order.ingredients === undefined
    ? RECIPES[order.recipeId].ingredients
    : order.ingredients;
  if (!validIngredients(ingredients)) {
    return { ok: false, reason: 'invalid-ingredients', state };
  }
  if (!matchesOrder(order.recipeId, ingredients)) {
    const next = {
      ...state,
      satisfaction: clampSatisfaction(state.satisfaction - RULES.wrongDeliveryPenalty)
    };
    return {
      ok: true,
      correct: false,
      penalty: RULES.wrongDeliveryPenalty,
      state: next,
      order: { ...order, ingredients: [...ingredients] }
    };
  }
  const income = RECIPES[order.recipeId].income;
  const next = {
    ...state,
    income: state.income + income,
    ordersCompleted: state.ordersCompleted + 1
  };
  return {
    ok: true,
    correct: true,
    income,
    state: next,
    order: { ...order, ingredients: [...ingredients], status: 'completed' }
  };
}

/** 顾客等待超时：每个订单最多结算一次。 */
export function customerTimedOut(state, order) {
  if (!state || state.status !== GAME_STATES.RUNNING) {
    return { ok: false, reason: 'business-not-running', state };
  }
  if (!order || typeof order !== 'object') {
    return { ok: false, reason: 'invalid-order', state };
  }
  if (order.status === 'completed' || order.status === 'expired') {
    return { ok: false, reason: 'order-already-closed', state };
  }
  return {
    ok: true,
    penalty: RULES.customerTimeoutPenalty,
    state: {
      ...state,
      satisfaction: clampSatisfaction(state.satisfaction - RULES.customerTimeoutPenalty)
    },
    order: { ...order, status: 'expired' }
  };
}

/** 将营业结果映射为明确评价，并附带结算数据。 */
export function calculateEvaluation(state) {
  const income = typeof state?.income === 'number' && Number.isFinite(state.income)
    ? state.income : 0;
  const ordersCompleted = typeof state?.ordersCompleted === 'number' &&
    Number.isFinite(state.ordersCompleted) ? state.ordersCompleted : 0;
  const satisfaction = typeof state?.satisfaction === 'number' &&
    Number.isFinite(state.satisfaction) ? clampSatisfaction(state.satisfaction) : 0;
  const rating = satisfaction >= 80 ? '人气小店' :
    satisfaction >= 50 ? '温馨营业' : '需要加油';
  return { income, ordersCompleted, satisfaction, rating };
}

export default Object.freeze({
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
});
