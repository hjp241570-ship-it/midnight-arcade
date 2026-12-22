import {
  createInitialState, startGame, updateGame, pauseGame, resumeGame,
  restartGame, reelIn, GAME_STATES, RULES, TARGET_TYPES
} from './penguin-fishing-core.mjs';

export const STORAGE_KEY = 'midnight-arcade:penguin-fishing:best-score';
const controllers = new WeakMap();

export function initializePenguinFishing(doc = globalThis.document) {
  const win = doc?.defaultView;
  if (!win) return null;
  const names = ['stage', 'canvas', 'score', 'catches', 'time', 'best', 'status',
    'reel', 'start', 'pause', 'restart', 'result', 'final-score', 'final-catches', 'final-best'];
  const el = Object.fromEntries(names.map(name =>
    [name, doc.querySelector(`[data-penguin-fishing-${name}]`)]));
  if (Object.values(el).some(value => !value)) return null;
  const { canvas } = el;
  if (controllers.has(canvas)) return controllers.get(canvas);
  let ctx;
  try { ctx = canvas.getContext('2d'); } catch { return null; }
  if (!ctx || typeof win.requestAnimationFrame !== 'function' ||
      typeof win.cancelAnimationFrame !== 'function') return null;

  function readBest() {
    try {
      const raw = win.localStorage.getItem(STORAGE_KEY);
      if (raw === null || raw.trim() === '') return 0;
      const value = Number(raw);
      return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    } catch { return 0; }
  }

  let savedBest = readBest();
  let state = createInitialState({ highScore: savedBest });
  let destroyed = false;
  let frame = null;
  let observer = null;
  let lastClock = 0;
  let feedback = '准备就绪，点击“开始游戏”，和企鹅一起钓鱼吧！';
  const removers = [];
  const W = 800;
  const H = 600;

  // 核心时钟与所有操作共用同一单调时间基准，暂停不计入局时。
  function now() {
    const value = win.performance?.now ? win.performance.now() : Date.now();
    lastClock = Math.max(lastClock, Number.isFinite(value) ? value : lastClock);
    return lastClock;
  }

  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    removers.push(() => target.removeEventListener(type, handler, options));
  }

  function write(element, value) {
    const text = String(value);
    if (element.textContent !== text) element.textContent = text;
    if (element.tagName === 'OUTPUT' && element.value !== text) element.value = text;
  }

  function persistBest() {
    const best = Math.max(state.highScore, readBest());
    if (best !== state.highScore) state = { ...state, highScore: best };
    if (best <= savedBest) return;
    savedBest = best;
    try { win.localStorage.setItem(STORAGE_KEY, String(best)); }
    catch { /* 隐私模式或配额受限时保留本页内存纪录，不中断游戏。 */ }
  }

  function syncUI() {
    const running = state.status === GAME_STATES.RUNNING;
    const paused = state.status === GAME_STATES.PAUSED;
    const ended = state.status === GAME_STATES.GAME_OVER;
    el.stage.dataset.state = state.status;
    write(el.score, state.score);
    write(el.catches, state.fishCaught);
    write(el.time, Math.ceil(state.timeRemaining));
    write(el.best, state.highScore);
    write(el.status, feedback);
    el.start.disabled = state.status !== GAME_STATES.READY;
    el.pause.disabled = !running && !paused;
    el.reel.disabled = !running;
    write(el.pause, paused ? '继续游戏' : '暂停');
    el.pause.setAttribute('aria-pressed', String(paused));
    el.pause.setAttribute('aria-label', paused ? '继续企鹅钓鱼游戏' : '暂停企鹅钓鱼游戏');
    for (const name of ['start', 'pause', 'restart', 'reel']) {
      el[name].setAttribute('aria-disabled', String(el[name].disabled));
    }
    el.result.hidden = !ended;
    if (ended) {
      write(el['final-score'], state.score);
      write(el['final-catches'], state.fishCaught);
      write(el['final-best'], state.highScore);
    }
  }

  function ellipse(x, y, rx, ry, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  function polygon(points, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(...points[0]);
    for (const point of points.slice(1)) ctx.lineTo(...point);
    ctx.closePath();
    ctx.fill();
  }

  function drawTarget(target) {
    const x = target.x * W;
    const y = target.y * H;
    const inRange = Math.hypot(target.x - RULES.hookX, target.y - RULES.hookY) <= RULES.hookRange;
    if (inRange) {
      ctx.strokeStyle = '#fff8ba';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(x, y, 42, 30, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(target.direction, 1);
    if (target.type === TARGET_TYPES.TRASH) {
      ctx.rotate(-0.2);
      ctx.fillStyle = '#8ba7b4';
      ctx.fillRect(-18, -17, 36, 34);
      ellipse(0, -17, 18, 5, '#d4e4e6');
      ellipse(0, 17, 18, 5, '#617f90');
      ctx.fillStyle = '#b8d3d9';
      ctx.fillRect(-10, -9, 20, 17);
      ctx.strokeStyle = '#617f90';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(-5, -6); ctx.lineTo(5, 5); ctx.stroke();
    } else {
      const color = target.fishId === 'clownfish' ? '#ff9a57' :
        target.fishId === 'pufferfish' ? '#f5d365' : '#7bafff';
      polygon([[-20, 0], [-43, -19], [-43, 19]], color);
      ellipse(0, 0, 29, target.fishId === 'pufferfish' ? 23 : 17, color);
      polygon([[-9, -12], [0, -26], [13, -12]], color);
      if (target.fishId === 'clownfish') {
        ctx.fillStyle = '#fff5df';
        ctx.fillRect(-14, -13, 6, 26);
        ctx.fillRect(3, -15, 6, 30);
      }
      if (target.fishId === 'pufferfish') {
        for (const [px, py] of [[-14, -8], [-7, 9], [5, -12], [10, 7]]) {
          ellipse(px, py, 2, 2, '#c19540');
        }
      }
      ellipse(17, -4, 5, 6, '#fff');
      ellipse(19, -4, 2.5, 3, '#173f58');
      ellipse(23, 6, 4, 2, '#ef7e89');
    }
    ctx.restore();
    ctx.fillStyle = '#123e5b';
    ctx.font = 'bold 15px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`${target.points > 0 ? '+' : ''}${target.points}`, x, y + 39);
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#c9f3ff';
    ctx.fillRect(0, 0, W, H);
    ellipse(682, 65, 36, 36, '#fff0a8');
    polygon([[0, 173], [94, 65], [191, 173]], '#ecfbff');
    polygon([[573, 176], [704, 91], [800, 176]], '#ecfbff');
    ctx.fillStyle = '#65cee7';
    ctx.fillRect(0, 205, W, H - 205);
    ctx.fillStyle = '#46b3d4';
    ctx.fillRect(0, 400, W, 200);
    // 固定装饰不依赖墙钟，暂停时整个场景保持静止。
    ctx.strokeStyle = '#b1eff5';
    ctx.lineWidth = 2;
    for (let i = 0; i < 13; i++) {
      const x = 35 + (i * 97) % 740;
      const y = 268 + (i * 53) % 290;
      ctx.beginPath(); ctx.arc(x, y, 3 + i % 4, 0, Math.PI * 2); ctx.stroke();
    }
    polygon([[0, 186], [275, 186], [333, 211], [287, 244], [0, 236]], '#a7dfec');
    polygon([[0, 172], [269, 172], [326, 200], [278, 221], [0, 211]], '#f7fdff');
    polygon([[631, 193], [800, 180], [800, 226], [674, 231]], '#e7faff');

    // 脚掌、身体、白肚皮、脸、翅膀与围巾组成原创企鹅。
    ellipse(161, 194, 25, 9, '#ffb35a');
    ellipse(210, 194, 25, 9, '#ffb35a');
    ellipse(185, 143, 49, 58, '#24465f');
    ellipse(188, 154, 34, 43, '#fffdf1');
    ellipse(185, 99, 38, 35, '#24465f');
    ellipse(172, 103, 17, 23, '#fffdf1');
    ellipse(199, 103, 17, 23, '#fffdf1');
    ellipse(174, 99, 3.5, 5, '#203e54');
    ellipse(200, 99, 3.5, 5, '#203e54');
    polygon([[181, 108], [201, 108], [191, 120]], '#ffb35a');
    ellipse(164, 112, 7, 4, '#ffa7b5');
    ellipse(209, 112, 7, 4, '#ffa7b5');
    ellipse(143, 145, 12, 31, '#24465f');
    polygon([[214, 131], [254, 145], [247, 158], [213, 152]], '#24465f');
    ctx.fillStyle = '#ff879f';
    ctx.fillRect(151, 124, 69, 10);
    ctx.fillRect(155, 132, 13, 28);
    // 鱼竿与鱼线终点严格采用核心归一化坐标。
    const hx = RULES.hookX * W;
    const hy = RULES.hookY * H;
    ctx.strokeStyle = '#947058'; ctx.lineWidth = 6;
    ctx.beginPath(); ctx.moveTo(238, 151); ctx.quadraticCurveTo(332, 61, hx, 119); ctx.stroke();
    ctx.strokeStyle = '#faffff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(hx, 119); ctx.lineTo(hx, hy); ctx.stroke();
    ctx.save();
    ctx.setLineDash([6, 7]);
    ctx.strokeStyle = '#e6fbff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(hx, hy, RULES.hookRange * W, RULES.hookRange * H, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
    ctx.strokeStyle = '#345b70'; ctx.lineWidth = 5;
    ctx.beginPath(); ctx.moveTo(hx, hy - 16); ctx.lineTo(hx, hy);
    ctx.arc(hx - 9, hy, 9, 0, Math.PI); ctx.lineTo(hx - 18, hy - 7); ctx.stroke();
    ctx.fillStyle = '#16475e';
    ctx.textAlign = 'center'; ctx.font = 'bold 16px sans-serif';
    ctx.fillText('钓钩范围', hx, hy - RULES.hookRange * H - 12);
    state.targets.forEach(drawTarget);
    if (state.status !== GAME_STATES.RUNNING) {
      ctx.fillStyle = '#ecfbffed';
      ctx.fillRect(238, 243, 324, 58);
      ctx.fillStyle = '#24465f';
      ctx.font = 'bold 24px sans-serif';
      const label = state.status === GAME_STATES.READY ? '企鹅准备好啦！' :
        state.status === GAME_STATES.PAUSED ? '休息一下 · 已暂停' : '本局结束 · 查看下方鱼获';
      ctx.fillText(label, W / 2, 280, 310);
    }
  }

  function resize() {
    if (destroyed) return;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, canvas.clientWidth || rect.width || W);
    const height = Math.max(1, canvas.clientHeight || rect.height || width * H / W);
    const ratio = Math.min(3, Math.max(1, win.devicePixelRatio || 1));
    const pw = Math.round(width * ratio);
    const ph = Math.round(height * ratio);
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    ctx.setTransform(pw / W, 0, 0, ph / H, 0, 0);
    draw();
  }

  function stopLoop() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
  }

  function schedule() {
    if (!destroyed && frame === null && state.status === GAME_STATES.RUNNING) {
      frame = win.requestAnimationFrame(tick);
    }
  }

  function commit(next) {
    const justEnded = state.status !== GAME_STATES.GAME_OVER && next.status === GAME_STATES.GAME_OVER;
    state = next;
    if (justEnded) {
      stopLoop();
      feedback = `时间到！总分 ${state.score}，钓到 ${state.fishCaught} 条鱼，最高纪录 ${state.highScore}。`;
    }
    persistBest();
    syncUI();
    draw();
    if (justEnded) {
      try { el.result.focus({ preventScroll: true }); } catch { /* 无焦点支持时仍显示结果。 */ }
    }
  }

  function tick() {
    frame = null;
    if (destroyed || state.status !== GAME_STATES.RUNNING) return;
    commit(updateGame(state, now()));
    schedule();
  }

  function begin() {
    if (destroyed || doc.hidden) return;
    if (state.status !== GAME_STATES.READY && state.status !== GAME_STATES.PAUSED) return;
    feedback = '看准虚线钓钩范围，点击画布、收竿按钮或在画布上按空格！';
    commit(state.status === GAME_STATES.PAUSED ? resumeGame(state, now()) : startGame(state, now()));
    schedule();
    try { canvas.focus({ preventScroll: true }); } catch { /* 点击操作仍可使用。 */ }
  }

  function pause(message = '游戏已暂停，点击“继续游戏”恢复。') {
    if (destroyed || state.status !== GAME_STATES.RUNNING) return;
    stopLoop();
    feedback = message;
    commit(pauseGame(state, now()));
  }

  function restart() {
    if (destroyed) return;
    stopLoop();
    persistBest();
    feedback = '新的一局开始啦！看准钓钩范围再收竿。';
    const fresh = restartGame(state);
    commit(doc.hidden ? fresh : startGame(fresh, now()));
    if (doc.hidden) {
      feedback = '本局已重置，返回页面后点击“开始游戏”。';
      syncUI();
    }
    schedule();
  }

  function reel() {
    if (destroyed || doc.hidden || state.status !== GAME_STATES.RUNNING) return;
    const result = reelIn(state, now());
    const hit = result.hitTarget;
    feedback = hit ? (result.caught
      ? `钓到${hit.name}！+${hit.points} 分。`
      : `钓到垃圾，${hit.points} 分。下次小心！`)
      : '这次没有钓到，等目标进入虚线范围再试试！';
    commit(result.nextState);
    schedule();
  }

  // click 同时支持鼠标、触摸合成点击和辅助技术，不叠加 touchend 避免双收竿。
  listen(canvas, 'click', reel);
  listen(el.reel, 'click', reel);
  listen(el.start, 'click', begin);
  listen(el.pause, 'click', () => {
    if (state.status === GAME_STATES.PAUSED) begin();
    else pause();
  });
  listen(el.restart, 'click', restart);
  listen(canvas, 'keydown', event => {
    if ((event.code !== 'Space' && event.key !== ' ') || event.altKey ||
        event.ctrlKey || event.metaKey || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat) reel();
  });
  listen(win, 'blur', () => pause('窗口失去焦点，游戏已自动暂停。点击“继续游戏”恢复。'));
  listen(doc, 'visibilitychange', () => {
    if (doc.hidden) pause('页面进入后台，游戏已自动暂停。点击“继续游戏”恢复。');
  });
  listen(win, 'resize', resize, { passive: true });
  if (typeof win.ResizeObserver === 'function') {
    observer = new win.ResizeObserver(resize);
    observer.observe(canvas);
  }
  listen(win, 'storage', event => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    const best = readBest();
    savedBest = Math.max(savedBest, best);
    state = { ...state, highScore: Math.max(state.highScore, best) };
    syncUI();
  });

  function destroy() {
    if (destroyed) return;
    if (state.status === GAME_STATES.RUNNING) pause();
    destroyed = true;
    stopLoop();
    if (observer) observer.disconnect();
    for (const remove of removers) remove();
    controllers.delete(canvas);
  }
  listen(win, 'pagehide', event => {
    if (event.persisted) pause();
    else destroy();
  });
  listen(win, 'pageshow', resize);

  const controller = Object.freeze({ destroy });
  controllers.set(canvas, controller);
  syncUI();
  resize();
  return controller;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initializePenguinFishing(document), { once: true });
  } else {
    initializePenguinFishing(document);
  }
}
