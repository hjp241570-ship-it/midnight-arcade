// 恐龙快递员：纯 ES module 游戏规则，不访问 DOM、计时器或随机数。
// 游戏区域采用逻辑像素：宽 1000、高 400；地面 y=320，恐龙固定在 x=150。

export const GAME_STATES = Object.freeze({
  READY: 'ready',
  RUNNING: 'running',
  PAUSED: 'paused',
  FINISHED: 'finished'
});

export const RULES = Object.freeze({
  width: 1000,
  height: 400,
  groundY: 320,
  playerX: 150,
  playerWidth: 54,
  playerHeight: 58,
  jumpVelocity: 570,
  gravity: 1500,
  worldSpeed: 250,
  targetDistance: 3000,
  maximumDeltaSeconds: 0.1,
  deliveryPoints: 100,
  collisionPenalty: 75,
  distancePointsPerUnit: 0.1
});

// 类型使用不同尺寸和外形标签，供渲染层画出可区分的图形。
export const OBSTACLE_TYPES = Object.freeze({
  stump: Object.freeze({ width: 48, height: 42, shape: 'stump' }),
  rock: Object.freeze({ width: 54, height: 36, shape: 'rock' }),
  pterodactyl: Object.freeze({ width: 76, height: 44, shape: 'pterodactyl' })
});

const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function validateState(state) {
  if (!state || !Object.values(GAME_STATES).includes(state.status) ||
      !finite(state.distance) || state.distance < 0 || !finite(state.playerY) ||
      !finite(state.playerVelocityY) || !finite(state.delivered) || state.delivered < 0 ||
      !finite(state.collisions) || state.collisions < 0 || !Array.isArray(state.obstacles) ||
      !Array.isArray(state.parcels)) {
    throw new TypeError('state is not a valid dinosaur delivery game state');
  }
}

/** 创建一局待开始游戏；distanceTarget 可用于短关卡或测试。 */
export function createInitialState(options = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('options must be an object');
  const distanceTarget = options.distanceTarget === undefined
    ? RULES.targetDistance : options.distanceTarget;
  if (!finite(distanceTarget) || distanceTarget <= 0) {
    throw new RangeError('distanceTarget must be a positive finite number');
  }
  return {
    status: GAME_STATES.READY,
    distance: 0,
    distanceTarget,
    playerY: RULES.groundY - RULES.playerHeight,
    playerVelocityY: 0,
    delivered: 0,
    collisions: 0,
    obstacles: [],
    parcels: [],
    score: 0
  };
}

/** 生成可加入状态的障碍实例。x 为逻辑像素坐标，地面障碍自动贴地。 */
export function createObstacle(type, x, options = {}) {
  const definition = OBSTACLE_TYPES[type];
  if (!definition) throw new RangeError('unknown obstacle type');
  if (!finite(x)) throw new TypeError('obstacle x must be finite');
  if (!options || typeof options !== 'object') throw new TypeError('options must be an object');
  const y = options.y === undefined
    ? (type === 'pterodactyl' ? RULES.groundY - 112 : RULES.groundY - definition.height)
    : options.y;
  if (!finite(y)) throw new TypeError('obstacle y must be finite');
  return { type, x, y, width: definition.width, height: definition.height, hit: false };
}

/** 创建可收集包裹；包裹碰撞框为 30×26。 */
export function createParcel(x, y = RULES.groundY - 92) {
  if (!finite(x) || !finite(y)) throw new TypeError('parcel coordinates must be finite');
  return { x, y, width: 30, height: 26, collected: false };
}

/** 从待开始或暂停状态开始/继续。 */
export function startGame(state) {
  validateState(state);
  if (state.status !== GAME_STATES.READY && state.status !== GAME_STATES.PAUSED) return state;
  return { ...state, obstacles: state.obstacles.map(item => ({ ...item })),
    parcels: state.parcels.map(item => ({ ...item })), status: GAME_STATES.RUNNING };
}

/** 暂停运行中的游戏；其它状态原样返回。 */
export function pauseGame(state) {
  validateState(state);
  return state.status === GAME_STATES.RUNNING
    ? { ...state, status: GAME_STATES.PAUSED } : state;
}

/** 返回全新待开始状态，可保留原关卡目标距离。 */
export function restartGame(state) {
  validateState(state);
  return createInitialState({ distanceTarget: state.distanceTarget });
}

/**
 * 触发一次跳跃。只在运行中且恐龙落地时成功；空中重复输入不会二段跳。
 * 返回新状态，不修改输入状态。
 */
export function jump(state) {
  validateState(state);
  if (state.status !== GAME_STATES.RUNNING ||
      state.playerY < RULES.groundY - RULES.playerHeight - 0.5 || state.playerVelocityY !== 0) {
    return state;
  }
  return { ...state, playerY: state.playerY - 0.01, playerVelocityY: -RULES.jumpVelocity };
}

function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x &&
    a.y < b.y + b.height && a.y + a.height > b.y;
}

/**
 * 以秒更新游戏。input.jump 为 true 时触发跳跃；dt 会限制在安全范围内。
 * 返回新状态；每个障碍最多计一次碰撞，包裹最多收集一次。
 */
export function updateGame(state, input = {}, deltaSeconds = 0) {
  validateState(state);
  if (!input || typeof input !== 'object' || !finite(deltaSeconds) || deltaSeconds < 0) {
    throw new TypeError('input must be an object and deltaSeconds must be non-negative');
  }
  if (state.status !== GAME_STATES.RUNNING || deltaSeconds === 0) return state;
  const dt = Math.min(deltaSeconds, RULES.maximumDeltaSeconds);
  let next = state;
  if (input.jump) next = jump(state);

  const distance = Math.min(next.distanceTarget, next.distance + RULES.worldSpeed * dt);
  let playerY = next.playerY;
  let velocityY = next.playerVelocityY;
  if (velocityY !== 0 || playerY < RULES.groundY - RULES.playerHeight) {
    velocityY += RULES.gravity * dt;
    playerY += velocityY * dt;
    const floor = RULES.groundY - RULES.playerHeight;
    if (playerY >= floor) {
      playerY = floor;
      velocityY = 0;
    }
  }

  const player = { x: RULES.playerX, y: playerY,
    width: RULES.playerWidth, height: RULES.playerHeight };
  let collisions = next.collisions;
  const obstacles = next.obstacles.map(obstacle => {
    const moved = { ...obstacle, x: obstacle.x - RULES.worldSpeed * dt };
    if (!moved.hit && overlaps(player, moved)) {
      moved.hit = true;
      collisions++;
    }
    return moved;
  }).filter(obstacle => obstacle.x + obstacle.width > 0);

  let delivered = next.delivered;
  const parcels = next.parcels.map(parcel => {
    const moved = { ...parcel, x: parcel.x - RULES.worldSpeed * dt };
    if (!moved.collected && overlaps(player, moved)) {
      moved.collected = true;
      delivered++;
    }
    return moved;
  }).filter(parcel => !parcel.collected && parcel.x + parcel.width > 0);

  const finished = distance >= next.distanceTarget;
  const result = { ...next, status: finished ? GAME_STATES.FINISHED : GAME_STATES.RUNNING,
    distance, playerY, playerVelocityY: velocityY, obstacles, parcels,
    delivered, collisions };
  result.score = calculateScore(result);
  return result;
}

/** 确定性评分：距离分 + 每件送达包裹 100 分 - 每次碰撞 75 分，最低为零。 */
export function calculateScore(state) {
  if (!state || !finite(state.distance) || !finite(state.delivered) || !finite(state.collisions)) {
    throw new TypeError('score state must contain finite distance, delivered, and collisions');
  }
  return Math.max(0, Math.floor(state.distance * RULES.distancePointsPerUnit) +
    state.delivered * RULES.deliveryPoints - state.collisions * RULES.collisionPenalty);
}

/** 进度为 0..1；可在页面层格式化为百分比。 */
export function getProgress(state) {
  validateState(state);
  return clamp(state.distance / state.distanceTarget, 0, 1);
}

/** 完成本局后提供可展示的交付、碰撞、距离与最终评分。 */
export function getResult(state) {
  validateState(state);
  if (state.status !== GAME_STATES.FINISHED) return null;
  return { delivered: state.delivered, collisions: state.collisions,
    distance: state.distance, score: calculateScore(state) };
}

export default Object.freeze({
  createInitialState, createObstacle, createParcel, startGame, pauseGame,
  restartGame, jump, updateGame, calculateScore, getProgress, getResult,
  GAME_STATES, OBSTACLE_TYPES, RULES
});
