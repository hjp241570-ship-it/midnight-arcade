// 轨道折光：纯 ES module 游戏规则，不访问 DOM，也不依赖外部模块。
// 网格坐标从左上角 (0, 0) 开始；方向为 up/right/down/left。
// 镜片 orientation 为 '/' 或 '\\'。rotateMirror 返回新关卡，不修改传入数据。

const LEVELS = [
  {
    width: 5,
    height: 5,
    mirrors: [{ x: 2, y: 2, orientation: '/' }],
    source: { x: 0, y: 2, direction: 'right' },
    receiver: { x: 2, y: 4 }
  },
  {
    width: 6,
    height: 6,
    mirrors: [
      { x: 2, y: 2, orientation: '/' },
      { x: 2, y: 4, orientation: '\\' }
    ],
    source: { x: 0, y: 2, direction: 'right' },
    receiver: { x: 0, y: 4 }
  },
  {
    width: 7,
    height: 7,
    mirrors: [
      { x: 2, y: 5, orientation: '/' },
      { x: 2, y: 2, orientation: '\\' },
      { x: 5, y: 2, orientation: '/' }
    ],
    source: { x: 0, y: 5, direction: 'right' },
    receiver: { x: 5, y: 5 }
  }
];

const DIRECTIONS = Object.freeze({
  up: Object.freeze({ x: 0, y: -1 }),
  right: Object.freeze({ x: 1, y: 0 }),
  down: Object.freeze({ x: 0, y: 1 }),
  left: Object.freeze({ x: -1, y: 0 })
});

function copyLevel(level) {
  return {
    width: level.width,
    height: level.height,
    mirrors: level.mirrors.map(mirror => ({ ...mirror })),
    source: { ...level.source },
    receiver: { ...level.receiver }
  };
}

/** 返回关卡总数。 */
export function getLevelCount() {
  return LEVELS.length;
}

/**
 * 创建指定序号的关卡副本，序号从 0 开始。
 * 每次调用都会返回全新的关卡、镜片、光源及接收器对象。
 */
export function createLevel(levelIndex) {
  if (!Number.isInteger(levelIndex) || levelIndex < 0 || levelIndex >= LEVELS.length) {
    throw new RangeError('levelIndex is outside the available levels');
  }
  return copyLevel(LEVELS[levelIndex]);
}

/**
 * 旋转指定网格位置的镜片，并返回独立关卡副本。
 * 找不到镜片时仍返回副本，不改变原关卡。
 */
export function rotateMirror(level, x, y) {
  if (!level || !Array.isArray(level.mirrors)) {
    throw new TypeError('level must contain a mirrors array');
  }
  const rotated = copyLevel(level);
  const mirror = rotated.mirrors.find(item => item.x === x && item.y === y);
  if (mirror) {
    if (mirror.orientation !== '/' && mirror.orientation !== '\\') {
      throw new TypeError('mirror orientation must be / or \\');
    }
    mirror.orientation = mirror.orientation === '/' ? '\\' : '/';
  }
  return rotated;
}

function reflect(direction, orientation) {
  const vector = DIRECTIONS[direction];
  if (orientation === '/') {
    return vector.x === 0
      ? (vector.y < 0 ? 'right' : 'left')
      : (vector.x > 0 ? 'up' : 'down');
  }
  return vector.x === 0
    ? (vector.y < 0 ? 'left' : 'right')
    : (vector.x > 0 ? 'down' : 'up');
}

/**
 * 沿网格追踪光束，最多移动 maxSteps 格。
 * 返回 path（包含光源起点及每个到达格子的坐标）、到达状态、终止原因及步数。
 * terminatedBy 为 receiver、loop、step-limit 或 out-of-bounds。
 */
export function traceBeam(level, maxSteps) {
  if (!level || !Number.isInteger(level.width) || !Number.isInteger(level.height) ||
      level.width <= 0 || level.height <= 0 || !Array.isArray(level.mirrors) ||
      !level.source || !level.receiver || !DIRECTIONS[level.source.direction] ||
      !Number.isInteger(level.source.x) || !Number.isInteger(level.source.y) ||
      !Number.isInteger(level.receiver.x) || !Number.isInteger(level.receiver.y)) {
    throw new TypeError('level has invalid grid, source, receiver, or mirrors');
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 0) {
    throw new RangeError('maxSteps must be a non-negative integer');
  }

  let x = level.source.x;
  let y = level.source.y;
  let direction = level.source.direction;
  const path = [{ x, y }];
  const seen = new Set();
  let isInitialState = true;
  const inside = (px, py) => px >= 0 && py >= 0 && px < level.width && py < level.height;
  const onReceiver = (px, py) => px === level.receiver.x && py === level.receiver.y;
  let reachedReceiver = inside(x, y) && onReceiver(x, y);
  let terminatedBy = reachedReceiver ? 'receiver' : null;
  let steps = 0;

  while (!terminatedBy) {
    if (!inside(x, y)) {
      terminatedBy = 'out-of-bounds';
      break;
    }

    if (!isInitialState) {
      const stateKey = `${x},${y},${direction}`;
      if (seen.has(stateKey)) {
        terminatedBy = 'loop';
        break;
      }
      seen.add(stateKey);
    }
    isInitialState = false;

    if (steps >= maxSteps) {
      terminatedBy = 'step-limit';
      break;
    }

    const vector = DIRECTIONS[direction];
    x += vector.x;
    y += vector.y;
    steps++;
    path.push({ x, y });

    if (!inside(x, y)) {
      terminatedBy = 'out-of-bounds';
      break;
    }
    if (onReceiver(x, y)) {
      reachedReceiver = true;
      terminatedBy = 'receiver';
      break;
    }

    const mirror = level.mirrors.find(item => item.x === x && item.y === y);
    if (mirror) {
      if (mirror.orientation !== '/' && mirror.orientation !== '\\') {
        throw new TypeError('mirror orientation must be / or \\');
      }
      direction = reflect(direction, mirror.orientation);
    }
  }

  return {
    path,
    reachedReceiver,
    loopDetected: terminatedBy === 'loop',
    stepLimitReached: terminatedBy === 'step-limit',
    terminatedBy,
    steps
  };
}
