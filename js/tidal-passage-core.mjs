// 潮汐航迹：确定性的纯逻辑模块，不依赖 DOM、计时器或随机数。
// 路线选择：channel（主航道）、shoal（浅滩捷径）、open（外海）。

export const ROUTES = Object.freeze(['channel', 'shoal', 'open']);

const TIDE_CYCLE = Object.freeze(['rising', 'high', 'falling', 'low']);
const WEATHER_CYCLE = Object.freeze(['clear', 'crosswind', 'squall', 'calm']);
const DESTINATION = 6;

function environmentFor(turn) {
  return {
    tide: TIDE_CYCLE[(turn - 1) % TIDE_CYCLE.length],
    weather: WEATHER_CYCLE[(turn - 1) % WEATHER_CYCLE.length]
  };
}

function copyState(state) {
  return {
    status: state.status,
    turn: state.turn,
    fuel: state.fuel,
    hull: state.hull,
    position: state.position,
    route: state.route,
    tide: state.tide,
    weather: state.weather,
    message: state.message,
    score: state.score,
    // 仅在下一航段有背风接续机会时携带此字段，保持初态与重开的对象形状。
    ...(state.leewardApproach === true ? { leewardApproach: true } : {})
  };
}

function validState(state) {
  return Boolean(state &&
    ['ready', 'playing', 'paused', 'won', 'lost'].includes(state.status) &&
    Number.isInteger(state.turn) && state.turn >= 0 &&
    Number.isFinite(state.fuel) && Number.isFinite(state.hull) &&
    Number.isFinite(state.position) && Number.isFinite(state.score) &&
    (state.route === null || ROUTES.includes(state.route)) &&
    typeof state.tide === 'string' && typeof state.weather === 'string' &&
    typeof state.message === 'string');
}

/** 创建尚未出航的初始状态。 */
export function createInitialState() {
  const environment = environmentFor(1);
  return {
    status: 'ready',
    turn: 0,
    fuel: 8,
    hull: 3,
    position: 0,
    route: null,
    tide: environment.tide,
    weather: environment.weather,
    message: '读取潮汐与天气，选择第一段航线。',
    score: 0
  };
}

/**
 * 选定本回合航线。首次规划开始航程；规划只登记选择，不推进位置或资源。
 * 非法路线及非 ready/playing 状态均返回未改变的独立状态副本。
 */
export function planRoute(state, route) {
  if (!validState(state)) throw new TypeError('state is not a valid tidal passage state');
  if (!ROUTES.includes(route) || !['ready', 'playing'].includes(state.status)) {
    return copyState(state);
  }
  return {
    ...copyState(state),
    status: 'playing',
    route,
    message: `${routeName(route)}已规划。`
  };
}

function routeName(route) {
  return ({ channel: '主航道', shoal: '浅滩捷径', open: '外海航线' })[route];
}

function passageResult(state) {
  const { route, tide, weather } = state;
  const deepEnough = tide === 'rising' || tide === 'high';
  let distance = 1;
  let fuelCost = 1;
  let hullDamage = 0;
  const notes = [];

  if (route === 'channel') {
    if (deepEnough) {
      distance++;
      notes.push('涨潮助推主航道');
    } else if (tide === 'low') {
      fuelCost++;
      notes.push('低潮增加主航道耗油');
    }
    if (weather === 'squall') {
      hullDamage++;
      notes.push('风暴拍击船体');
    } else if (weather === 'crosswind') {
      if (state.leewardApproach === true) {
        notes.push('从浅滩背风侧接入主航道，免除本段横风损伤');
      } else {
        hullDamage++;
        notes.push('横风影响操舵，船体受损');
      }
    }
  } else if (route === 'shoal') {
    fuelCost = 0;
    if (deepEnough) {
      distance++;
      notes.push('水位足够，浅滩捷径畅通');
    } else {
      hullDamage++;
      notes.push('水位偏低，船底擦过浅滩');
    }
    if (weather === 'squall' || weather === 'crosswind') {
      hullDamage++;
      notes.push('浅水区受风浪影响');
    }
  } else {
    fuelCost = 2;
    if (weather === 'clear' || weather === 'calm') {
      distance++;
      notes.push('外海天气平稳，航速提升');
    } else {
      hullDamage++;
      notes.push(weather === 'squall' ? '风暴重创外海航行' : '横风损伤船体');
    }
    if (tide === 'falling') {
      notes.push('退潮抵消部分航程');
      distance = Math.max(1, distance - 1);
    }
  }

  const earnsLeewardApproach = route === 'shoal' && deepEnough && hullDamage === 0;
  return { distance, fuelCost, hullDamage, notes, earnsLeewardApproach };
}

/** 结算已规划航线，并按回合推进潮汐、天气与航程。 */
export function advanceTurn(state) {
  if (!validState(state)) throw new TypeError('state is not a valid tidal passage state');
  if (state.status !== 'playing' || !state.route) return copyState(state);

  const result = passageResult(state);
  const fuel = Math.max(0, state.fuel - result.fuelCost);
  const hull = Math.max(0, state.hull - result.hullDamage);
  const position = Math.min(DESTINATION, state.position + result.distance);
  const turn = state.turn + 1;
  const environment = environmentFor(turn + 1);
  let status = 'playing';
  let message = `${routeName(state.route)}：${result.notes.join('；') || '航行平稳'}。前进 ${position - state.position} 格，耗油 ${result.fuelCost}，船体受损 ${result.hullDamage}。`;
  if (position >= DESTINATION) {
    status = 'won';
    message = `抵达灯塔港！${message}`;
  } else if (hull <= 0 || fuel <= 0) {
    status = 'lost';
    message = hull <= 0 ? `船体失去浮力。${message}` : `燃料耗尽，无法继续推进。${message}`;
  } else {
    message += ` 下一回合：${environment.tide === 'rising' ? '涨潮' : environment.tide === 'high' ? '高潮' : environment.tide === 'falling' ? '退潮' : '低潮'}，天气${environment.weather === 'clear' ? '晴朗' : environment.weather === 'crosswind' ? '横风' : environment.weather === 'squall' ? '风暴' : '平静'}。`;
  }

  // 旧机会随本段结算到期；只有本段满足条件且航程未结束，才为下一段发放新机会。
  const leewardApproach = status === 'playing' && result.earnsLeewardApproach;
  if (leewardApproach) {
    message += ' 背风接续可用：仅下一段走主航道时可免除横风损伤，风暴不受保护。';
  }

  return {
    status,
    turn,
    fuel,
    hull,
    position,
    route: null,
    tide: environment.tide,
    weather: environment.weather,
    message,
    score: position * 100 + hull * 25 + fuel * 5,
    ...(leewardApproach ? { leewardApproach: true } : {})
  };
}

/** 创建全新准备状态。 */
export function restartGame() {
  return createInitialState();
}
