import { createAirHockey, RULES, STATES } from './air-hockey-core.mjs';

// 页面只初始化一次；重开仅重置核心，不注册监听器或创建新循环。
const canvas = document.getElementById('air-hockey-canvas');
const status = document.getElementById('status');
const startButton = document.getElementById('start');
const pauseButton = document.getElementById('pause');
const restartButton = document.getElementById('restart');
const muteButton = document.getElementById('mute');
const playerScore = document.getElementById('player-score');
const computerScore = document.getElementById('computer-score');
const bestOutput = document.getElementById('best');
let context = null;
try { context = canvas.getContext('2d'); } catch (_) { /* 可理解的无 Canvas 降级。 */ }

if (!context) {
  status.textContent = '此浏览器无法绘制球场，请使用支持 Canvas 2D 的浏览器，或通过“回首页”选择其他游戏。';
  for (const button of [startButton, pauseButton, restartButton, muteButton]) button.disabled = true;
} else {
  initialize();
}

function initialize() {
  const game = createAirHockey();
  const keys = new Set();
  const directions = new Map([
    ['ArrowLeft', [-1, 0]], ['KeyA', [-1, 0]],
    ['ArrowRight', [1, 0]], ['KeyD', [1, 0]],
    ['ArrowUp', [0, -1]], ['KeyW', [0, -1]],
    ['ArrowDown', [0, 1]], ['KeyS', [0, 1]]
  ]);
  const settingsKey = 'midnight-arcade-airhockey-muted';
  let pointerId = null;
  let muted = false;
  let audio = null;
  let audioUnavailable = false;
  let best = null;
  let uiKey = '';
  let pauseReason = '';

  try { muted = localStorage.getItem(settingsKey) === 'true'; } catch (_) {}
  try {
    const stored = window.Arcade?.getBest('airhockey');
    if (Number.isInteger(stored) && stored > 0 && stored <= RULES.winningScore) best = stored;
  } catch (_) {}
  bestOutput.textContent = best === null ? '—' : String(best);

  function updateMute() {
    muteButton.setAttribute('aria-pressed', String(muted));
    muteButton.textContent = muted ? '开启音效' : '静音';
  }

  // AudioContext 只在明确用户操作中创建/恢复；不支持时不影响玩法。
  function unlockAudio(event) {
    if (!event.isTrusted || muted || audioUnavailable) return;
    try {
      const AudioConstructor = window.AudioContext || window.webkitAudioContext;
      if (!AudioConstructor) { audioUnavailable = true; return; }
      if (!audio) audio = new AudioConstructor();
      if (audio.state === 'suspended') {
        const resumed = audio.resume();
        if (resumed?.catch) resumed.catch(() => {});
      }
    } catch (_) { audioUnavailable = true; }
  }

  function tone(frequency, duration = 0.12) {
    if (muted || !audio || audio.state !== 'running') return;
    try {
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      const now = audio.currentTime;
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(frequency, now);
      gain.gain.setValueAtTime(0.045, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
      oscillator.connect(gain);
      gain.connect(audio.destination);
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
      oscillator.start(now);
      oscillator.stop(now + duration);
    } catch (_) { /* 音效失败可继续无声游玩。 */ }
  }

  function releasePointer() {
    const old = pointerId;
    pointerId = null;
    if (old !== null) {
      try {
        if (canvas.hasPointerCapture(old)) canvas.releasePointerCapture(old);
      } catch (_) {}
    }
  }

  function clearInput() {
    keys.clear();
    releasePointer();
    game.clearInput();
  }

  function active() {
    return game.state === STATES.RUNNING || game.state === STATES.INTERMISSION;
  }

  function saveResult(snapshot) {
    best = Math.max(best ?? 0, snapshot.scores.player);
    bestOutput.textContent = String(best);
    try { window.Arcade?.saveScore('airhockey', snapshot.scores.player); } catch (_) {}
  }

  function sync() {
    const snapshot = game.getSnapshot();
    for (const event of game.drainEvents()) {
      if (event.type === 'round' || event.type === 'finish') clearInput();
      if (event.type === 'serve') tone(440);
      if (event.type === 'goal') tone(event.scorer === 'player' ? 740 : 220, 0.2);
      if (event.type === 'finish') saveResult(snapshot);
    }
    const key = [snapshot.state, snapshot.round, snapshot.scores.player,
      snapshot.scores.computer, pauseReason].join(':');
    if (key !== uiKey) {
      uiKey = key;
      playerScore.textContent = String(snapshot.scores.player);
      computerScore.textContent = String(snapshot.scores.computer);
      const paused = snapshot.state === STATES.PAUSED;
      pauseButton.disabled = !active() && !paused;
      pauseButton.textContent = paused ? '继续' : '暂停';
      startButton.disabled = snapshot.state !== STATES.READY && snapshot.state !== STATES.FINISHED;
      startButton.textContent = snapshot.state === STATES.FINISHED ? '再来一局' : '开始游戏';
      const scoreText = `你 ${snapshot.scores.player} : ${snapshot.scores.computer} 电脑`;
      if (snapshot.state === STATES.READY) {
        status.textContent = '准备就绪，点击“开始游戏”。';
      } else if (paused) {
        status.textContent = `${pauseReason || '已暂停'}，点击“继续”或聚焦球场按 P / Esc 恢复。${scoreText}。`;
      } else if (snapshot.state === STATES.FINISHED) {
        status.textContent = `${snapshot.winner === 'player' ? '你获胜了！' : '电脑获胜，再挑战一次吧！'}最终比分：${scoreText}。`;
      } else if (snapshot.state === STATES.INTERMISSION) {
        const goal = snapshot.lastScorer ? `${snapshot.lastScorer === 'player' ? '你' : '电脑'}进球！${scoreText}。` : '';
        status.textContent = `${goal}准备发球，圆盘将朝${snapshot.serveToward === 'player' ? '你的半场' : '电脑半场'}发出。`;
      } else {
        status.textContent = `比赛进行中，守住下方球门！${scoreText}。`;
      }
    }
    return snapshot;
  }

  function newGame(event, restart = false) {
    unlockAudio(event);
    if (document.hidden) return;
    clearInput();
    pauseReason = '';
    if (restart) game.restart(); else game.start();
    sync();
    canvas.focus({ preventScroll: true });
  }

  function togglePause(event) {
    unlockAudio(event);
    if (document.hidden) return;
    clearInput();
    pauseReason = '';
    game.togglePause();
    sync();
  }

  function autoPause() {
    clearInput();
    if (game.pause()) pauseReason = '离开页面，已自动暂停';
    sync();
  }

  startButton.addEventListener('click', event => newGame(event));
  restartButton.addEventListener('click', event => newGame(event, true));
  pauseButton.addEventListener('click', togglePause);
  muteButton.addEventListener('click', event => {
    muted = !muted;
    updateMute();
    try { localStorage.setItem(settingsKey, String(muted)); } catch (_) {}
    unlockAudio(event);
  });
  window.addEventListener('blur', autoPause);
  window.addEventListener('pagehide', autoPause);
  document.addEventListener('visibilitychange', () => { if (document.hidden) autoPause(); });
  canvas.addEventListener('blur', clearInput);

  function sendDirection() {
    let x = 0, y = 0;
    for (const code of keys) {
      const direction = directions.get(code);
      x += direction[0];
      y += direction[1];
    }
    game.setPlayerDirection(x, y);
  }

  canvas.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    if (directions.has(event.code)) {
      event.preventDefault();
      unlockAudio(event);
      if (active()) {
        releasePointer();
        keys.add(event.code);
        sendDirection();
      }
    } else if (event.code === 'Enter') {
      event.preventDefault();
      if (!event.repeat && (game.state === STATES.READY || game.state === STATES.FINISHED)) newGame(event);
    } else if (event.code === 'KeyP' || event.code === 'Escape') {
      event.preventDefault();
      if (!event.repeat) togglePause(event);
    }
  });
  window.addEventListener('keyup', event => {
    if (keys.delete(event.code)) sendDirection();
  });

  // rect 是 CSS 边框盒；扣除边框和内边距后才是实际画布内容。
  // 位图像素仅用于清晰绘制，指针始终直接映射到核心逻辑坐标。
  function contentBox() {
    const rect = canvas.getBoundingClientRect();
    const style = getComputedStyle(canvas);
    const number = name => parseFloat(style[name]) || 0;
    const sx = canvas.offsetWidth ? rect.width / canvas.offsetWidth : 1;
    const sy = canvas.offsetHeight ? rect.height / canvas.offsetHeight : 1;
    const left = (number('borderLeftWidth') + number('paddingLeft')) * sx;
    const right = (number('borderRightWidth') + number('paddingRight')) * sx;
    const top = (number('borderTopWidth') + number('paddingTop')) * sy;
    const bottom = (number('borderBottomWidth') + number('paddingBottom')) * sy;
    return { x: rect.left + left, y: rect.top + top,
      width: Math.max(0, rect.width - left - right),
      height: Math.max(0, rect.height - top - bottom) };
  }

  function pointAt(event) {
    const box = contentBox();
    if (!box.width || !box.height) return;
    keys.clear();
    game.setPlayerTarget((event.clientX - box.x) * RULES.width / box.width,
      (event.clientY - box.y) * RULES.height / box.height);
  }

  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || pointerId !== null) return;
    unlockAudio(event);
    canvas.focus({ preventScroll: true });
    if (!active()) return;
    event.preventDefault();
    pointerId = event.pointerId;
    try { canvas.setPointerCapture(pointerId); } catch (_) {}
    pointAt(event);
  });
  canvas.addEventListener('pointermove', event => {
    if (!active() || !event.isPrimary) return;
    if (pointerId === event.pointerId ||
        (pointerId === null && event.pointerType === 'mouse' && event.buttons === 0)) {
      pointAt(event);
    }
  });
  function endPointer(event) {
    if (event.pointerId === pointerId) {
      releasePointer();
      game.clearInput();
    }
  }
  window.addEventListener('pointerup', endPointer);
  window.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('lostpointercapture', endPointer);
  canvas.addEventListener('pointerleave', event => {
    if (pointerId === event.pointerId) endPointer(event);
    else if (pointerId === null && event.pointerType === 'mouse' && keys.size === 0) game.clearInput();
  });

  function circle(x, y, radius, fill, stroke) {
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    if (fill) { context.fillStyle = fill; context.fill(); }
    if (stroke) { context.strokeStyle = stroke; context.stroke(); }
  }

  function draw(snapshot) {
    const box = contentBox();
    if (!box.width || !box.height) return;
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    const width = Math.max(1, Math.round(box.width * dpr));
    const height = Math.max(1, Math.round(width * RULES.height / RULES.width));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const w = RULES.width, h = RULES.height;
    context.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
    context.fillStyle = '#0a1730';
    context.fillRect(0, 0, w, h);
    context.fillStyle = '#10253b';
    context.fillRect(0, h / 2, w, h / 2);
    context.lineWidth = 2;
    context.strokeStyle = '#435e7c';
    context.setLineDash([9, 9]);
    context.beginPath();
    context.moveTo(0, h / 2);
    context.lineTo(w, h / 2);
    context.stroke();
    context.setLineDash([]);
    circle(w / 2, h / 2, 64, null, '#435e7c');
    const { goalLeft: left, goalRight: right } = snapshot.court;
    context.lineWidth = 5;
    for (const y of [0, h]) {
      context.strokeStyle = y === 0 ? '#ffacd8' : '#73f5ee';
      context.beginPath();
      context.moveTo(0, y);
      context.lineTo(left, y);
      context.moveTo(right, y);
      context.lineTo(w, y);
      context.stroke();
      context.fillStyle = y === 0 ? '#ffacd855' : '#73f5ee55';
      context.fillRect(left, y === 0 ? 0 : h - 8, right - left, 8);
    }
    context.lineWidth = 2;
    context.strokeStyle = '#91aecb';
    context.beginPath();
    context.moveTo(1, 0); context.lineTo(1, h);
    context.moveTo(w - 1, 0); context.lineTo(w - 1, h);
    context.stroke();
    for (const [body, color, symbol] of [
      [snapshot.player, '#73f5ee', '◆'], [snapshot.computer, '#ffacd8', '◎']
    ]) {
      circle(body.x, body.y, body.radius, color, '#fff');
      circle(body.x, body.y, body.radius - 7, '#10253b', null);
      context.fillStyle = color;
      context.font = 'bold 20px sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText(symbol, body.x, body.y);
    }
    circle(snapshot.puck.x, snapshot.puck.y, snapshot.puck.radius, '#fff', '#bed5e7');
    let title = '';
    if (snapshot.state === STATES.READY) title = '点击开始游戏';
    else if (snapshot.state === STATES.PAUSED) title = '已暂停 · 点击继续';
    else if (snapshot.state === STATES.INTERMISSION) title = '准备发球';
    else if (snapshot.state === STATES.FINISHED) title = snapshot.winner === 'player' ? '你获胜了！' : '电脑获胜';
    if (title) {
      context.fillStyle = '#050d20df';
      context.fillRect(0, h / 2 - 47, w, 94);
      context.fillStyle = '#f2f7ff';
      context.font = 'bold 24px sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillText(title, w / 2, h / 2);
    }
  }

  updateMute();
  draw(sync());
  // frame 内部使用 1/120 秒固定步长，并在暂停/恢复/重开时重置时钟。
  // 唯一动画链不由任何按钮启动；尺寸变化也不会创建额外循环。
  function frame(now) {
    game.frame(now);
    draw(sync());
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
