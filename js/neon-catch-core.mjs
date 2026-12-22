// 霓虹接球：确定性游戏规则，不依赖 DOM、Canvas、计时器或随机数。
// 坐标使用 0..1 的归一化游戏区域；x 向右、y 向下。

export const GAME_STATES = Object.freeze({
  READY: 'ready',
  RUNNING: 'running',
  PAUSED: 'paused',
  GAME_OVER: 'gameover'
});

export const RULES = Object.freeze({
  initialLives: 3,
  paddleWidth: 0.2,
  paddleY: 0.9,
  paddleSpeed: 0.9,
  ballRadius: 0.025,
  initialBallSpeed: 0.36,
  speedIncreasePerSecond: 0.012,
  maximumBallSpeed: 0.9,
  maximumDeltaSeconds: 1,
  simulationStepSeconds: 1 / 120
});

const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
const finite = value => typeof value === 'number' && Number.isFinite(value);

function makeBall(serveIndex) {
  // 可复现的发球方向：不使用随机全局状态，后续发球交替偏向两侧。
  const horizontalVelocity = serveIndex === 0 ? 0.11 : (serveIndex % 2 ? 0.16 : -0.16);
  return {
    x: 0.5,
    y: 0.08,
    vx: horizontalVelocity,
    vy: Math.sqrt(1 - horizontalVelocity * horizontalVelocity) * RULES.initialBallSpeed
  };
}

/** 创建全新的待开始游戏状态。 */
export function createInitialState() {
  return {
    status: GAME_STATES.READY,
    score: 0,
    lives: RULES.initialLives,
    combo: 0,
    elapsedSeconds: 0,
    difficulty: 1,
    paddleX: 0.5,
    ball: makeBall(0),
    serveIndex: 0
  };
}

/** 按游戏经过时间计算球速倍率；结果可重复且设有上限。 */
export function difficultyAtTime(elapsedSeconds) {
  if (!finite(elapsedSeconds) || elapsedSeconds < 0) {
    throw new RangeError('elapsedSeconds must be a finite non-negative number');
  }
  return Math.min(
    RULES.maximumBallSpeed / RULES.initialBallSpeed,
    1 + elapsedSeconds * RULES.speedIncreasePerSecond
  );
}

/** 开始或继续游戏。只允许待开始和暂停状态开始运行。 */
export function startGame(state) {
  if (!state || (state.status !== GAME_STATES.READY && state.status !== GAME_STATES.PAUSED)) {
    return state;
  }
  return { ...state, ball: { ...state.ball }, status: GAME_STATES.RUNNING };
}

/** 暂停正在进行的游戏；其它状态保持不变。 */
export function pauseGame(state) {
  if (!state || state.status !== GAME_STATES.RUNNING) return state;
  return { ...state, ball: { ...state.ball }, status: GAME_STATES.PAUSED };
}

/** 重新开始时清零得分、连击、时间和生命，并返回待开始状态。 */
export function restartGame() {
  return createInitialState();
}

/**
 * 以确定性小步更新游戏状态。
 * input.direction 为 -1、0、1（或其间有限数值）；input.pointerX 为 0..1
 * 的触控/指针目标位置，可与方向输入同时使用。deltaSeconds 为秒。
 * 非运行状态及零时长更新不推进游戏。输入无效或状态结构错误时抛出 TypeError。
 */
export function updateGame(state, input = {}, deltaSeconds = 0) {
  if (!state || !Object.values(GAME_STATES).includes(state.status) ||
      !state.ball || !finite(state.ball.x) || !finite(state.ball.y) ||
      !finite(state.ball.vx) || !finite(state.ball.vy) || !finite(state.paddleX) ||
      !finite(state.elapsedSeconds) || !finite(state.lives) || !finite(state.score) ||
      !finite(state.combo)) {
    throw new TypeError('state is not a valid neon catch game state');
  }
  if (!input || typeof input !== 'object' ||
      (input.direction !== undefined && !finite(input.direction)) ||
      (input.pointerX !== undefined && !finite(input.pointerX))) {
    throw new TypeError('input must contain finite direction and pointerX values');
  }
  if (!finite(deltaSeconds) || deltaSeconds < 0) {
    throw new RangeError('deltaSeconds must be a finite non-negative number');
  }
  if (state.status !== GAME_STATES.RUNNING || deltaSeconds === 0) {
    return { ...state, ball: { ...state.ball } };
  }

  let remaining = Math.min(deltaSeconds, RULES.maximumDeltaSeconds);
  let elapsedSeconds = state.elapsedSeconds;
  let paddleX = clamp(state.paddleX, RULES.paddleWidth / 2, 1 - RULES.paddleWidth / 2);
  let ball = { ...state.ball };
  let score = state.score;
  let lives = state.lives;
  let combo = state.combo;
  let serveIndex = state.serveIndex;

  while (remaining > 0 && lives > 0) {
    const dt = Math.min(remaining, RULES.simulationStepSeconds);
    remaining -= dt;
    elapsedSeconds += dt;

    const direction = clamp(input.direction === undefined ? 0 : input.direction, -1, 1);
    paddleX += direction * RULES.paddleSpeed * dt;
    if (input.pointerX !== undefined) {
      // 手机触控/指针输入给出挡板目标位置；同时保留方向键移动能力。
      paddleX = clamp(input.pointerX, RULES.paddleWidth / 2, 1 - RULES.paddleWidth / 2);
    }
    paddleX = clamp(paddleX, RULES.paddleWidth / 2, 1 - RULES.paddleWidth / 2);

    const difficulty = difficultyAtTime(elapsedSeconds);
    ball.x += ball.vx * difficulty * dt;
    ball.y += ball.vy * difficulty * dt;

    if (ball.x - RULES.ballRadius < 0) {
      ball.x = RULES.ballRadius;
      ball.vx = Math.abs(ball.vx);
    } else if (ball.x + RULES.ballRadius > 1) {
      ball.x = 1 - RULES.ballRadius;
      ball.vx = -Math.abs(ball.vx);
    }

    const bottom = ball.y + RULES.ballRadius;
    if (ball.vy > 0 && bottom >= RULES.paddleY && ball.y - RULES.ballRadius <= RULES.paddleY &&
        Math.abs(ball.x - paddleX) <= RULES.paddleWidth / 2 + RULES.ballRadius) {
      combo += 1;
      score += combo;
      // 接球后向上反弹，依据挡板上的接触点改变横向速度。
      const hitOffset = clamp((ball.x - paddleX) / (RULES.paddleWidth / 2), -1, 1);
      const speed = Math.hypot(ball.vx, ball.vy);
      ball.y = RULES.paddleY - RULES.ballRadius;
      ball.vx = hitOffset * speed * 0.72;
      ball.vy = -Math.sqrt(Math.max(0, speed * speed - ball.vx * ball.vx));
    } else if (ball.y - RULES.ballRadius > 1) {
      lives -= 1;
      combo = 0;
      serveIndex += 1;
      ball = makeBall(serveIndex);
    }
  }

  return {
    ...state,
    status: lives <= 0 ? GAME_STATES.GAME_OVER : GAME_STATES.RUNNING,
    score,
    lives,
    combo,
    elapsedSeconds,
    difficulty: difficultyAtTime(elapsedSeconds),
    paddleX,
    ball,
    serveIndex
  };
}

export default Object.freeze({
  createInitialState,
  startGame,
  pauseGame,
  restartGame,
  updateGame,
  difficultyAtTime,
  GAME_STATES,
  RULES
});
