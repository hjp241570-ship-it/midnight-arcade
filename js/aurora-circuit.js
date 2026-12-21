import { createLevel, getLevelCount, rotateMirror, traceBeam } from './aurora-circuit-core.mjs';

const selectors = Object.freeze({
  board: '[data-aurora-board], #aurora-board',
  level: '[data-aurora-level], #aurora-level',
  moves: '[data-aurora-moves], #aurora-moves',
  status: '[data-aurora-status], #aurora-status',
  fire: '[data-aurora-fire], #aurora-fire',
  reset: '[data-aurora-reset], #aurora-reset',
  next: '[data-aurora-next], #aurora-next',
  result: '[data-aurora-result], #aurora-result'
});

function initialize() {
  if (typeof document === 'undefined') return;

  const elements = Object.fromEntries(
    Object.entries(selectors).map(([name, selector]) => [name, document.querySelector(selector)])
  );
  const required = ['board', 'level', 'moves', 'status', 'fire', 'reset', 'next'];
  if (required.some(name => !elements[name])) return;

  let levelIndex = 0;
  let level = createLevel(levelIndex);
  let moves = 0;
  let completed = false;
  let beamPath = null;

  function writeOutput(element, value) {
    element.textContent = String(value);
    if ('value' in element && element.tagName === 'OUTPUT') element.value = String(value);
  }

  function updateControls() {
    elements.fire.disabled = completed;
    elements.reset.disabled = false;
    elements.next.disabled = !completed || levelIndex >= getLevelCount() - 1;
    elements.next.setAttribute('aria-disabled', String(elements.next.disabled));
    elements.fire.setAttribute('aria-disabled', String(elements.fire.disabled));
    elements.next.textContent = levelIndex >= getLevelCount() - 1 ? '已完成全部关卡' : '进入下一关';
  }

  function render() {
    writeOutput(elements.level, `${levelIndex + 1} / ${getLevelCount()}`);
    writeOutput(elements.moves, moves);
    elements.board.replaceChildren();
    elements.board.setAttribute('role', 'grid');
    elements.board.setAttribute('aria-label', `第 ${levelIndex + 1} 关轨道折光游戏棋盘`);
    elements.board.style.setProperty('--aurora-columns', String(level.width));
    elements.board.style.gridTemplateColumns = `repeat(${level.width}, minmax(0, 1fr))`;

    const beamCells = new Set((beamPath || []).map(point => `${point.x},${point.y}`));
    const mirrorAt = new Map(level.mirrors.map(mirror => [`${mirror.x},${mirror.y}`, mirror]));

    for (let y = 0; y < level.height; y++) {
      for (let x = 0; x < level.width; x++) {
        const key = `${x},${y}`;
        const mirror = mirrorAt.get(key);
        const isSource = x === level.source.x && y === level.source.y;
        const isReceiver = x === level.receiver.x && y === level.receiver.y;
        const cell = mirror ? document.createElement('button') : document.createElement('div');
        cell.className = 'aurora-cell';
        cell.setAttribute('role', mirror ? 'gridcell' : 'gridcell');
        cell.setAttribute('aria-rowindex', String(y + 1));
        cell.setAttribute('aria-colindex', String(x + 1));
        cell.style.gridRow = String(y + 1);
        cell.style.gridColumn = String(x + 1);

        if (beamCells.has(key)) {
          cell.classList.add('is-beam');
          cell.setAttribute('aria-label', `光束经过第 ${y + 1} 行第 ${x + 1} 列`);
        }
        if (isSource) {
          cell.classList.add('is-source');
          cell.textContent = '◉';
          cell.setAttribute('aria-label', '光源');
        }
        if (isReceiver) {
          cell.classList.add('is-receiver');
          cell.textContent = '◎';
          cell.setAttribute('aria-label', completed ? '已点亮的接收器' : '接收器');
        }
        if (mirror) {
          cell.type = 'button';
          cell.classList.add('is-mirror');
          cell.textContent = mirror.orientation;
          cell.setAttribute('aria-label', `第 ${y + 1} 行第 ${x + 1} 列镜片，方向 ${mirror.orientation}；点击旋转`);
          cell.disabled = completed;
          cell.addEventListener('click', () => {
            if (completed) return;
            level = rotateMirror(level, x, y);
            moves++;
            beamPath = null;
            writeOutput(elements.moves, moves);
            elements.status.textContent = `镜片已旋转。当前操作 ${moves} 次，可以继续调整或发射光束。`;
            if (elements.result) elements.result.textContent = '';
            render();
          });
        } else if (!isSource && !isReceiver && beamCells.has(key)) {
          cell.textContent = '•';
        }
        elements.board.append(cell);
      }
    }
    updateControls();
  }

  elements.fire.addEventListener('click', () => {
    if (completed) return;
    const result = traceBeam(level, level.width * level.height * 4);
    beamPath = result.path;
    completed = result.reachedReceiver;
    render();

    let message;
    if (result.reachedReceiver) {
      message = `光束成功抵达接收器！第 ${levelIndex + 1} 关通关，用了 ${moves} 次操作。`;
    } else if (result.loopDetected) {
      message = '光束陷入循环；调整镜片方向后再试。';
    } else if (result.stepLimitReached) {
      message = '光束超过追踪步数上限；调整镜片方向后再试。';
    } else {
      message = '光束没有抵达接收器；调整镜片方向后再试。';
    }
    elements.status.textContent = message;
    if (elements.result) elements.result.textContent = message;
  });

  elements.reset.addEventListener('click', () => {
    level = createLevel(levelIndex);
    moves = 0;
    completed = false;
    beamPath = null;
    elements.status.textContent = `第 ${levelIndex + 1} 关已重置。点击镜片旋转方向，再发射光束。`;
    if (elements.result) elements.result.textContent = '';
    render();
  });

  elements.next.addEventListener('click', () => {
    if (!completed || levelIndex >= getLevelCount() - 1) return;
    levelIndex++;
    level = createLevel(levelIndex);
    moves = 0;
    completed = false;
    beamPath = null;
    elements.status.textContent = `进入第 ${levelIndex + 1} 关。点击镜片旋转方向，再发射光束。`;
    if (elements.result) elements.result.textContent = '';
    render();
  });

  elements.status.setAttribute('aria-live', 'polite');
  elements.status.setAttribute('role', 'status');
  if (elements.result) {
    elements.result.setAttribute('aria-live', 'polite');
    elements.result.setAttribute('role', 'status');
  }
  elements.status.textContent = '点击镜片旋转方向，再发射光束，让光线抵达接收器。';
  render();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize, { once: true });
  } else {
    initialize();
  }
}
