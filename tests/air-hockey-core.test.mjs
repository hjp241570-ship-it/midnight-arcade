// 运行方式：node --test tests/air-hockey-core.test.mjs
// 不依赖 DOM、第三方包或真实时钟。确定性场景仅直接设置核心的球体
// 数据作为测试夹具；状态转换、碰撞和计分均通过公开接口推进，
// 不直接调用内部物理/计分方法，也不直接设置比分或比赛状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import createAirHockey, { AirHockeyCore, RULES, STATES } from '../js/air-hockey-core.mjs';

const DT = RULES.fixedStep;
const TOL = 1e-6;
const LEFT = (RULES.width - RULES.goalWidth) / 2;
const RIGHT = (RULES.width + RULES.goalWidth) / 2;

function near(actual, expected, tolerance = TOL) {
  assert.ok(Number.isFinite(actual), `非有限值：${actual}`);
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `期望 ${actual} 接近 ${expected}，容差 ${tolerance}`);
}

function core(sample = 0.25) {
  return createAirHockey({ random: () => sample });
}

function tick(game, count = 1) {
  for (let i = 0; i < count; i++) game.advance(DT);
  return game.getSnapshot();
}

function launch(game) {
  if (game.state === STATES.READY) assert.equal(game.start(), true);
  let steps = 0;
  while (game.state === STATES.INTERMISSION && steps < 200) {
    game.advance(DT);
    steps++;
  }
  assert.equal(game.state, STATES.RUNNING, '必须在有限步内发球');
  return game.getSnapshot();
}

function running() {
  const game = core();
  launch(game);
  game.drainEvents();
  return game;
}

function putPuck(game, x, y, vx = 0, vy = 0) {
  Object.assign(game._puck, { x, y, vx, vy });
}

function finiteTree(value, path = 'snapshot') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} 必须为有限数值`);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) finiteTree(item, `${path}.${key}`);
  }
}

function valid(game) {
  const s = game.getSnapshot();
  finiteTree(s);
  for (const [name, lower, upper, maximum] of [
    ['player', RULES.height / 2 + RULES.paddleRadius,
      RULES.height - RULES.paddleRadius, RULES.playerSpeed],
    ['computer', RULES.paddleRadius,
      RULES.height / 2 - RULES.paddleRadius, RULES.computerSpeed]
  ]) {
    const b = s[name];
    assert.ok(b.x >= b.radius - TOL && b.x <= RULES.width - b.radius + TOL,
      `${name} 不得越过侧边`);
    assert.ok(b.y >= lower - TOL && b.y <= upper + TOL,
      `${name} 不得离开所属半场`);
    assert.ok(Math.hypot(b.vx, b.vy) <= maximum + TOL, `${name} 不得超速`);
  }
  const p = s.puck;
  assert.ok(p.x >= p.radius - TOL && p.x <= RULES.width - p.radius + TOL);
  // 完整越线才计分，因此球心可进入门喉及越过计分线一个微步。
  assert.ok(p.y >= -2 * p.radius - TOL && p.y <= RULES.height + 2 * p.radius + TOL);
  assert.ok(Math.hypot(p.vx, p.vy) <= RULES.maxPuckSpeed + TOL);
  for (const score of Object.values(s.scores)) {
    assert.ok(Number.isInteger(score) && score >= 0 && score <= RULES.winningScore);
  }
  return s;
}

function forceGoal(game, scorer) {
  launch(game);
  game.drainEvents();
  const top = scorer === 'player';
  putPuck(game, RULES.width / 2, top ? 25 : RULES.height - 25,
    0, top ? -600 : 600);
  game.advance(0.1);
  const events = game.drainEvents();
  assert.equal(events.filter(e => e.type === 'goal').length, 1);
  assert.equal(events.find(e => e.type === 'goal').scorer, scorer);
  return { snapshot: valid(game), events };
}

test('初始状态、场地尺寸和无效状态操作', () => {
  const game = core();
  assert.ok(game instanceof AirHockeyCore);
  const s = valid(game);
  assert.equal(s.state, STATES.READY);
  assert.deepEqual(s.scores, { player: 0, computer: 0 });
  assert.equal(s.winner, null);
  assert.equal(s.lastScorer, null);
  assert.equal(s.resumeState, null);
  assert.equal(s.round, 0);
  assert.equal(s.elapsed, 0);
  assert.equal(s.serveRemaining, 0);
  assert.equal(s.winningScore, 7);
  assert.deepEqual(s.court, {
    width: RULES.width, height: RULES.height,
    goalLeft: LEFT, goalRight: RIGHT, goalWidth: RULES.goalWidth
  });
  near(s.puck.x, RULES.width / 2);
  near(s.puck.y, RULES.height / 2);
  near(s.puck.vx, 0);
  near(s.puck.vy, 0);
  assert.equal(game.pause(), false);
  assert.equal(game.resume(), false);
  assert.equal(game.setPlayerTarget(50, 500), false);
  assert.equal(game.setPlayerDirection(1, 0), false);
  game.advance(0.1);
  game.frame(1000);
  assert.deepEqual(game.getSnapshot(), s);
  assert.deepEqual(game.drainEvents(), []);
  assert.throws(() => createAirHockey({ random: 1 }), TypeError);
});

test('开始进入等待，等待期间球体静止，重复开始不重置比赛', () => {
  const game = core();
  assert.equal(game.start(), true);
  const initial = game.getSnapshot();
  assert.equal(initial.state, STATES.INTERMISSION);
  assert.equal(initial.round, 1);
  assert.equal(initial.serveToward, 'player');
  near(initial.serveRemaining, RULES.serveDelay);
  const s = tick(game, 20);
  assert.equal(s.state, STATES.INTERMISSION);
  near(s.serveRemaining, RULES.serveDelay - 20 * DT);
  assert.deepEqual(s.puck, initial.puck);
  assert.equal(game.start(), false);
  assert.deepEqual(game.getSnapshot(), s);
  assert.deepEqual(game.drainEvents(), [{ type: 'round', round: 1, toward: 'player' }]);
});

for (const sample of [0, 0.25, 0.5, 1]) {
  test(`确定性发球方向与速度：random=${sample}`, () => {
    const game = core(sample);
    const s = launch(game);
    const angle = (sample - 0.5) * 0.8;
    near(s.puck.vx, Math.sin(angle) * RULES.serveSpeed);
    near(s.puck.vy, Math.cos(angle) * RULES.serveSpeed);
    assert.ok(s.puck.vy > 0, '首次发球朝玩家侧');
    near(Math.hypot(s.puck.vx, s.puck.vy), RULES.serveSpeed);
    near(s.serveRemaining, 0);
    assert.deepEqual(game.drainEvents().map(e => e.type), ['round', 'serve']);
    assert.deepEqual(game.drainEvents(), []);
    valid(game);
  });
}

test('随机源非有限返回值使用安全的确定性发球', () => {
  const game = core(NaN);
  const s = launch(game);
  near(s.puck.vx, 0);
  near(s.puck.vy, RULES.serveSpeed);
  valid(game);
});

for (const wall of ['left', 'right', 'top', 'bottom']) {
  test(`非球门墙壁反弹：${wall}`, () => {
    const game = running();
    const r = RULES.puckRadius;
    const setups = {
      left: [r + 1, 350, -600, 0],
      right: [RULES.width - r - 1, 350, 600, 0],
      top: [60, r + 1, 0, -600],
      bottom: [60, RULES.height - r - 1, 0, 600]
    };
    putPuck(game, ...setups[wall]);
    const s = tick(game);
    if (wall === 'left') assert.ok(s.puck.vx > 0 && s.puck.x >= r);
    if (wall === 'right') assert.ok(s.puck.vx < 0 && s.puck.x <= RULES.width - r);
    if (wall === 'top') assert.ok(s.puck.vy > 0 && s.puck.y >= r);
    if (wall === 'bottom') assert.ok(s.puck.vy < 0 && s.puck.y <= RULES.height - r);
    near(Math.hypot(s.puck.vx, s.puck.vy), 600);
    assert.deepEqual(s.scores, { player: 0, computer: 0 });
    assert.deepEqual(game.drainEvents(), []);
    valid(game);
  });
}

test('静止球拍正面碰撞反弹并分离', () => {
  const game = running();
  const before = game.getSnapshot();
  const sum = RULES.paddleRadius + RULES.puckRadius;
  putPuck(game, before.player.x, before.player.y - sum - 1, 0, 600);
  const s = tick(game);
  assert.ok(s.puck.vy < 0);
  near(s.puck.vx, 0);
  near(s.puck.vy, -600 * 0.92);
  assert.ok(Math.hypot(s.puck.x - s.player.x, s.puck.y - s.player.y) >= sum - TOL);
  valid(game);
});

test('已经分离运动的重叠球不重复获得碰撞冲量', () => {
  const game = running();
  const player = game.getSnapshot().player;
  putPuck(game, player.x, player.y - 34, 0, -200);
  const s = tick(game);
  near(s.puck.vy, -200);
  assert.ok(Math.hypot(s.puck.x - s.player.x, s.puck.y - s.player.y) >= 35 - TOL);
  valid(game);
});

test('零距离球拍重叠使用稳定法线且数值有限', () => {
  for (const name of ['player', 'computer']) {
    const game = running();
    const paddle = game.getSnapshot()[name];
    putPuck(game, paddle.x, paddle.y);
    const s = tick(game);
    near(s.puck.x, paddle.x);
    assert.ok(name === 'player' ? s.puck.y < paddle.y : s.puck.y > paddle.y);
    assert.ok(Math.hypot(s.puck.x - s[name].x, s.puck.y - s[name].y) >= 35 - TOL);
    valid(game);
  }
});

test('移动球拍能击出静止球，但球拍与球速均受限制', () => {
  const game = running();
  putPuck(game, 210, 550);
  assert.equal(game.setPlayerTarget(210, -10000), true);
  const before = game.getSnapshot();
  const s = tick(game, 3);
  assert.ok(s.puck.vy < 0, '向上移动的球拍应将球击向电脑');
  assert.ok(Math.hypot(s.player.x - before.player.x, s.player.y - before.player.y)
    <= RULES.playerSpeed * 3 * DT + TOL);
  valid(game);
});

for (const scorer of ['player', 'computer']) {
  test(`完整越过球门才计分：${scorer}`, () => {
    const game = running();
    const top = scorer === 'player';
    putPuck(game, 210, top ? -RULES.puckRadius + 0.5
      : RULES.height + RULES.puckRadius - 0.5);
    tick(game, 3);
    assert.deepEqual(game.getSnapshot().scores, { player: 0, computer: 0 });
    assert.equal(game.state, STATES.RUNNING, '部分越线不应结束回合');
    assert.deepEqual(game.drainEvents(), []);
    game._puck.vy = top ? -120 : 120;
    const s = tick(game);
    assert.equal(s.scores[scorer], 1);
    assert.equal(s.state, STATES.INTERMISSION);
    valid(game);
  });

  test(`单次进球仅加一分、复位并朝失分方发球：${scorer}`, () => {
    const game = running();
    const { snapshot: s, events } = forceGoal(game, scorer);
    const loser = scorer === 'player' ? 'computer' : 'player';
    assert.deepEqual(s.scores, {
      player: scorer === 'player' ? 1 : 0,
      computer: scorer === 'computer' ? 1 : 0
    });
    assert.equal(s.lastScorer, scorer);
    assert.equal(s.winner, null);
    assert.equal(s.round, 2);
    assert.equal(s.serveToward, loser);
    assert.equal(s.state, STATES.INTERMISSION);
    near(s.serveRemaining, RULES.serveDelay);
    near(s.puck.x, RULES.width / 2);
    near(s.puck.y, RULES.height / 2);
    near(s.puck.vx, 0);
    near(s.puck.vy, 0);
    near(s.player.y, RULES.height - 105);
    near(s.computer.y, 105);
    assert.deepEqual(events.map(e => e.type), ['goal', 'round']);
    assert.deepEqual(events[0].scores, s.scores);
    tick(game, 10);
    assert.deepEqual(game.getSnapshot().scores, s.scores);
    assert.deepEqual(game.drainEvents(), [], '等待期间不能重复产生进球事件');
    const served = launch(game);
    assert.ok(loser === 'player' ? served.puck.vy > 0 : served.puck.vy < 0);
    assert.deepEqual(served.scores, s.scores);
    assert.deepEqual(game.drainEvents(), [{ type: 'serve', toward: loser }]);
  });
}

for (const top of [true, false]) {
  for (const left of [true, false]) {
    test(`擦碰${top ? '上' : '下'}方${left ? '左' : '右'}门柱不能直接计分`, () => {
      const game = running();
      putPuck(game, left ? LEFT + RULES.puckRadius - 1 : RIGHT - RULES.puckRadius + 1,
        top ? 12 : RULES.height - 12, 0, top ? -360 : 360);
      const s = tick(game, 3);
      assert.deepEqual(s.scores, { player: 0, computer: 0 });
      assert.equal(s.state, STATES.RUNNING);
      assert.ok(left ? s.puck.vx > 0 : s.puck.vx < 0, '门柱应使球向开口内侧偏转');
      assert.deepEqual(game.drainEvents(), []);
      valid(game);
    });
  }
}

for (const winner of ['player', 'computer']) {
  test(`第七分结束比赛并冻结后续推进：${winner}`, () => {
    const game = core();
    for (let goal = 1; goal <= RULES.winningScore; goal++) {
      const { snapshot: s, events } = forceGoal(game, winner);
      assert.equal(s.scores[winner], goal);
      if (goal < RULES.winningScore) {
        assert.equal(s.state, STATES.INTERMISSION);
        assert.equal(s.winner, null);
        assert.equal(events.some(e => e.type === 'finish'), false);
      } else {
        assert.equal(s.state, STATES.FINISHED);
        assert.equal(s.winner, winner);
        assert.equal(s.round, RULES.winningScore, '最后一球不创建新回合');
        assert.deepEqual(events.map(e => e.type), ['goal', 'finish']);
        assert.deepEqual(events[1], { type: 'finish', winner, scores: s.scores });
        near(s.puck.vx, 0);
        near(s.puck.vy, 0);
        near(s.computer.vx, 0);
        near(s.computer.vy, 0);
      }
    }
    const finished = game.getSnapshot();
    assert.equal(game.pause(), false);
    assert.equal(game.resume(), false);
    assert.equal(game.setPlayerTarget(10, 10), false);
    assert.equal(game.setPlayerDirection(1, 1), false);
    tick(game, 100);
    game.frame(100000);
    assert.deepEqual(game.getSnapshot(), finished);
    assert.deepEqual(game.drainEvents(), []);
    assert.equal(game.start(), true, '结算后可以开始新比赛');
    assert.deepEqual(game.getSnapshot(), freshStarted());
  });
}

function freshStarted() {
  const game = core();
  game.start();
  return game.getSnapshot();
}

for (const during of ['running', 'intermission']) {
  test(`暂停冻结并恢复原状态、清除输入与时间基准：${during}`, () => {
    const game = core();
    game.start();
    if (during === 'running') {
      launch(game);
      putPuck(game, 90, 350, 100, 0);
    }
    game.setPlayerDirection(1, 0);
    game.drainEvents();
    const before = game.getSnapshot();
    assert.equal(game.pause(), true);
    const paused = game.getSnapshot();
    assert.equal(paused.state, STATES.PAUSED);
    assert.equal(paused.resumeState, before.state);
    assert.equal(game.pause(), false);
    assert.equal(game.setPlayerTarget(0, 0), false);
    assert.equal(game.setPlayerDirection(1, 1), false);
    tick(game, 100);
    game.advance(60);
    game.frame(100000);
    assert.deepEqual(game.getSnapshot(), paused);
    assert.equal(game.resume(), true);
    assert.equal(game.resume(), false);
    const resumed = game.getSnapshot();
    assert.equal(resumed.state, before.state);
    assert.equal(resumed.resumeState, null);
    near(resumed.elapsed, before.elapsed);
    near(resumed.serveRemaining, before.serveRemaining);
    game.frame(200000);
    assert.deepEqual(game.getSnapshot(), resumed, '恢复后的第一帧只建立时间基准');
    game.frame(200100);
    const after = valid(game);
    near(after.player.x, before.player.x);
    near(after.player.y, before.player.y);
    if (during === 'running') assert.ok(after.puck.x > before.puck.x);
    else assert.ok(after.serveRemaining < before.serveRemaining);
    assert.deepEqual(game.drainEvents().map(e => e.type), ['pause', 'resume']);
  });
}

test('togglePause 按状态切换且就绪状态不可暂停', () => {
  const game = core();
  assert.equal(game.togglePause(), false);
  game.start();
  assert.equal(game.togglePause(), true);
  assert.equal(game.state, STATES.PAUSED);
  assert.equal(game.togglePause(), true);
  assert.equal(game.state, STATES.INTERMISSION);
});

for (const state of ['ready', 'intermission', 'running', 'paused', 'finished']) {
  test(`从 ${state} 重新开始清空比分、事件、输入和时钟`, () => {
    const game = core();
    if (state !== 'ready') game.start();
    if (['running', 'paused'].includes(state)) {
      forceGoal(game, 'player');
      launch(game);
      game.setPlayerDirection(1, -1);
      tick(game, 2);
    }
    if (state === 'paused') game.pause();
    if (state === 'finished') {
      for (let i = 0; i < RULES.winningScore; i++) forceGoal(game, 'computer');
    }
    const restarted = game.restart();
    assert.deepEqual(restarted, freshStarted());
    assert.deepEqual(game.drainEvents(), [{ type: 'round', round: 1, toward: 'player' }]);
    launch(game);
    tick(game, 2);
    near(game.getSnapshot().player.x, RULES.width / 2);
    near(game.getSnapshot().player.y, RULES.height - 105);
    game.reset();
    assert.deepEqual(game.getSnapshot(), core().getSnapshot());
    assert.deepEqual(game.drainEvents(), []);
  });
}

test('玩家指针目标钳制、移动限速、键盘斜向归一化和输入替换', () => {
  const game = running();
  putPuck(game, 70, 350);
  const start = game.getSnapshot();
  game.setPlayerTarget(-10000, -10000);
  const one = tick(game);
  assert.ok(Math.hypot(one.player.x - start.player.x, one.player.y - start.player.y)
    <= RULES.playerSpeed * DT + TOL);
  let s = tick(game, 150);
  near(s.player.x, RULES.paddleRadius);
  near(s.player.y, RULES.height / 2 + RULES.paddleRadius);
  game.setPlayerTarget(10000, 10000);
  s = tick(game, 150);
  near(s.player.x, RULES.width - RULES.paddleRadius);
  near(s.player.y, RULES.height - RULES.paddleRadius);
  valid(game);

  const diagonal = running();
  const straight = running();
  putPuck(diagonal, 70, 350);
  putPuck(straight, 70, 350);
  diagonal.setPlayerDirection(1, -1);
  straight.setPlayerDirection(1, 0);
  const d0 = diagonal.getSnapshot().player;
  const a = tick(diagonal).player;
  const b = tick(straight).player;
  near(Math.hypot(a.x - d0.x, a.y - d0.y), RULES.playerSpeed * DT);
  near(Math.hypot(a.x - d0.x, a.y - d0.y), b.x - d0.x);
  diagonal.setPlayerTarget(a.x, a.y);
  tick(diagonal, 4);
  near(diagonal.getSnapshot().player.x, a.x);
  near(diagonal.getSnapshot().player.y, a.y);
  diagonal.setPlayerDirection(-1, 0);
  assert.ok(tick(diagonal).player.x < a.x, '键盘应替换指针目标');
  diagonal.clearInput();
  const stopped = diagonal.getSnapshot().player;
  tick(diagonal, 4);
  assert.deepEqual(diagonal.getSnapshot().player, stopped);
  assert.equal(diagonal.setPlayerTarget(NaN, 500), false);
  assert.equal(diagonal.setPlayerDirection(1, Infinity), false);
  valid(diagonal);
});

test('电脑经过反应延迟才改变目标，每步移动不超过限速', () => {
  const game = running();
  putPuck(game, 50, 250);
  const initial = game.getSnapshot().computer;
  const beforeReaction = tick(game, 19);
  assert.deepEqual(beforeReaction.computer, initial);
  const reacted = tick(game);
  assert.ok(reacted.computer.x < initial.x);
  assert.ok(reacted.computer.y > initial.y);
  assert.ok(Math.hypot(reacted.computer.x - initial.x, reacted.computer.y - initial.y)
    <= RULES.computerSpeed * DT + TOL);
  for (let i = 0; i < 600; i++) {
    // 固定交替目标覆盖电脑的四个半场边界，不依赖随机轨迹。
    putPuck(game, i % 2 ? RULES.width - RULES.puckRadius : RULES.puckRadius,
      i % 4 < 2 ? 40 : 310);
    const before = game.getSnapshot().computer;
    const s = tick(game);
    assert.ok(Math.hypot(s.computer.x - before.x, s.computer.y - before.y)
      <= RULES.computerSpeed * DT + TOL, `电脑第 ${i} 步瞬移`);
    valid(game);
  }
});

test('异常与超大时间增量丢弃，允许的大增量最多推进 maxFrameDelta', () => {
  for (const delta of [-1, NaN, Infinity, -Infinity, 0.251, 60, '0.1', undefined]) {
    const game = running();
    const before = game.getSnapshot();
    game.advance(delta);
    assert.deepEqual(game.getSnapshot(), before, `应丢弃 ${String(delta)}`);
    valid(game);
  }
  const capped = running();
  const normal = running();
  for (const game of [capped, normal]) putPuck(game, 90, 350, 300, 0);
  capped.advance(RULES.discontinuity);
  normal.advance(RULES.maxFrameDelta);
  assert.deepEqual(capped.getSnapshot(), normal.getSnapshot());
  near(capped.getSnapshot().puck.x, 120);
  valid(capped);
});

test('固定步长累计与分块输入一致', () => {
  const chunked = running();
  const stepped = running();
  for (const game of [chunked, stepped]) putPuck(game, 90, 350, 120, 0);
  chunked.advance(DT / 2);
  near(chunked.getSnapshot().puck.x, 90);
  chunked.advance(DT / 2);
  stepped.advance(DT);
  assert.deepEqual(chunked.getSnapshot(), stepped.getSnapshot());
  chunked.advance(0.1);
  tick(stepped, 12);
  assert.deepEqual(chunked.getSnapshot(), stepped.getSnapshot());
});

test('时间戳适配器建立基准并丢弃长间隔或倒退时间', () => {
  const game = running();
  putPuck(game, 90, 350, 120, 0);
  const initial = game.getSnapshot();
  game.frame(1000);
  assert.deepEqual(game.getSnapshot(), initial);
  game.frame(1100);
  near(game.getSnapshot().puck.x, 102);
  const moved = game.getSnapshot();
  game.frame(5000);
  assert.deepEqual(game.getSnapshot(), moved);
  game.frame(100);
  assert.deepEqual(game.getSnapshot(), moved);
  game.frame(NaN);
  assert.deepEqual(game.getSnapshot(), moved);
  game.frame(10000);
  assert.deepEqual(game.getSnapshot(), moved);
  game.frame(10100);
  near(game.getSnapshot().puck.x, 114);
  valid(game);
});

test('高速球不会穿过球拍、侧墙或非球门端墙', () => {
  const paddleGame = running();
  const player = paddleGame.getSnapshot().player;
  putPuck(paddleGame, player.x, player.y - 100, 0, 1000000);
  const hit = paddleGame.advance(0.1);
  assert.ok(hit.puck.vy < 0);
  assert.ok(hit.puck.y < hit.player.y - RULES.paddleRadius - RULES.puckRadius);
  assert.deepEqual(hit.scores, { player: 0, computer: 0 });
  valid(paddleGame);

  const sideGame = running();
  putPuck(sideGame, RULES.width - 11, 350, 1000000, 0);
  const side = sideGame.advance(0.1);
  assert.ok(side.puck.vx < 0);
  assert.ok(side.puck.x <= RULES.width - RULES.puckRadius);
  valid(sideGame);

  const endGame = running();
  putPuck(endGame, 60, 11, 0, -1000000);
  const end = endGame.advance(0.1);
  assert.ok(end.puck.vy > 0);
  assert.ok(end.puck.y >= RULES.puckRadius);
  assert.deepEqual(end.scores, { player: 0, computer: 0 });
  valid(endGame);
});

test('高速进球仍仅计一次并切换回合', () => {
  const game = running();
  putPuck(game, 210, 20, 0, -1000000);
  game.advance(0.1);
  const s = valid(game);
  assert.equal(s.state, STATES.INTERMISSION);
  assert.deepEqual(s.scores, { player: 1, computer: 0 });
  assert.equal(game.drainEvents().filter(e => e.type === 'goal').length, 1);
  tick(game, 20);
  assert.deepEqual(game.getSnapshot().scores, s.scores);
});

test('确定性长时间推进持续保持有限数值与合法边界', () => {
  const game = running();
  for (let i = 0; i < 2400; i++) {
    if (i % 60 === 0) game.setPlayerDirection(i % 120 === 0 ? 1 : -1,
      i % 240 < 120 ? -1 : 1);
    game.advance(i % 3 === 0 ? 0.1 : DT);
    valid(game);
  }
});

test('快照及已消费事件与内部数据隔离，事件仅消费一次', () => {
  const game = core();
  const snapshot = game.getSnapshot();
  snapshot.player.x = -999;
  snapshot.puck.vy = Infinity;
  snapshot.court.width = 1;
  snapshot.scores.player = 99;
  assert.deepEqual(game.getSnapshot(), core().getSnapshot());
  const { events } = forceGoal(game, 'player');
  events[0].scores.player = 99;
  events.push({ type: 'finish' });
  assert.equal(game.getSnapshot().scores.player, 1);
  assert.equal(game.getSnapshot().winner, null);
  assert.deepEqual(game.drainEvents(), []);
  valid(game);
});

test('暂停回归：运行中冻结球体、球拍和时钟，恢复后继续原状态', () => {
  const game = running();
  putPuck(game, 90, 350, 100, 0);
  const before = game.getSnapshot();
  assert.equal(game.pause(), true);
  const paused = game.getSnapshot();
  assert.equal(paused.state, STATES.PAUSED);
  assert.equal(paused.resumeState, STATES.RUNNING);
  game.advance(0.2);
  game.frame(100000);
  assert.deepEqual(game.getSnapshot(), paused);
  assert.equal(game.resume(), true);
  const resumed = game.getSnapshot();
  assert.equal(resumed.state, STATES.RUNNING);
  assert.equal(resumed.resumeState, null);
  near(resumed.elapsed, before.elapsed);
  game.advance(DT);
  assert.ok(game.getSnapshot().puck.x > before.puck.x, '恢复后物理应继续推进');
  assert.deepEqual(game.drainEvents().map(event => event.type), ['pause', 'resume']);
  valid(game);
});

test('重开回归：从暂停的进球等待状态清空比分、回合和输入', () => {
  const game = running();
  forceGoal(game, 'player');
  assert.deepEqual(game.getSnapshot().scores, { player: 1, computer: 0 });
  assert.equal(game.pause(), true);
  assert.equal(game.getSnapshot().state, STATES.PAUSED);
  const restarted = game.restart();
  assert.equal(restarted.state, STATES.INTERMISSION);
  assert.deepEqual(restarted.scores, { player: 0, computer: 0 });
  assert.equal(restarted.winner, null);
  assert.equal(restarted.lastScorer, null);
  assert.equal(restarted.round, 1);
  near(restarted.serveRemaining, RULES.serveDelay);
  assert.deepEqual(game.drainEvents(), [{ type: 'round', round: 1, toward: 'player' }]);
  launch(game);
  assert.deepEqual(game.getSnapshot().scores, { player: 0, computer: 0 });
  valid(game);
});

test('比赛结束回归：第七分冻结状态且可通过重开创建新比赛', () => {
  const game = core();
  for (let goal = 1; goal <= RULES.winningScore; goal++) {
    const { snapshot } = forceGoal(game, 'player');
    assert.equal(snapshot.scores.player, goal);
  }
  const finished = game.getSnapshot();
  assert.equal(finished.state, STATES.FINISHED);
  assert.equal(finished.winner, 'player');
  assert.equal(finished.scores.player, RULES.winningScore);
  assert.equal(game.pause(), false);
  assert.equal(game.resume(), false);
  game.advance(1);
  game.frame(100000);
  assert.deepEqual(game.getSnapshot(), finished, '结算后不得继续推进物理');
  const restarted = game.restart();
  assert.equal(restarted.state, STATES.INTERMISSION);
  assert.deepEqual(restarted.scores, { player: 0, computer: 0 });
  assert.equal(restarted.winner, null);
  assert.equal(restarted.round, 1);
  valid(game);
});
