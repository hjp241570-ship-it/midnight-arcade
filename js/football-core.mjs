// 原创五轮点球挑战规则。模块只处理传入的数据，不访问浏览器 API，也不使用随机数。
export const RULES = Object.freeze({
  rounds: 5,
  // direction 与 goalkeeperPosition 均为 -1（左）至 1（右）的球门横向位置。
  playableHalfWidth: 0.88,
  slowShotPower: 0.12,
  keeperBaseReach: 0.2,
  keeperSlowShotBonus: 0.25
});

export const GAME_STATES = Object.freeze({
  READY: 'ready',
  RUNNING: 'running',
  FINISHED: 'finished'
});

const finite = value => typeof value === 'number' && Number.isFinite(value);
const inUnitRange = value => finite(value) && value >= -1 && value <= 1;
const inPowerRange = value => finite(value) && value >= 0 && value <= 1;

/** 创建一局尚未开始的挑战。 */
export function createInitialState() {
  return {
    status: GAME_STATES.READY,
    round: 1,
    totalRounds: RULES.rounds,
    goals: 0,
    shotsTaken: 0,
    lastShot: null,
    result: null
  };
}

/** 开始挑战；只允许从初始状态开始，重开请创建新的初始状态。 */
export function startChallenge(state) {
  if (!state || state.status !== GAME_STATES.READY || state.shotsTaken !== 0) {
    return { ok: false, reason: 'challenge-not-ready', state };
  }
  return {
    ok: true,
    state: { ...state, status: GAME_STATES.RUNNING }
  };
}

/**
 * 执行一次射门。
 *
 * shot.direction：射门目标横向位置，范围 -1 至 1；越过可射范围会射偏。
 * shot.power：力量，范围 0 至 1；力量不足时门将更容易扑救。
 * shot.goalkeeperPosition：调用方提供的门将位置，范围 -1 至 1。
 *
 * 返回 { ok, state, feedback }。无效输入不会消耗轮次；合法射门的
 * feedback 包含结果、判定原因、射门参数、门将位置和本轮序号。
 */
export function shoot(state, shot) {
  if (!state || state.status !== GAME_STATES.RUNNING) {
    return { ok: false, reason: 'challenge-not-running', state };
  }
  if (!shot || !inUnitRange(shot.direction) || !inPowerRange(shot.power) ||
      !inUnitRange(shot.goalkeeperPosition)) {
    return { ok: false, reason: 'invalid-shot-input', state };
  }

  const { direction, power, goalkeeperPosition } = shot;
  let outcome;
  let reason;

  if (Math.abs(direction) > RULES.playableHalfWidth) {
    outcome = 'miss';
    reason = 'outside-goal-frame';
  } else {
    const keeperReach = RULES.keeperBaseReach +
      (1 - power) * RULES.keeperSlowShotBonus;
    if (Math.abs(direction - goalkeeperPosition) <= keeperReach) {
      outcome = 'saved';
      reason = power < RULES.slowShotPower ? 'shot-too-soft' : 'goalkeeper-reached-shot';
    } else {
      outcome = 'goal';
      reason = 'keeper-out-of-reach';
    }
  }

  const round = state.shotsTaken + 1;
  const goals = state.goals + (outcome === 'goal' ? 1 : 0);
  const shotsTaken = round;
  const finished = shotsTaken >= RULES.rounds;
  const result = finished
    ? {
        goals,
        total: RULES.rounds,
        outcome: goals > RULES.rounds / 2 ? 'win' :
          goals === Math.floor(RULES.rounds / 2) ? 'draw' : 'loss'
      }
    : null;
  const feedback = {
    round,
    outcome,
    reason,
    direction,
    power,
    goalkeeperPosition,
    goals,
    totalRounds: RULES.rounds,
    finished
  };

  return {
    ok: true,
    state: {
      ...state,
      status: finished ? GAME_STATES.FINISHED : GAME_STATES.RUNNING,
      round: finished ? RULES.rounds : round + 1,
      goals,
      shotsTaken,
      lastShot: feedback,
      result
    },
    feedback
  };
}

export default Object.freeze({ createInitialState, startChallenge, shoot, RULES, GAME_STATES });
