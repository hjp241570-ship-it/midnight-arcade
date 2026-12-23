import { ROUTES, createInitialState, planRoute, advanceTurn, restartGame } from './tidal-passage-core.mjs';

const SELECTORS = Object.freeze({
  status: '#game-status',
  turn: '#turn-value',
  hull: '#hull-value',
  fuel: '#fuel-value',
  tide: '#tide-value',
  weather: '#weather-hint',
  message: '#game-message',
  start: '#start-button',
  pause: '#pause-button',
  restart: '#restart-button',
  endRestart: '#end-restart-button',
  endPanel: '#end-panel',
  endTitle: '#end-title',
  routes: '[data-route]'
});

const TIDE_LABELS = Object.freeze({ rising: '涨潮', high: '高潮', falling: '退潮', low: '低潮' });
const WEATHER_LABELS = Object.freeze({ clear: '晴朗', crosswind: '横风', squall: '风暴', calm: '平静' });
const ROUTE_MAP = Object.freeze({ north: 'channel', channel: 'shoal', south: 'open' });
const ROUTE_LABELS = Object.freeze({ channel: '北线（主航道）', shoal: '中航道（浅滩捷径）', open: '南线（外海）' });

function requireElement(root, selector, description) {
  const element = root.querySelector(selector);
  if (!element) throw new Error(`潮汐航道初始化失败：缺少${description}（${selector}）。`);
  return element;
}

function write(element, value) {
  const text = String(value);
  element.textContent = text;
  if (element.tagName === 'OUTPUT') element.value = text;
}

export function createTidalNavigationController(root, options = {}) {
  if (!root || typeof root.querySelector !== 'function') {
    throw new TypeError('潮汐航道初始化失败：root 必须是包含游戏页面元素的 DOM 根节点。');
  }

  const elements = {
    status: requireElement(root, SELECTORS.status, '游戏状态提示'),
    turn: requireElement(root, SELECTORS.turn, '回合显示'),
    hull: requireElement(root, SELECTORS.hull, '船体显示'),
    fuel: requireElement(root, SELECTORS.fuel, '燃料显示'),
    tide: requireElement(root, SELECTORS.tide, '潮汐显示'),
    weather: requireElement(root, SELECTORS.weather, '环境线索'),
    message: requireElement(root, SELECTORS.message, '航行消息'),
    start: requireElement(root, SELECTORS.start, '开始按钮'),
    pause: requireElement(root, SELECTORS.pause, '暂停/继续按钮'),
    restart: requireElement(root, SELECTORS.restart, '重新开始按钮'),
    endRestart: requireElement(root, SELECTORS.endRestart, '结束面板重新开始按钮'),
    endPanel: requireElement(root, SELECTORS.endPanel, '结束面板'),
    endTitle: requireElement(root, SELECTORS.endTitle, '结束标题')
  };
  const routeButtons = [...root.querySelectorAll(SELECTORS.routes)];
  if (routeButtons.length === 0) throw new Error(`潮汐航道初始化失败：缺少航线按钮（${SELECTORS.routes}）。`);
  for (const button of routeButtons) {
    if (!ROUTE_MAP[button.dataset.route]) {
      throw new Error(`潮汐航道初始化失败：不支持的页面航线“${button.dataset.route || ''}”。`);
    }
  }

  let state = createInitialState();
  let destroyed = false;
  const listeners = [];

  function listen(element, type, handler) {
    element.addEventListener(type, handler);
    listeners.push(() => element.removeEventListener(type, handler));
  }

  function render() {
    if (destroyed) return;
    write(elements.status, state.message);
    write(elements.turn, state.turn);
    write(elements.hull, state.hull);
    write(elements.fuel, state.fuel);
    write(elements.tide, TIDE_LABELS[state.tide] || state.tide);
    write(elements.weather, `${WEATHER_LABELS[state.weather] || state.weather}。${state.message}`);
    write(elements.message, state.message);

    const ready = state.status === 'ready';
    const playing = state.status === 'playing';
    const paused = state.status === 'paused';
    const ended = state.status === 'won' || state.status === 'lost';
    elements.start.disabled = !ready;
    elements.pause.disabled = !(playing || paused);
    elements.pause.textContent = paused ? '继续' : '暂停';
    elements.pause.setAttribute('aria-pressed', String(paused));
    for (const button of routeButtons) button.disabled = !playing;
    elements.endPanel.hidden = !ended;
    if (ended) {
      write(elements.endTitle, state.status === 'won' ? '抵达灯塔港！' : '航行结束');
      elements.endPanel.setAttribute('data-result', state.status);
    } else {
      elements.endPanel.removeAttribute('data-result');
    }
    if (typeof options.onStateChange === 'function') options.onStateChange(getState());
  }

  function getState() {
    return { ...state };
  }

  function start() {
    if (destroyed || state.status !== 'ready') return false;
    state = { ...state, status: 'playing', message: '航行开始。观察潮汐与海况，再选择本回合航线。' };
    render();
    return true;
  }

  function pause() {
    if (destroyed || state.status !== 'playing') return false;
    state = { ...state, status: 'paused', message: '航行已暂停；继续后再规划下一段航线。' };
    render();
    return true;
  }

  function resume() {
    if (destroyed || state.status !== 'paused') return false;
    state = { ...state, status: 'playing', message: '继续航行。观察当前海况并规划下一段航线。' };
    render();
    return true;
  }

  function restart() {
    if (destroyed) return false;
    state = restartGame();
    render();
    return true;
  }

  function chooseRoute(route) {
    if (destroyed || !ROUTES.includes(route) || state.status !== 'playing') {
      if (!destroyed) {
        state = { ...state, message: `无法选择航线“${String(route)}”：请在航行中选择有效航线。` };
        render();
      }
      return false;
    }
    const planned = planRoute(state, route);
    if (planned.route !== route || planned.status !== 'playing') {
      state = { ...state, message: '航线规划未能生效，请重新选择。' };
      render();
      return false;
    }
    state = advanceTurn(planned);
    render();
    return true;
  }

  listen(elements.start, 'click', start);
  listen(elements.pause, 'click', () => state.status === 'paused' ? resume() : pause());
  listen(elements.restart, 'click', restart);
  listen(elements.endRestart, 'click', restart);
  for (const button of routeButtons) {
    listen(button, 'click', () => chooseRoute(ROUTE_MAP[button.dataset.route]));
  }

  render();
  return Object.freeze({ getState, start, pause, resume, restart, chooseRoute, destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const remove of listeners) remove();
    listeners.length = 0;
  } });
}

if (typeof document !== 'undefined') {
  const initialize = () => {
    const root = document.querySelector('#tidal-game');
    if (root) createTidalNavigationController(root);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
  else initialize();
}
