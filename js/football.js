import { createInitialState, startChallenge as startChallengeRule, shoot as shootRule, GAME_STATES, RULES } from './football-core.mjs';

const screens = {
  start: document.getElementById('screen-start'),
  play: document.getElementById('screen-play'),
  result: document.getElementById('screen-result')
};
const startButton = document.getElementById('start-game');
const restartButton = document.getElementById('restart-game');
const shootButton = document.getElementById('shoot');
const pitch = document.getElementById('pitch');
const ball = document.getElementById('ball');
const keeper = document.querySelector('.football-keeper');
const scoreOutput = document.getElementById('score');
const roundOutput = document.getElementById('round');
const statusOutput = document.getElementById('game-status');
const powerInput = document.getElementById('shot-power');
const powerOutput = document.getElementById('power-value');
const finalScore = document.getElementById('final-score');
const resultMessage = document.getElementById('result-message');
const directionButtons = [...document.querySelectorAll('.football-choice')];

let state = createInitialState();
let direction = 'center';
let charging = false;
let chargeStartedAt = 0;
let chargeBase = Number(powerInput.value);
let animationTimer = 0;
let chargingFrame = 0;
let shotLocked = false;
let pointerShot = false;
let audioContext = null;
let audioUnavailable = false;

const directions = Object.freeze({ left: -0.72, center: 0, right: 0.72 });
const keeperPositions = Object.freeze([0, -0.62, 0.62, 0.18, -0.18]);

function updateKeeper() {
  keeper.style.left = `${50 + 42 * keeperPositions[state.shotsTaken % keeperPositions.length]}%`;
}

function showScreen(name) {
  for (const [key, screen] of Object.entries(screens)) screen.hidden = key !== name;
}

function clearShotEffects() {
  window.clearTimeout(animationTimer);
  animationTimer = 0;
  pitch.classList.remove('is-goal', 'is-saved', 'is-miss');
  ball.classList.remove('is-shooting', 'is-goal', 'is-saved', 'is-miss');
  ball.style.removeProperty('--shot-x');
  ball.style.removeProperty('--shot-y');
}

function setDirection(next) {
  if (!Object.hasOwn(directions, next) || state.status !== GAME_STATES.RUNNING || shotLocked) return;
  direction = next;
  for (const button of directionButtons) {
    const selected = button.dataset.direction === direction;
    button.classList.toggle('is-selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  }
  statusOutput.textContent = `已选择${direction === 'left' ? '左侧' : direction === 'right' ? '右侧' : '中央'}目标；调整力度后按住射门。`;
}

function powerValue() {
  const value = Math.max(Number(powerInput.min), Math.min(Number(powerInput.max), Number(powerInput.value)));
  return (value - Number(powerInput.min)) / (Number(powerInput.max) - Number(powerInput.min));
}

function updatePowerDisplay() {
  powerOutput.value = `${powerInput.value}%`;
  powerOutput.textContent = `${powerInput.value}%`;
  shootButton.style.setProperty('--shot-strength', `${powerInput.value}%`);
}

function unlockSound(event) {
  if (!event?.isTrusted || audioUnavailable) return;
  try {
    const Constructor = window.AudioContext || window.webkitAudioContext;
    if (!Constructor) { audioUnavailable = true; return; }
    if (!audioContext) audioContext = new Constructor();
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
  } catch (_) { audioUnavailable = true; }
}

function tone(frequency, duration = 0.1) {
  if (!audioContext || audioContext.state !== 'running') return;
  try {
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    const now = audioContext.currentTime;
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(frequency, now);
    gain.gain.setValueAtTime(0.045, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);
    oscillator.connect(gain);
    gain.connect(audioContext.destination);
    oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
    oscillator.start(now);
    oscillator.stop(now + duration);
  } catch (_) { /* 音效不可用时保留完整文字与视觉反馈。 */ }
}

function startChallenge(event) {
  unlockSound(event);
  window.clearTimeout(animationTimer);
  cancelAnimationFrame(chargingFrame);
  animationTimer = 0;
  chargingFrame = 0;
  charging = false;
  shotLocked = false;
  pointerShot = false;
  clearShotEffects();
  state = createInitialState();
  const started = startChallengeCore();
  if (!started) return;
  state = started;
  direction = 'center';
  powerInput.value = '60';
  for (const button of directionButtons) {
    const selected = button.dataset.direction === direction;
    button.classList.toggle('is-selected', selected);
    button.setAttribute('aria-pressed', String(selected));
    button.disabled = false;
  }
  powerInput.disabled = false;
  shootButton.disabled = false;
  scoreOutput.value = '0';
  scoreOutput.textContent = '0';
  roundOutput.value = `1 / ${RULES.rounds}`;
  roundOutput.textContent = `1 / ${RULES.rounds}`;
  updatePowerDisplay();
  updateKeeper();
  statusOutput.textContent = '选择射门方向，按住“起脚射门”蓄力，松开即可射门。';
  showScreen('play');
  tone(520, 0.12);
  shootButton.focus({ preventScroll: true });
}

function startChallengeCore() {
  const started = startChallengeRule(state);
  return started.ok ? started.state : null;
}

function startCharge(event) {
  unlockSound(event);
  if (state.status !== GAME_STATES.RUNNING || shotLocked || charging) return false;
  charging = true;
  chargeStartedAt = performance.now();
  chargeBase = Math.max(20, Math.min(100, Number(powerInput.value)));
  shootButton.classList.add('is-charging');
  statusOutput.textContent = `蓄力中 ${powerInput.value}%；松开即可射门。`;
  updateCharge();
  return true;
}

function updateCharge() {
  if (!charging) return;
  const elapsed = Math.max(0, performance.now() - chargeStartedAt);
  const value = Math.min(100, chargeBase + elapsed * 0.065);
  powerInput.value = String(Math.round(value));
  updatePowerDisplay();
  if (value >= 100) {
    statusOutput.textContent = '力量已达上限；松开射门，避免射偏！';
  } else {
    statusOutput.textContent = `蓄力中 ${powerInput.value}%；松开即可射门。`;
  }
  chargingFrame = requestAnimationFrame(updateCharge);
}

function stopCharge(event) {
  if (!charging) return;
  charging = false;
  cancelAnimationFrame(chargingFrame);
  chargingFrame = 0;
  shootButton.classList.remove('is-charging');
  resolveShot(event);
}

function resolveShot(event) {
  unlockSound(event);
  if (state.status !== GAME_STATES.RUNNING || shotLocked || charging) return;
  shotLocked = true;
  const power = powerValue();
  const baseDirection = directions[direction];
  // 高力度会让边路射门略向外飘；规则模块据实际目标判定是否射偏。
  const outwardDrift = Math.max(0, power - 0.78) * 1.5 * Math.sign(baseDirection);
  const targetDirection = Math.max(-1, Math.min(1, baseDirection + outwardDrift));
  const roundIndex = state.shotsTaken;
  const goalkeeperPosition = keeperPositions[roundIndex % keeperPositions.length];
  const result = shootRule(state, { direction: targetDirection, power, goalkeeperPosition });
  if (!result.ok) {
    shotLocked = false;
    statusOutput.textContent = '射门操作无效，请重新选择目标和力度。';
    return;
  }

  state = result.state;
  const feedback = result.feedback;
  const label = feedback.outcome === 'goal' ? '进球！漂亮的射门。' :
    feedback.outcome === 'saved' ? '被门将扑出！再调整角度试试。' : '射偏了！控制边路力度再来一次。';
  statusOutput.textContent = `${label} 本轮 ${feedback.round} / ${RULES.rounds}，当前进球 ${feedback.goals}。`;
  scoreOutput.value = String(state.goals);
  scoreOutput.textContent = String(state.goals);
  roundOutput.value = state.status === GAME_STATES.FINISHED
    ? `${RULES.rounds} / ${RULES.rounds}` : `${state.round} / ${RULES.rounds}`;
  roundOutput.textContent = roundOutput.value;

  const className = feedback.outcome === 'goal' ? 'is-goal' :
    feedback.outcome === 'saved' ? 'is-saved' : 'is-miss';
  pitch.classList.remove('is-goal', 'is-saved', 'is-miss');
  ball.classList.remove('is-shooting', 'is-goal', 'is-saved', 'is-miss');
  void pitch.offsetWidth;
  pitch.classList.add(className);
  ball.classList.add('is-shooting', className);
  ball.style.setProperty('--shot-x', `${Math.round(targetDirection * 115)}%`);
  ball.style.setProperty('--shot-y', feedback.outcome === 'miss' ? '-175%' : '-145%');
  tone(feedback.outcome === 'goal' ? 760 : feedback.outcome === 'saved' ? 340 : 230,
    feedback.outcome === 'goal' ? 0.18 : 0.12);

  for (const button of directionButtons) button.disabled = true;
  powerInput.disabled = true;
  shootButton.disabled = true;
  animationTimer = window.setTimeout(() => {
    clearShotEffects();
    if (state.status === GAME_STATES.FINISHED) {
      finishChallenge();
      return;
    }
    shotLocked = false;
    for (const button of directionButtons) button.disabled = false;
    powerInput.disabled = false;
    shootButton.disabled = false;
    powerInput.value = '60';
    updatePowerDisplay();
    updateKeeper();
    statusOutput.textContent = `第 ${state.round} 轮 / ${RULES.rounds}；选择方向和力度，按住射门蓄力。`;
    shootButton.focus({ preventScroll: true });
  }, 460);
}

function finishChallenge() {
  shotLocked = false;
  finalScore.value = String(state.goals);
  finalScore.textContent = String(state.goals);
  const outcome = state.result?.outcome;
  resultMessage.textContent = outcome === 'win'
    ? `精彩绝杀！五次射门攻入 ${state.goals} 球，赢下终场挑战。`
    : outcome === 'draw'
      ? `势均力敌！五次射门攻入 ${state.goals} 球，和门将打成平手。`
      : `五次射门攻入 ${state.goals} 球。调整角度和力度，再来挑战终场吧。`;
  showScreen('result');
  tone(outcome === 'win' ? 880 : outcome === 'draw' ? 520 : 290, 0.2);
  restartButton.focus({ preventScroll: true });
}

startButton.addEventListener('click', startChallenge);
restartButton.addEventListener('click', startChallenge);

for (const button of directionButtons) {
  button.addEventListener('click', () => setDirection(button.dataset.direction));
}

powerInput.addEventListener('input', () => {
  if (charging || shotLocked) return;
  updatePowerDisplay();
  statusOutput.textContent = `射门力度 ${powerInput.value}%；选择方向后按住射门蓄力。`;
});

shootButton.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  pointerShot = true;
  try { shootButton.setPointerCapture(event.pointerId); } catch (_) {}
  startCharge(event);
});
shootButton.addEventListener('pointerup', event => {
  if (!pointerShot || !event.isPrimary) return;
  event.preventDefault();
  pointerShot = false;
  stopCharge(event);
});
shootButton.addEventListener('pointercancel', event => {
  if (!pointerShot) return;
  pointerShot = false;
  if (charging) {
    charging = false;
    cancelAnimationFrame(chargingFrame);
    shootButton.classList.remove('is-charging');
    statusOutput.textContent = '蓄力已取消；准备好后再次按住射门。';
  }
  try { if (shootButton.hasPointerCapture(event.pointerId)) shootButton.releasePointerCapture(event.pointerId); } catch (_) {}
});
shootButton.addEventListener('lostpointercapture', () => {
  if (!pointerShot) return;
  pointerShot = false;
  if (charging) {
    charging = false;
    cancelAnimationFrame(chargingFrame);
    shootButton.classList.remove('is-charging');
  }
});

shootButton.addEventListener('keydown', event => {
  if (event.code !== 'Space' || event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  startCharge(event);
});
shootButton.addEventListener('keyup', event => {
  if (event.code !== 'Space') return;
  event.preventDefault();
  stopCharge(event);
});
shootButton.addEventListener('click', event => {
  // 指针按压已由 pointerup 结算；忽略其随后合成的 click，防止一脚算两次。
  if (pointerShot) return;
  if (event.detail === 0) resolveShot(event);
});

window.addEventListener('blur', () => {
  if (!charging) return;
  charging = false;
  pointerShot = false;
  cancelAnimationFrame(chargingFrame);
  shootButton.classList.remove('is-charging');
  statusOutput.textContent = '蓄力已取消；准备好后再次按住射门。';
});

window.addEventListener('keydown', event => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing || state.status !== GAME_STATES.RUNNING) return;
  if (event.target instanceof HTMLElement && event.target.closest('button, input, select, textarea')) return;
  const shortcut = { ArrowLeft: 'left', KeyA: 'left', ArrowUp: 'center', ArrowDown: 'center',
    ArrowRight: 'right', KeyD: 'right' }[event.code];
  if (shortcut) {
    event.preventDefault();
    setDirection(shortcut);
  } else if (event.code === 'Space') {
    event.preventDefault();
    if (!event.repeat) startCharge(event);
  }
});
window.addEventListener('keyup', event => {
  if (event.code === 'Space' && charging && !pointerShot) {
    event.preventDefault();
    stopCharge(event);
  }
});

updatePowerDisplay();
showScreen('start');
