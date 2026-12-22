import * as core from './dinosaur-delivery-core.mjs';

const controllers = new WeakMap();
const names = ['canvas', 'start', 'pause', 'restart', 'progress', 'collected',
  'collisions', 'score', 'status', 'result'];
const WIDTH = 960;
const HEIGHT = 420;
const SCALE_X = WIDTH / core.RULES.width;
const SCALE_Y = HEIGHT / core.RULES.height;

export function initializeDinosaurDelivery(doc = globalThis.document) {
  if (!doc || !doc.defaultView) return null;
  const win = doc.defaultView;
  const elements = Object.fromEntries(names.map(name => [name,
    doc.querySelector(`[data-dinosaur-${name}], #dinosaur-${name}`)
  ]));
  if (names.some(name => !elements[name])) return null;
  const { canvas } = elements;
  if (controllers.has(canvas)) return controllers.get(canvas);

  let ctx;
  try { ctx = canvas.getContext('2d'); } catch (_) { return null; }
  if (!ctx || typeof win.requestAnimationFrame !== 'function' || typeof win.cancelAnimationFrame !== 'function') return null;

  const { GAME_STATES, RULES } = core;
  const { READY, RUNNING, PAUSED, FINISHED } = GAME_STATES;
  const routeOptions = { distanceTarget: RULES.targetDistance };
  const route = state => ({
    ...state,
    obstacles: [
      core.createObstacle('rock', 600),
      core.createObstacle('stump', 1120),
      core.createObstacle('pterodactyl', 1660),
      core.createObstacle('rock', 2190),
      core.createObstacle('stump', 2630)
    ],
    parcels: [
      core.createParcel(430, 230),
      core.createParcel(900, 220),
      core.createParcel(1450, 220),
      core.createParcel(2010, 230),
      core.createParcel(2500, 220)
    ]
  });
  let state = route(core.createInitialState(routeOptions));
  let frame = null;
  let previousTime = null;
  let destroyed = false;
  let jumpRequested = false;
  let spaceHeld = false;
  let pointerHeld = false;
  let observer = null;
  const removers = [];

  function listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    removers.push(() => target.removeEventListener(type, handler, options));
  }
  function write(element, value) {
    const text = String(value);
    if (element.textContent !== text) element.textContent = text;
    if (element.tagName === 'OUTPUT') element.value = text;
  }
  function announce(message) { write(elements.status, message); }
  function isFinished() { return state.status === FINISHED; }

  function syncUI() {
    write(elements.collected, state.delivered);
    write(elements.collisions, state.collisions);
    write(elements.score, state.score);
    const percent = Math.round(core.getProgress(state) * 100);
    elements.progress.max = 100;
    elements.progress.value = percent;
    elements.progress.setAttribute('aria-label', `配送进度 ${percent}%`);
    const progressText = doc.querySelector('[data-dino-progress-text]');
    if (progressText) write(progressText, `${percent}%`);
    elements.start.disabled = state.status !== READY;
    elements.pause.disabled = state.status !== RUNNING && state.status !== PAUSED;
    elements.pause.textContent = state.status === PAUSED ? '继续游戏' : '暂停';
    elements.pause.setAttribute('aria-pressed', String(state.status === PAUSED));
    elements.result.hidden = !isFinished();
    if (isFinished()) {
      const result = core.getResult(state);
      write(doc.querySelector('[data-dino-result-title]'), '配送完成');
      write(doc.querySelector('[data-dino-result-summary]'), `抵达终点！本局送达 ${result.delivered} 件包裹，碰撞 ${result.collisions} 次。`);
      write(doc.querySelector('[data-dino-result-delivered]'), result.delivered);
      write(doc.querySelector('[data-dino-result-collisions]'), result.collisions);
      write(doc.querySelector('[data-dino-result-score]'), result.score);
      const rating = result.score >= 700 ? '五星配送' : result.score >= 450 ? '准时送达' : result.score >= 200 ? '继续加油' : '安全抵达';
      write(doc.querySelector('[data-dino-result-rating]'), rating);
    }
  }

  function oval(x, y, rx, ry, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  function polygon(points, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    points.forEach(([x, y], index) => index ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.closePath();
    ctx.fill();
  }
  function parcel(x, y, width = 30, height = 26) {
    ctx.fillStyle = '#e9ad64';
    ctx.fillRect(x, y, width, height);
    ctx.strokeStyle = '#744527';
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y, width, height);
    ctx.fillStyle = '#fff0b8';
    ctx.fillRect(x + width * 0.43, y, width * 0.15, height);
    ctx.fillStyle = '#fff9ec';
    ctx.fillRect(x + width * 0.65, y + height * 0.55, width * 0.24, height * 0.2);
  }
  function obstacle(item) {
    const x = item.x * SCALE_X;
    const y = item.y * SCALE_Y;
    const width = item.width * SCALE_X;
    const height = item.height * SCALE_Y;
    ctx.save();
    if (item.hit) ctx.globalAlpha = 0.45;
    if (item.type === 'stump') {
      ctx.fillStyle = '#925437';
      ctx.fillRect(x, y + height * 0.18, width, height * 0.82);
      oval(x + width * 0.84, y + height * 0.59, width * 0.16, height * 0.41, '#dba46a');
      ctx.strokeStyle = '#75452d';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(x + width * 0.84, y + height * 0.59, width * 0.08, height * 0.25, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#78c979';
      ctx.fillRect(x + 4, y + height * 0.17, width * 0.45, 5);
    } else if (item.type === 'pterodactyl') {
      oval(x + width / 2, y + height * 0.5, width * 0.18, height * 0.24, '#e786a8');
      polygon([[x + width * 0.42, y + height * 0.45], [x + width * 0.02, y + height * 0.03],
        [x + width * 0.2, y + height * 0.62], [x + width * 0.46, y + height * 0.62]], '#bb668e');
      polygon([[x + width * 0.56, y + height * 0.45], [x + width * 0.98, y + height * 0.03],
        [x + width * 0.8, y + height * 0.62], [x + width * 0.54, y + height * 0.62]], '#bb668e');
      polygon([[x + width * 0.63, y + height * 0.43], [x + width, y + height * 0.48],
        [x + width * 0.63, y + height * 0.55]], '#f4c15b');
      oval(x + width * 0.59, y + height * 0.42, 2.5, 2.5, '#20394d');
    } else {
      polygon([[x, y + height], [x + width * 0.08, y + height * 0.4],
        [x + width * 0.4, y], [x + width * 0.78, y + height * 0.14], [x + width, y + height]], '#8198ad');
      polygon([[x + width * 0.08, y + height * 0.4], [x + width * 0.4, y],
        [x + width * 0.53, y + height * 0.55]], '#b6c8d5');
    }
    ctx.restore();
  }

  function draw() {
    ctx.setTransform(canvas.width / WIDTH, 0, 0, canvas.height / HEIGHT, 0, 0);
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = '#cceee4';
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    oval(794, 69, 33, 33, '#ffe7ad');
    const distance = state.distance * SCALE_X;
    for (let layer = 0; layer < 2; layer++) {
      const spacing = layer ? 195 : 140;
      const offset = distance * (layer ? 0.3 : 0.12) % spacing;
      for (let i = -1; i < WIDTH / spacing + 1; i++) {
        const x = i * spacing - offset;
        const base = 320 - (layer ? 0 : 35);
        const tall = (layer ? 170 : 125) + (i % 3) * 15;
        ctx.fillStyle = layer ? '#37635d' : '#254b51';
        ctx.fillRect(x + 22, base - tall, 15, tall);
        oval(x + 29, base - tall, layer ? 74 : 56, 38, layer ? '#428777' : '#2d5d63');
        oval(x - 10, base - tall + 18, 45, 28, layer ? '#4b9680' : '#2d5d63');
      }
    }
    ctx.fillStyle = '#56816b';
    ctx.fillRect(0, 320, WIDTH, HEIGHT - 320);
    ctx.fillStyle = '#bca37b';
    ctx.fillRect(0, 330, WIDTH, 55);
    for (let i = 0; i < 24; i++) {
      const x = ((i * 71 - distance * 0.8) % (WIDTH + 70) + WIDTH + 70) % (WIDTH + 70);
      oval(x, 352 + i % 3 * 7, 5, 2, '#8d7c61');
    }

    for (const item of state.obstacles) {
      const screenX = item.x * SCALE_X;
      if (screenX + item.width * SCALE_X > -20 && screenX < WIDTH + 20) obstacle(item);
    }
    for (const item of state.parcels) {
      parcel(item.x * SCALE_X, item.y * SCALE_Y, item.width * SCALE_X, item.height * SCALE_Y);
    }
    const finishX = (RULES.playerX + state.distanceTarget - state.distance) * SCALE_X;
    if (finishX < WIDTH + 120) {
      ctx.fillStyle = '#f5ebd4';
      ctx.fillRect(finishX, 188, 7, 132);
      polygon([[finishX + 7, 188], [finishX + 90, 211], [finishX + 7, 234]], '#ffc48c');
      ctx.fillStyle = '#20394d';
      ctx.font = 'bold 16px sans-serif';
      ctx.fillText('终点', finishX + 17, 215);
    }

    const px = RULES.playerX * SCALE_X;
    const py = state.playerY * SCALE_Y;
    oval(px + 9, py + 55, 7, 7, '#28314a');
    oval(px + 48, py + 55, 7, 7, '#28314a');
    oval(px + 9, py + 55, 3, 3, '#ffd6a0');
    oval(px + 48, py + 55, 3, 3, '#ffd6a0');
    ctx.fillStyle = '#f48db5';
    ctx.fillRect(px - 2, py + 43, 65, 7);
    polygon([[px + 16, py + 31], [px - 25, py + 13], [px - 7, py + 39]], '#73cf9f');
    oval(px + 24, py + 14, 24, 29, '#73cf9f');
    oval(px + 44, py - 16, 22, 22, '#85e1ae');
    oval(px + 60, py - 8, 18, 12, '#85e1ae');
    oval(px + 51, py - 23, 4, 5, '#142c45');
    oval(px + 65, py - 7, 4, 3, '#f4adc0');
    for (let i = 0; i < 3; i++) polygon([[px + 3, py - 5 + i * 12], [px - 6, py - 9 + i * 12], [px + 3, py + 5 + i * 12]], '#ffa6bd');
    ctx.fillStyle = '#58b98c';
    ctx.fillRect(px + 17, py + 32, 12, 13);
    ctx.fillRect(px + 35, py + 33, 13, 12);
    parcel(px - 7, py + 2, 24, 27);

    if (state.status !== RUNNING) {
      ctx.fillStyle = '#101d38aa';
      ctx.fillRect(0, 0, WIDTH, HEIGHT);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fff0cd';
      ctx.font = 'bold 30px sans-serif';
      ctx.fillText(state.status === READY ? '恐龙快递员' : state.status === PAUSED ? '配送已暂停' : '包裹送达！', WIDTH / 2, 160);
      ctx.font = '18px sans-serif';
      ctx.fillText(state.status === READY ? '点击开始 · 空格或轻点画面跳跃' : state.status === PAUSED ? '点击“继续游戏”回到森林' : `送达 ${state.delivered} 件 · 碰撞 ${state.collisions} 次 · ${state.score} 分`, WIDTH / 2, 202);
      ctx.fillText('捡起纸箱，跳过岩石、树桩与翼龙', WIDTH / 2, 237);
      ctx.textAlign = 'start';
    }
  }

  function resize() {
    if (destroyed) return;
    const width = canvas.getBoundingClientRect().width || WIDTH;
    const ratio = Math.min(3, Math.max(1, win.devicePixelRatio || 1));
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(width * HEIGHT / WIDTH * ratio);
    draw();
  }
  function clearInput() { jumpRequested = false; spaceHeld = false; pointerHeld = false; }
  function stopLoop() {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    previousTime = null;
  }
  function schedule() {
    if (!destroyed && state.status === RUNNING && frame === null) frame = win.requestAnimationFrame(tick);
  }
  function tick(timestamp) {
    frame = null;
    if (destroyed || state.status !== RUNNING) return;
    const delta = previousTime === null ? 0 : Math.min(0.05, Math.max(0, (timestamp - previousTime) / 1000));
    previousTime = timestamp;
    if (delta > 0) {
      const oldDelivered = state.delivered;
      const oldCollisions = state.collisions;
      state = core.updateGame(state, { jump: jumpRequested }, delta);
      jumpRequested = false;
      if (state.status === FINISHED) announce(`到达终点！送达 ${state.delivered} 件，碰撞 ${state.collisions} 次，得分 ${state.score}。`);
      else if (state.collisions > oldCollisions) announce(`碰到障碍了！累计碰撞 ${state.collisions} 次，继续加油。`);
      else if (state.delivered > oldDelivered) announce(`收集成功！已装好 ${state.delivered} 件包裹。`);
    }
    syncUI();
    draw();
    schedule();
  }
  function begin() {
    if (destroyed || doc.hidden || (state.status !== READY && state.status !== PAUSED)) return;
    clearInput();
    state = core.startGame(state);
    previousTime = null;
    announce('配送中：按空格或轻点游戏画面跳跃，收集包裹并避开障碍。');
    syncUI();
    draw();
    canvas.focus({ preventScroll: true });
    schedule();
  }
  function pause(message = '已暂停，点击“继续游戏”恢复配送。') {
    clearInput();
    stopLoop();
    if (state.status !== RUNNING) return;
    state = core.pauseGame(state);
    announce(message);
    syncUI();
    draw();
  }
  function jump() { if (!destroyed && state.status === RUNNING && !doc.hidden) jumpRequested = true; }

  listen(elements.start, 'click', begin);
  listen(elements.pause, 'click', () => state.status === PAUSED ? begin() : pause());
  listen(elements.restart, 'click', () => {
    stopLoop();
    clearInput();
    state = route(core.restartGame(state));
    announce('已重置。点击“开始游戏”重新配送。');
    syncUI();
    draw();
  });
  function controlTarget(target) {
    return target && typeof target.closest === 'function' && target.closest('button, a, input, textarea, select, summary, [contenteditable="true"], [role="button"]');
  }
  listen(win, 'keydown', event => {
    if (!(event.code === 'Space' || event.key === ' ') || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || controlTarget(event.target) || state.status !== RUNNING) return;
    event.preventDefault();
    if (spaceHeld || event.repeat) return;
    spaceHeld = true;
    jump();
  });
  listen(win, 'keyup', event => { if (event.code === 'Space' || event.key === ' ') spaceHeld = false; });
  canvas.style.touchAction = 'manipulation';
  if ('PointerEvent' in win) {
    listen(canvas, 'pointerdown', event => {
      if (event.button !== 0 || event.isPrimary === false || pointerHeld || state.status !== RUNNING) return;
      event.preventDefault();
      pointerHeld = true;
      canvas.focus({ preventScroll: true });
      jump();
    });
    listen(win, 'pointerup', () => { pointerHeld = false; });
    listen(win, 'pointercancel', () => { pointerHeld = false; });
    listen(canvas, 'click', event => { if (event.detail === 0) jump(); });
  } else {
    listen(canvas, 'click', event => {
      if (event.button !== 0) return;
      canvas.focus({ preventScroll: true });
      jump();
    });
  }
  listen(canvas, 'contextmenu', event => event.preventDefault());
  listen(win, 'blur', () => pause('窗口失去焦点，已自动暂停。'));
  listen(doc, 'visibilitychange', () => { if (doc.hidden) pause('页面进入后台，已自动暂停。'); });
  listen(win, 'resize', resize);
  if (typeof win.ResizeObserver === 'function') {
    observer = new win.ResizeObserver(resize);
    observer.observe(canvas);
  }
  function destroy() {
    if (destroyed) return;
    pause();
    destroyed = true;
    stopLoop();
    clearInput();
    if (observer) observer.disconnect();
    removers.forEach(remove => remove());
    controllers.delete(canvas);
  }
  listen(win, 'pagehide', event => event.persisted ? pause() : destroy());
  listen(win, 'pageshow', resize);
  canvas.tabIndex = 0;
  elements.result.setAttribute('role', 'region');
  const controller = Object.freeze({ destroy, getState: () => JSON.parse(JSON.stringify(state)) });
  controllers.set(canvas, controller);
  announce('新手说明：点击“开始游戏”，按空格或轻点画面跳跃。收集纸箱，避开岩石、树桩和翼龙；送达越多、碰撞越少，评分越高。');
  syncUI();
  resize();
  return controller;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initializeDinosaurDelivery(document), { once: true });
  } else {
    initializeDinosaurDelivery(document);
  }
}
