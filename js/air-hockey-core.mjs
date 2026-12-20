// 霓虹气垫球：纯逻辑模块，不访问 DOM、时钟、存储或动画 API。
// 坐标单位为逻辑像素；advance 使用秒，frame 使用毫秒时间戳。
// 界面读取 getSnapshot()，消费 drainEvents()；不要依据渲染帧自行计分。
export const STATES = Object.freeze({
  READY: 'ready', RUNNING: 'running', PAUSED: 'paused',
  INTERMISSION: 'intermission', FINISHED: 'finished'
});

export const RULES = Object.freeze({
  width: 420, height: 700, goalWidth: 156,
  puckRadius: 10, paddleRadius: 25, winningScore: 7,
  playerSpeed: 620, computerSpeed: 270, maxPuckSpeed: 1000,
  serveSpeed: 360, serveDelay: 0.9, reactionDelay: 0.16,
  fixedStep: 1 / 120, maxFrameDelta: 0.1, discontinuity: 0.25
});

const EPS = 1e-8;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const finite = n => typeof n === 'number' && Number.isFinite(n);
const active = s => s === STATES.RUNNING || s === STATES.INTERMISSION;
const LEFT = (RULES.width - RULES.goalWidth) / 2;
const RIGHT = (RULES.width + RULES.goalWidth) / 2;

function body(x, y, radius) {
  return { x, y, vx: 0, vy: 0, radius };
}

function limitVelocity(b, maximum) {
  const speed = Math.hypot(b.vx, b.vy);
  if (speed > maximum) {
    b.vx *= maximum / speed;
    b.vy *= maximum / speed;
  }
}

/**
 * createAirHockey({ random }) accepts a seeded random function for tests.
 * reset(): return to ready; start(): start from ready/finished only;
 * restart(): reset everything and start the serve interval.
 * pause()/resume(): freeze and restore both active states, clearing input/time.
 * advance(seconds): bounded elapsed-time input, never a variable physics step.
 * frame(milliseconds): optional timestamp adapter; first frame after a transition
 * only establishes a baseline. Gaps over 250 ms are discarded, not caught up.
 * getSnapshot(): detached render data; drainEvents(): detached, one-shot events.
 */
export class AirHockeyCore {
  constructor({ random = Math.random } = {}) {
    if (typeof random !== 'function') throw new TypeError('random must be a function');
    this._random = random;
    this.reset();
  }

  get state() { return this._state; }

  _event(type, detail = {}) {
    this._events.push({ type, ...detail });
    // A consumer that never reads events cannot cause unbounded memory growth.
    if (this._events.length > 128) this._events.shift();
  }

  _resetClock() {
    this._accumulator = 0;
    this._lastFrame = null;
  }

  reset() {
    this._state = STATES.READY;
    this._resumeState = null;
    this._scores = { player: 0, computer: 0 };
    this._winner = null;
    this._lastScorer = null;
    this._serveToward = 'player';
    this._serveRemaining = 0;
    this._elapsed = 0;
    this._round = 0;
    this._events = [];
    this._resetClock();
    this._resetPositions();
    return this.getSnapshot();
  }

  _resetPositions() {
    this._player = body(RULES.width / 2, RULES.height - 105, RULES.paddleRadius);
    this._computer = body(RULES.width / 2, 105, RULES.paddleRadius);
    this._puck = body(RULES.width / 2, RULES.height / 2, RULES.puckRadius);
    this._aiTarget = { x: this._computer.x, y: this._computer.y };
    this._reactionRemaining = RULES.reactionDelay;
    this.clearInput();
  }

  clearInput() {
    this._target = null;
    this._direction = { x: 0, y: 0 };
    if (this._player) this._player.vx = this._player.vy = 0;
  }

  start() {
    if (this._state !== STATES.READY && this._state !== STATES.FINISHED) return false;
    this.reset();
    this._beginRound('player');
    return true;
  }

  restart() {
    this.reset();
    this._beginRound('player');
    return this.getSnapshot();
  }

  _beginRound(toward) {
    this._resetPositions();
    this._serveToward = toward;
    this._serveRemaining = RULES.serveDelay;
    this._state = STATES.INTERMISSION;
    this._round++;
    this._resetClock();
    this._event('round', { round: this._round, toward });
  }

  pause() {
    if (!active(this._state)) return false;
    this._resumeState = this._state;
    this._state = STATES.PAUSED;
    this.clearInput();
    this._resetClock();
    this._event('pause');
    return true;
  }

  resume() {
    if (this._state !== STATES.PAUSED) return false;
    this._state = this._resumeState;
    this._resumeState = null;
    this.clearInput();
    this._resetClock();
    this._event('resume');
    return true;
  }

  togglePause() {
    return this._state === STATES.PAUSED ? this.resume() : this.pause();
  }

  // Pointer and keyboard modes deliberately replace one another.
  setPlayerTarget(x, y) {
    if (!active(this._state) || !finite(x) || !finite(y)) return false;
    this._target = this._boundTarget(x, y, true);
    this._direction = { x: 0, y: 0 };
    return true;
  }

  setPlayerDirection(x, y) {
    if (!active(this._state) || !finite(x) || !finite(y)) return false;
    const length = Math.hypot(x, y);
    const scale = length > 1 ? 1 / length : 1;
    this._direction = { x: x * scale, y: y * scale };
    this._target = null;
    return true;
  }

  _boundTarget(x, y, player) {
    const r = RULES.paddleRadius;
    return {
      x: clamp(x, r, RULES.width - r),
      y: clamp(y, player ? RULES.height / 2 + r : r,
        player ? RULES.height - r : RULES.height / 2 - r)
    };
  }

  frame(nowMilliseconds) {
    if (!finite(nowMilliseconds)) {
      this._resetClock();
      return this.getSnapshot();
    }
    if (!active(this._state)) {
      this._resetClock();
      return this.getSnapshot();
    }
    if (this._lastFrame === null) {
      this._lastFrame = nowMilliseconds;
      return this.getSnapshot();
    }
    const delta = (nowMilliseconds - this._lastFrame) / 1000;
    this._lastFrame = nowMilliseconds;
    return this.advance(delta);
  }

  advance(seconds) {
    if (!active(this._state)) return this.getSnapshot();
    if (!finite(seconds) || seconds < 0 || seconds > RULES.discontinuity) {
      this._resetClock();
      return this.getSnapshot();
    }
    this._accumulator += Math.min(seconds, RULES.maxFrameDelta);
    let steps = 0;
    while (this._accumulator + EPS >= RULES.fixedStep && steps < 12 && active(this._state)) {
      this._accumulator = Math.max(0, this._accumulator - RULES.fixedStep);
      this._tick(RULES.fixedStep);
      steps++;
    }
    return this.getSnapshot();
  }

  _serve() {
    const sample = this._random();
    const u = finite(sample) ? clamp(sample, 0, 1) : 0.5;
    const angle = (u - 0.5) * 0.8;
    this._puck.vx = Math.sin(angle) * RULES.serveSpeed;
    this._puck.vy = Math.cos(angle) * RULES.serveSpeed *
      (this._serveToward === 'player' ? 1 : -1);
    this._serveRemaining = 0;
    this._state = STATES.RUNNING;
    this._event('serve', { toward: this._serveToward });
  }

  _think(dt) {
    this._reactionRemaining -= dt;
    if (this._reactionRemaining > EPS) return;
    this._reactionRemaining += RULES.reactionDelay;
    const p = this._puck;
    // Sample only at reaction intervals. No continuous interception prediction.
    const attacking = p.y < RULES.height / 2 + 35;
    this._aiTarget = this._boundTarget(
      attacking ? p.x : RULES.width / 2 + (p.x - RULES.width / 2) * 0.35,
      attacking ? p.y - 20 : 105, false
    );
  }

  _movePaddle(b, target, speed, dt, player) {
    const bounded = this._boundTarget(target.x, target.y, player);
    const dx = bounded.x - b.x, dy = bounded.y - b.y;
    const distance = Math.hypot(dx, dy);
    const fraction = distance > EPS ? Math.min(1, speed * dt / distance) : 0;
    b.vx = dx * fraction / dt;
    b.vy = dy * fraction / dt;
    b.x += b.vx * dt;
    b.y += b.vy * dt;
  }

  _tick(dt) {
    this._elapsed += dt;
    if (this._state === STATES.INTERMISSION) {
      this._serveRemaining = Math.max(0, this._serveRemaining - dt);
      if (this._serveRemaining <= EPS) this._serve();
      return;
    }
    this._think(dt);
    limitVelocity(this._puck, RULES.maxPuckSpeed);
    // Relative travel is at most radius / 4 per microstep, including a moving
    // paddle. Thus even a maximum-speed puck cannot traverse a collider between
    // samples. These bounded substeps also resolve rounded goal-post endpoints.
    const count = Math.ceil((RULES.maxPuckSpeed + RULES.playerSpeed) * dt /
      (RULES.puckRadius / 4));
    const h = dt / count;
    for (let i = 0; i < count && this._state === STATES.RUNNING; i++) {
      const target = this._target || {
        x: this._player.x + this._direction.x * RULES.playerSpeed * h,
        y: this._player.y + this._direction.y * RULES.playerSpeed * h
      };
      this._movePaddle(this._player, target, RULES.playerSpeed, h, true);
      this._movePaddle(this._computer, this._aiTarget, RULES.computerSpeed, h, false);
      const p = this._puck;
      p.x += p.vx * h;
      p.y += p.vy * h;
      this._hitPaddle(this._player, true);
      this._hitPaddle(this._computer, false);
      this._walls();
      // Full-disk crossing, after posts/walls, with strict post clearance.
      if (p.x > LEFT + p.radius && p.x < RIGHT - p.radius) {
        if (p.y < -p.radius) this._score('player');
        else if (p.y > RULES.height + p.radius) this._score('computer');
      }
    }
  }

  _hitPaddle(paddle, player) {
    const p = this._puck;
    let dx = p.x - paddle.x, dy = p.y - paddle.y;
    const radius = p.radius + paddle.radius;
    const distance = Math.hypot(dx, dy);
    if (distance >= radius) return;
    let nx, ny;
    if (distance > EPS) {
      nx = dx / distance; ny = dy / distance;
    } else {
      // Stable zero-distance fallback points toward the opposing half.
      nx = 0; ny = player ? -1 : 1;
    }
    p.x = paddle.x + nx * (radius + EPS);
    p.y = paddle.y + ny * (radius + EPS);
    const relative = (p.vx - paddle.vx) * nx + (p.vy - paddle.vy) * ny;
    if (relative < 0) {
      p.vx -= 1.92 * relative * nx;
      p.vy -= 1.92 * relative * ny;
      limitVelocity(p, RULES.maxPuckSpeed);
    }
  }

  _segment(ax, ay, bx, by, fallbackX, fallbackY) {
    const p = this._puck;
    const dx = bx - ax, dy = by - ay;
    const t = clamp(((p.x - ax) * dx + (p.y - ay) * dy) /
      (dx * dx + dy * dy), 0, 1);
    const qx = ax + t * dx, qy = ay + t * dy;
    const distance = Math.hypot(p.x - qx, p.y - qy);
    if (distance >= p.radius) return;
    const nx = distance > EPS ? (p.x - qx) / distance : fallbackX;
    const ny = distance > EPS ? (p.y - qy) / distance : fallbackY;
    p.x = qx + nx * (p.radius + EPS);
    p.y = qy + ny * (p.radius + EPS);
    const normalSpeed = p.vx * nx + p.vy * ny;
    if (normalSpeed < 0) {
      p.vx -= 2 * normalSpeed * nx;
      p.vy -= 2 * normalSpeed * ny;
    }
  }

  _walls() {
    const p = this._puck, r = p.radius, w = RULES.width, h = RULES.height;
    if (p.x < r) { p.x = r; if (p.vx < 0) p.vx = -p.vx; }
    if (p.x > w - r) { p.x = w - r; if (p.vx > 0) p.vx = -p.vx; }
    this._segment(0, 0, LEFT, 0, 0, 1);
    this._segment(RIGHT, 0, w, 0, 0, 1);
    this._segment(0, h, LEFT, h, 0, -1);
    this._segment(RIGHT, h, w, h, 0, -1);
    // A short goal throat prevents escaping sideways behind an end wall.
    // It extends beyond the full-disk scoring line, so no back-wall is needed.
    this._segment(LEFT, -2 * r, LEFT, 0, 1, 0);
    this._segment(RIGHT, -2 * r, RIGHT, 0, -1, 0);
    this._segment(LEFT, h, LEFT, h + 2 * r, 1, 0);
    this._segment(RIGHT, h, RIGHT, h + 2 * r, -1, 0);
  }

  _score(side) {
    if (this._state !== STATES.RUNNING) return;
    this._scores[side]++;
    this._lastScorer = side;
    this._puck.vx = this._puck.vy = 0;
    this._event('goal', { scorer: side, scores: { ...this._scores } });
    if (this._scores[side] >= RULES.winningScore) {
      this._winner = side;
      this._state = STATES.FINISHED;
      this._serveRemaining = 0;
      this._resumeState = null;
      this.clearInput();
      this._computer.vx = this._computer.vy = 0;
      this._resetClock();
      this._event('finish', { winner: side, scores: { ...this._scores } });
    } else {
      // State changes immediately: no remaining substep can score again.
      this._beginRound(side === 'player' ? 'computer' : 'player');
    }
  }

  drainEvents() {
    const events = this._events;
    this._events = [];
    return events;
  }

  getSnapshot() {
    return {
      state: this._state, resumeState: this._resumeState,
      court: { width: RULES.width, height: RULES.height,
        goalLeft: LEFT, goalRight: RIGHT, goalWidth: RULES.goalWidth },
      player: { ...this._player }, computer: { ...this._computer }, puck: { ...this._puck },
      scores: { ...this._scores }, winner: this._winner, lastScorer: this._lastScorer,
      winningScore: RULES.winningScore, round: this._round,
      serveToward: this._serveToward, serveRemaining: this._serveRemaining,
      elapsed: this._elapsed
    };
  }
}

export function createAirHockey(options) {
  return new AirHockeyCore(options);
}

export default createAirHockey;
