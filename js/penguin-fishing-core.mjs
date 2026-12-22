// 企鹅钓鱼：纯规则模块，不依赖 DOM、计时器或浏览器 API。
// 时间以毫秒表示；目标 x、y 使用 0..1 归一化坐标。

export const GAME_STATES = Object.freeze({
  READY: 'ready',
  RUNNING: 'running',
  PAUSED: 'paused',
  GAME_OVER: 'gameover'
});

export const TARGET_TYPES = Object.freeze({
  FISH: 'fish',
  TRASH: 'trash'
});

export const RULES = Object.freeze({
  durationSeconds: 60,
  hookX: 0.5,
  hookY: 0.58,
  hookRange: 0.105,
  maximumDeltaSeconds: 1,
  fishCatchScore: 10,
  trashPenalty: 8,
  initialHighScore: 0
});

// 鱼种分值、游速及外观标识可由页面直接用于绘制。
export const FISH_TYPES = Object.freeze([
  Object.freeze({ id: 'clownfish', name: '小丑鱼', points: 10, speed: 0.075, emoji: '🐠' }),
  Object.freeze({ id: 'bluefish', name: '蓝鳍鱼', points: 20, speed: 0.105, emoji: '🐟' }),
  Object.freeze({ id: 'pufferfish', name: '河豚', points: 30, speed: 0.06, emoji: '🐡' })
]);

const TARGET_COUNT = 6;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value);

function validateClock(now) {
  if (!isFiniteNumber(now) || now < 0) {
    throw new RangeError('now must be a finite non-negative timestamp in milliseconds');
  }
}

function validateRandom(random) {
  if (typeof random !== 'function') throw new TypeError('random must be a function');
}

function randomValue(random) {
  const value = random();
  if (!isFiniteNumber(value) || value < 0 || value >= 1) {
    throw new RangeError('random must return a number in the range [0, 1)');
  }
  return value;
}

function makeTarget(id, random) {
  const trash = randomValue(random) < 0.16;
  const fish = FISH_TYPES[Math.floor(randomValue(random) * FISH_TYPES.length)];
  const direction = randomValue(random) < 0.5 ? 1 : -1;
  const x = 0.08 + randomValue(random) * 0.84;
  const y = 0.69 + randomValue(random) * 0.25;
  return trash
    ? { id, type: TARGET_TYPES.TRASH, name: '海洋垃圾', points: -RULES.trashPenalty,
        emoji: '🗑️', x, y, direction, speed: 0.045 + randomValue(random) * 0.025 }
    : { id, type: TARGET_TYPES.FISH, fishId: fish.id, name: fish.name, points: fish.points,
        emoji: fish.emoji, x, y, direction, speed: fish.speed };
}

function makeTargets(random, firstId = 0) {
  return Array.from({ length: TARGET_COUNT }, (_, index) => makeTarget(firstId + index, random));
}

/** 创建待开始状态。可注入随机数源及初始最高纪录，方便确定性测试。 */
export function createInitialState(options = {}) {
  const { random = Math.random, highScore = RULES.initialHighScore } = options;
  validateRandom(random);
  if (!isFiniteNumber(highScore) || highScore < 0) {
    throw new RangeError('highScore must be a finite non-negative number');
  }
  return {
    status: GAME_STATES.READY,
    score: 0,
    fishCaught: 0,
    elapsedSeconds: 0,
    timeRemaining: RULES.durationSeconds,
    highScore,
    targets: makeTargets(random),
    nextTargetId: TARGET_COUNT,
    lastUpdatedAt: null,
    finishedAt: null
  };
}

function copyState(state) {
  return { ...state, targets: state.targets.map(target => ({ ...target })) };
}

function validateState(state) {
  if (!state || !Object.values(GAME_STATES).includes(state.status) ||
      !Array.isArray(state.targets) || !isFiniteNumber(state.score) ||
      !isFiniteNumber(state.fishCaught) || !isFiniteNumber(state.elapsedSeconds) ||
      !isFiniteNumber(state.timeRemaining) || !isFiniteNumber(state.highScore)) {
    throw new TypeError('state is not a valid penguin fishing game state');
  }
}

/** 从准备状态开始；now 和 random 可注入以实现可重复测试。 */
export function startGame(state, now = 0, random = Math.random) {
  validateState(state);
  validateClock(now);
  validateRandom(random);
  if (state.status !== GAME_STATES.READY) return copyState(state);
  return { ...copyState(state), status: GAME_STATES.RUNNING, lastUpdatedAt: now };
}

function advance(state, now, random) {
  validateState(state);
  validateClock(now);
  validateRandom(random);
  if (state.status !== GAME_STATES.RUNNING) return copyState(state);

  // 时钟倒退不产生负时间；长时间后台挂起时仍按真实经过时间结算局时，
  // 但目标单次最多移动一秒，避免标签页恢复时目标瞬间穿越整个水域。
  const previous = state.lastUpdatedAt === null ? now : state.lastUpdatedAt;
  const deltaSeconds = Math.max(0, (now - previous) / 1000);
  const elapsedSeconds = Math.min(RULES.durationSeconds,
    state.elapsedSeconds + deltaSeconds);
  const timeRemaining = Math.max(0, RULES.durationSeconds - elapsedSeconds);
  const movementSeconds = Math.min(deltaSeconds, RULES.maximumDeltaSeconds);
  let targets = state.targets.map(target => {
    const x = target.x + target.direction * target.speed * movementSeconds;
    if (x < 0.04) return { ...target, x: 0.04, direction: 1 };
    if (x > 0.96) return { ...target, x: 0.96, direction: -1 };
    return { ...target, x };
  });
  const finished = timeRemaining <= 0;
  const score = state.score;
  const highScore = Math.max(state.highScore, score);
  return {
    ...state,
    targets,
    elapsedSeconds,
    timeRemaining,
    highScore,
    status: finished ? GAME_STATES.GAME_OVER : GAME_STATES.RUNNING,
    lastUpdatedAt: now,
    finishedAt: finished ? now : null
  };
}

/** 推进游戏时间及目标位置；暂停或结束状态不会推进。 */
export function updateGame(state, now, random = Math.random) {
  return advance(state, now, random);
}

/** 暂停时先结算截至暂停时刻的时间，然后冻结计时和目标。 */
export function pauseGame(state, now, random = Math.random) {
  validateState(state);
  if (state.status !== GAME_STATES.RUNNING) return copyState(state);
  const advanced = advance(state, now, random);
  if (advanced.status !== GAME_STATES.RUNNING) return advanced;
  return { ...advanced, status: GAME_STATES.PAUSED };
}

/** 恢复时重设时间基准，暂停期间不计入局时或目标移动。 */
export function resumeGame(state, now) {
  validateState(state);
  validateClock(now);
  if (state.status !== GAME_STATES.PAUSED) return copyState(state);
  return { ...copyState(state), status: GAME_STATES.RUNNING, lastUpdatedAt: now };
}

/** 重新开始一局并清空本局统计；保留最高纪录。 */
export function restartGame(state, options = {}) {
  validateState(state);
  return createInitialState({ ...options, highScore: state.highScore });
}

/**
 * 收竿：先按 now 更新局时，再检查钓钩范围内最近的目标。
 * 命中鱼加该鱼分值并增加鱼获；命中垃圾扣分但不增加鱼获。
 * 没有目标进入范围时不改变分数。返回 nextState、hitTarget 和 caught。
 */
export function reelIn(state, now, random = Math.random) {
  const nextState = advance(state, now, random);
  if (nextState.status !== GAME_STATES.RUNNING) {
    return { state: nextState, nextState, hitTarget: null, caught: false };
  }

  let nearestIndex = -1;
  let nearestDistance = Infinity;
  nextState.targets.forEach((target, index) => {
    const distance = Math.hypot(target.x - RULES.hookX, target.y - RULES.hookY);
    if (distance <= RULES.hookRange && distance < nearestDistance) {
      nearestDistance = distance;
      nearestIndex = index;
    }
  });
  if (nearestIndex < 0) {
    return { state: nextState, nextState, hitTarget: null, caught: false };
  }

  const hitTarget = nextState.targets[nearestIndex];
  const remainingTargets = nextState.targets.filter((_, index) => index !== nearestIndex);
  remainingTargets.push(makeTarget(nextState.nextTargetId, random));
  const score = nextState.score + hitTarget.points;
  const highScore = Math.max(nextState.highScore, score);
  const result = {
    ...nextState,
    targets: remainingTargets,
    nextTargetId: nextState.nextTargetId + 1,
    score,
    fishCaught: nextState.fishCaught + (hitTarget.type === TARGET_TYPES.FISH ? 1 : 0),
    highScore
  };
  return { state: result, nextState: result, hitTarget: { ...hitTarget },
    caught: hitTarget.type === TARGET_TYPES.FISH };
}

/** 根据当前分数及既有纪录计算新的最高纪录。 */
export function calculateHighScore(score, previousHighScore = 0) {
  if (!isFiniteNumber(score) || !isFiniteNumber(previousHighScore)) {
    throw new TypeError('score and previousHighScore must be finite numbers');
  }
  return Math.max(0, score, previousHighScore);
}

export default Object.freeze({
  GAME_STATES,
  TARGET_TYPES,
  FISH_TYPES,
  RULES,
  createInitialState,
  startGame,
  updateGame,
  pauseGame,
  resumeGame,
  restartGame,
  reelIn,
  calculateHighScore
});
