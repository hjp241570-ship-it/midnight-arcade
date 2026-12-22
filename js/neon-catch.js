import {
  createInitialState, startGame, pauseGame, restartGame, updateGame, GAME_STATES, RULES
} from './neon-catch-core.mjs';

// 同一页面重复初始化时复用控制器，避免重复监听和动画循环。
const controllers = new WeakMap();

export function initializeNeonCatch(doc = globalThis.document) {
  if (!doc) return null;
  const win = doc.defaultView;
  if (!win) return null;
  const selectors = {
    canvas: '[data-neon-canvas]', score: '[data-neon-score]',
    lives: '[data-neon-lives]', combo: '[data-neon-combo]',
    status: '[data-neon-status]', start: '[data-neon-start]',
    pause: '[data-neon-pause]', restart: '[data-neon-restart]',
    left: '[data-neon-left]', right: '[data-neon-right]'
  };
  const elements = Object.fromEntries(Object.entries(selectors).map(
    ([name, selector]) => [name, doc.querySelector(selector)]
  ));
  if (Object.values(elements).some(element => !element)) return null;
  const { canvas } = elements;
  if (controllers.has(canvas)) return controllers.get(canvas);
  let ctx;
  try { ctx = canvas.getContext('2d'); } catch (_) { return null; }
  if (!ctx || typeof win.requestAnimationFrame !== 'function' ||
      typeof win.cancelAnimationFrame !== 'function') return null;

  let state = createInitialState();
  let destroyed = false;
  let frame = null;
  let previousTime = null;
  let width = 480;
  let height = 640;
  const keys = new Map();
  const pointers = new Map();
  const removers = [];
  let observer = null;

  function listen(target, type, listener, options) {
    target.addEventListener(type, listener, options);
    removers.push(() => target.removeEventListener(type, listener, options));
  }

  function write(element, value) {
    const text = String(value);
    if (element.textContent !== text) element.textContent = text;
    if (element.tagName === 'OUTPUT' && element.value !== text) element.value = text;
  }

  function announce(message) { write(elements.status, message); }

  function held(direction) {
    return [...keys.values()].includes(direction) ||
      [...pointers.values()].some(pointer => pointer.direction === direction);
  }

  function syncInput() {
    elements.left.setAttribute('aria-pressed', String(held(-1)));
    elements.right.setAttribute('aria-pressed', String(held(1)));
  }

  function releasePointer(id) {
    const pointer = pointers.get(id);
    if (!pointer) return;
    pointers.delete(id);
    try {
      if (pointer.button.hasPointerCapture(id)) pointer.button.releasePointerCapture(id);
    } catch (_) { /* 捕获可能已被浏览器取消。 */ }
  }

  function clearInput() {
    keys.clear();
    for (const id of [...pointers.keys()]) releasePointer(id);
    syncInput();
  }

  function syncUI() {
    write(elements.score, state.score);
    write(elements.lives, state.lives);
    write(elements.combo, state.combo);
    const running = state.status === GAME_STATES.RUNNING;
    const paused = state.status === GAME_STATES.PAUSED;
    elements.start.disabled = state.status !== GAME_STATES.READY;
    elements.pause.disabled = !running && !paused;
    elements.pause.textContent = paused ? '继续游戏' : '暂停';
    elements.pause.setAttribute('aria-pressed', String(paused));
    elements.left.disabled = !running;
    elements.right.disabled = !running;
    for (const name of ['start', 'pause', 'restart', 'left', 'right']) {
      elements[name].setAttribute('aria-disabled', String(elements[name].disabled));
    }
  }

  function draw() {
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#091326';
    ctx.fillRect(0, 0, width, height);
    ctx.save();
    ctx.strokeStyle = '#203550';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let column = 1; column < 8; column++) {
      const x = width * column / 8;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let row = 1; row < 10; row++) {
      const y = height * row / 10;
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();
    const paddleWidth = RULES.paddleWidth * width;
    const paddleHeight = Math.max(5, height * 0.014);
    ctx.fillStyle = '#7cf5ed';
    ctx.shadowColor = '#7cf5ed';
    ctx.shadowBlur = 12;
    ctx.fillRect((state.paddleX - RULES.paddleWidth / 2) * width,
      RULES.paddleY * height, paddleWidth, paddleHeight);
    ctx.fillStyle = '#ffacd8';
    ctx.shadowColor = '#ffacd8';
    ctx.beginPath();
    // 使用归一化横纵半径，与核心的碰撞区域保持一致。
    ctx.ellipse(state.ball.x * width, state.ball.y * height,
      RULES.ballRadius * width, RULES.ballRadius * height, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    if (state.status !== GAME_STATES.RUNNING) {
      ctx.fillStyle = '#091326cc';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#f2f7ff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${Math.max(14, width * 0.065)}px sans-serif`;
      const label = state.status === GAME_STATES.READY ? '准备接住霓虹' :
        state.status === GAME_STATES.PAUSED ? '已暂停' : '本局结束';
      ctx.fillText(label, width / 2, height * 0.44, width * 0.9);
      ctx.font = `${Math.max(11, width * 0.038)}px sans-serif`;
      const detail = state.status === GAME_STATES.READY ? '点击下方开始游戏' :
        state.status === GAME_STATES.PAUSED ? '点击继续游戏，回到挑战' : `最终分数 ${state.score} · 重新开始再挑战`;
      ctx.fillText(detail, width / 2, height * 0.53, width * 0.9);
    }
    ctx.restore();
  }

  function resize() {
    if (destroyed) return;
    const rect = canvas.getBoundingClientRect();
    width = Math.max(1, canvas.clientWidth || rect.width || 480);
    height = Math.max(1, canvas.clientHeight || rect.height || width * 4 / 3);
    const ratio = Math.min(3, Math.max(1, win.devicePixelRatio || 1));
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    ctx.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
    draw();
  }

  function stopLoop() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    previousTime = null;
  }

  function schedule() {
    if (!destroyed && frame === null && state.status === GAME_STATES.RUNNING) {
      frame = win.requestAnimationFrame(tick);
    }
  }

  function tick(timestamp) {
    frame = null;
    if (destroyed || state.status !== GAME_STATES.RUNNING) return;
    // 长任务之后不追赶整段停顿，避免恢复一帧便漏接。
    const delta = previousTime === null ? 0 : Math.min(0.05, Math.max(0, (timestamp - previousTime) / 1000));
    previousTime = timestamp;
    const old = state;
    state = updateGame(state, { direction: Number(held(1)) - Number(held(-1)) }, delta);
    if (state.status === GAME_STATES.GAME_OVER) {
      clearInput();
      previousTime = null;
      announce(`生命耗尽，本局结束！最终分数 ${state.score}。点击“重新开始”再次挑战。`);
    } else if (state.lives < old.lives) {
      announce(`漏接了能量球，剩余 ${state.lives} 条生命，连击已重置。`);
    } else if (state.score > old.score) {
      announce(`接球成功！连续接球 ${state.combo} 次，当前分数 ${state.score}。`);
    }
    syncUI();
    draw();
    schedule();
  }

  function begin() {
    if (destroyed || doc.hidden) return;
    const next = startGame(state);
    if (next === state) return;
    clearInput();
    state = next;
    previousTime = null;
    announce('游戏进行中：按住左右方向键、A / D 或下方方向按钮移动挡板。');
    syncUI();
    resize();
    schedule();
  }

  function pause(message = '游戏已暂停，点击“继续游戏”恢复。') {
    clearInput();
    stopLoop();
    if (state.status !== GAME_STATES.RUNNING) return;
    state = pauseGame(state);
    announce(message);
    syncUI();
    draw();
  }

  listen(elements.start, 'click', begin);
  listen(elements.pause, 'click', () => {
    if (state.status === GAME_STATES.PAUSED) begin();
    else pause();
  });
  listen(elements.restart, 'click', () => {
    stopLoop();
    clearInput();
    state = restartGame();
    syncUI();
    announce('本局已重置。点击“开始游戏”开始新的挑战。');
    resize();
  });

  const directionCodes = { ArrowLeft: -1, KeyA: -1, ArrowRight: 1, KeyD: 1 };
  function inputTarget(target) {
    return target === canvas || target === elements.left || target === elements.right;
  }
  listen(win, 'keydown', event => {
    if (state.status !== GAME_STATES.RUNNING || event.altKey || event.ctrlKey ||
        event.metaKey || event.isComposing || !inputTarget(event.target)) return;
    let direction = directionCodes[event.code];
    if ((event.code === 'Space' || event.code === 'Enter') && event.target !== canvas) {
      direction = event.target === elements.left ? -1 : 1;
    }
    if (!direction) return;
    event.preventDefault();
    keys.set(event.code, direction);
    syncInput();
  });
  listen(win, 'keyup', event => {
    if (!keys.has(event.code)) return;
    event.preventDefault();
    keys.delete(event.code);
    syncInput();
  });
  listen(doc, 'focusout', event => {
    if (inputTarget(event.target)) clearInput();
  });

  for (const [button, direction] of [[elements.left, -1], [elements.right, 1]]) {
    listen(button, 'pointerdown', event => {
      if (state.status !== GAME_STATES.RUNNING || event.button !== 0) return;
      event.preventDefault();
      releasePointer(event.pointerId);
      pointers.set(event.pointerId, { button, direction });
      try { button.setPointerCapture(event.pointerId); } catch (_) { /* 全局释放仍生效。 */ }
      syncInput();
    });
    listen(button, 'lostpointercapture', event => {
      releasePointer(event.pointerId);
      syncInput();
    });
    listen(button, 'contextmenu', event => event.preventDefault());
    // 辅助技术生成的无指针 click 提供一步移动，不遗留持续输入。
    listen(button, 'click', event => {
      if (event.detail !== 0 || state.status !== GAME_STATES.RUNNING || held(direction)) return;
      state = { ...state, paddleX: Math.max(RULES.paddleWidth / 2,
        Math.min(1 - RULES.paddleWidth / 2, state.paddleX + direction * 0.06)) };
      draw();
    });
  }
  function endPointer(event) {
    releasePointer(event.pointerId);
    syncInput();
  }
  listen(win, 'pointerup', endPointer);
  listen(win, 'pointercancel', endPointer);
  listen(win, 'blur', () => pause('窗口已失去焦点，游戏自动暂停。点击“继续游戏”恢复。'));
  listen(doc, 'visibilitychange', () => {
    if (doc.hidden) pause('页面已切到后台，游戏自动暂停。点击“继续游戏”恢复。');
  });
  listen(win, 'resize', resize);
  if (typeof win.ResizeObserver === 'function') {
    observer = new win.ResizeObserver(resize);
    observer.observe(canvas);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopLoop();
    clearInput();
    state = pauseGame(state);
    if (observer) observer.disconnect();
    for (const remove of removers) remove();
    controllers.delete(canvas);
  }
  listen(win, 'pagehide', event => {
    // 往返缓存保留控制器，但绝不在恢复页面时自动开始运动。
    if (event.persisted) pause();
    else destroy();
  });
  listen(win, 'pageshow', resize);

  const controller = Object.freeze({ destroy });
  controllers.set(canvas, controller);
  elements.status.setAttribute('role', 'status');
  elements.status.setAttribute('aria-live', 'polite');
  announce('准备就绪，点击“开始游戏”。');
  syncInput();
  syncUI();
  resize();
  return controller;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initializeNeonCatch(document), { once: true });
  } else {
    initializeNeonCatch(document);
  }
}
