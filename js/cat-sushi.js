import {
  RECIPES,
  GAME_STATES,
  createInitialState,
  startBusiness,
  pauseBusiness,
  resumeBusiness,
  tickBusiness,
  deliverOrder,
  customerTimedOut,
  calculateEvaluation
} from './cat-sushi-core.mjs';

const STORAGE_KEY = 'midnight-arcade:cat-sushi:best-income';
const CUSTOMER_WAIT_SECONDS = 18;
const NEW_CUSTOMER_SECONDS = 4;
const INGREDIENT_LABELS = Object.freeze({
  rice: '米饭',
  seaweed: '海苔',
  salmon: '三文鱼',
  cucumber: '黄瓜',
  tuna: '金枪鱼'
});
const INGREDIENT_ICONS = Object.freeze({
  rice: '🍚', seaweed: '🌿', salmon: '🐟', cucumber: '🥒', tuna: '🐟'
});

function initialize() {
  if (typeof document === 'undefined') return;
  const find = name => document.querySelector(`[data-cat-sushi-${name}]`);
  const elements = {
    canvasHost: find('canvas'), time: find('time'), income: find('income'),
    satisfaction: find('satisfaction'), orders: find('orders'), status: find('status'),
    customer: find('customer'), orderName: find('order-name'),
    orderRecipe: find('order-recipe'), making: find('making'),
    ingredientGroup: document.querySelector('.cs-ingredients'),
    ingredientButtons: [...document.querySelectorAll('[data-cat-sushi-ingredient]')],
    deliver: find('deliver'), start: find('start'), pause: find('pause'),
    restart: find('restart'), best: find('best'), result: find('result'),
    finalIncome: find('final-income'), finalOrders: find('final-orders'),
    rating: find('rating'), playAgain: find('play-again')
  };
  if (Object.values(elements).some(value => value == null) || !elements.ingredientGroup) return;

  const canvas = document.createElement('canvas');
  canvas.className = 'cs-art-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  elements.canvasHost.prepend(canvas);
  const context = canvas.getContext?.('2d');
  let state = createInitialState();
  let currentOrder = null;
  let selected = [];
  let orderNumber = 0;
  let secondsSinceCustomer = 0;
  let lastFrame = 0;
  let animationFrame = 0;
  let lastFeedback = '欢迎开店！点击“开始营业”，再按猫咪订单依次选择食材。';

  // 金枪鱼配方也必须可以通过制作台操作；不改变规则模块提供的原始食材。
  if (!elements.ingredientButtons.some(button => button.dataset.catSushiIngredient === 'tuna')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cs-ingredient';
    button.dataset.catSushiIngredient = 'tuna';
    button.setAttribute('aria-label', '选择金枪鱼');
    button.innerHTML = '🐟<span>金枪鱼</span>';
    elements.ingredientGroup.append(button);
    elements.ingredientButtons.push(button);
  }

  function readBest() {
    try {
      const value = Number(window.localStorage.getItem(STORAGE_KEY));
      return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
    } catch {
      return 0;
    }
  }

  let bestIncome = readBest();
  function writeBest(value) {
    try { window.localStorage.setItem(STORAGE_KEY, String(value)); } catch { /* 存储受限时不影响营业。 */ }
  }

  function output(element, value) {
    element.textContent = String(value);
    if (element.tagName === 'OUTPUT') element.value = String(value);
  }

  function draw() {
    if (!context) return;
    const rect = elements.canvasHost.getBoundingClientRect();
    const width = Math.max(280, Math.floor(rect.width || 640));
    const height = Math.max(210, Math.floor(Math.min(330, width * 0.48)));
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    const gradient = context.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, '#ffe9c9');
    gradient.addColorStop(1, '#f4bd88');
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
    context.fillStyle = '#d98c63';
    context.fillRect(0, height * .67, width, height * .33);
    context.fillStyle = '#f8d9a9';
    context.fillRect(12, 16, width - 24, height * .49);
    context.fillStyle = '#943f38';
    context.fillRect(12, 16, width - 24, 15);
    // 窗格、樱花和灯笼让画面具有明确的小店场景，而非纯文字面板。
    context.fillStyle = '#8dc5bf';
    context.fillRect(width * .07, 43, width * .27, height * .32);
    context.strokeStyle = '#fff1ce';
    context.lineWidth = 5;
    context.beginPath();
    context.moveTo(width * .205, 43); context.lineTo(width * .205, height * .35);
    context.moveTo(width * .07, height * .19); context.lineTo(width * .34, height * .19);
    context.stroke();
    context.fillStyle = '#b64b43';
    context.beginPath();
    context.ellipse(width * .81, 65, 18, 28, 0, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = '#ffe2a9';
    context.fillRect(width * .785, 49, 50, 4);
    context.fillRect(width * .785, 76, 50, 4);

    // 柜台及可识别的寿司盘。
    const counterY = height * .57;
    context.fillStyle = '#9c5540';
    context.fillRect(width * .04, counterY, width * .92, 18);
    context.fillStyle = '#f8e7cb';
    context.beginPath();
    context.ellipse(width * .76, counterY + 4, 42, 10, 0, 0, Math.PI * 2);
    context.fill();
    context.fillStyle = '#f4f0db';
    context.fillRect(width * .72, counterY - 12, 25, 13);
    context.fillStyle = '#e47761';
    context.beginPath(); context.ellipse(width * .735, counterY - 12, 13, 6, 0, 0, Math.PI * 2); context.fill();
    context.fillStyle = '#f4f0db';
    context.fillRect(width * .78, counterY - 10, 25, 11);
    context.fillStyle = '#ebbd55';
    context.fillRect(width * .79, counterY - 16, 14, 8);

    if (currentOrder) {
      const cx = width * .43;
      const cy = height * .43;
      // 耳朵、脸、眼睛、胡须及围裙组成直观猫咪顾客。
      context.fillStyle = '#f5f0e8';
      context.beginPath();
      context.moveTo(cx - 40, cy - 28); context.lineTo(cx - 39, cy - 62); context.lineTo(cx - 12, cy - 43);
      context.lineTo(cx + 13, cy - 43); context.lineTo(cx + 40, cy - 62); context.lineTo(cx + 40, cy - 25);
      context.quadraticCurveTo(cx + 52, cy + 20, cx, cy + 26);
      context.quadraticCurveTo(cx - 50, cy + 20, cx - 40, cy - 28);
      context.fill();
      context.fillStyle = '#d99273';
      context.beginPath(); context.arc(cx - 20, cy - 3, 4, 0, Math.PI * 2); context.arc(cx + 20, cy - 3, 4, 0, Math.PI * 2); context.fill();
      context.fillStyle = '#493c39';
      context.beginPath(); context.arc(cx - 12, cy - 13, 3, 0, Math.PI * 2); context.arc(cx + 12, cy - 13, 3, 0, Math.PI * 2); context.fill();
      context.strokeStyle = '#493c39'; context.lineWidth = 2;
      context.beginPath(); context.arc(cx, cy - 4, 7, .2, Math.PI - .2); context.stroke();
      context.fillStyle = '#bf6250';
      context.beginPath(); context.roundRect(cx - 22, cy + 27, 44, 29, 8); context.fill();
      context.fillStyle = '#fff5dd'; context.font = 'bold 13px sans-serif'; context.textAlign = 'center';
      context.fillText('寿司订单', cx, 24);
      context.fillStyle = '#68483e'; context.font = '12px sans-serif';
      context.fillText(`${Math.max(0, CUSTOMER_WAIT_SECONDS - currentOrder.waited)} 秒后离店`, cx, height * .54);
    } else {
      context.fillStyle = '#77554a'; context.font = 'bold 17px sans-serif'; context.textAlign = 'center';
      context.fillText(state.status === GAME_STATES.RUNNING ? '等待下一位猫咪顾客…' : '暖暖的猫掌寿司屋', width * .46, height * .43);
    }
  }

  function recipeFor(order) { return RECIPES[order.recipeId]; }
  function updateOrderView() {
    if (!currentOrder) {
      elements.customer.textContent = state.status === GAME_STATES.RUNNING ? '🐾' : '🐱';
      elements.orderName.textContent = state.status === GAME_STATES.RUNNING ? '等待新客人' : '准备开店';
      elements.orderRecipe.textContent = state.status === GAME_STATES.RUNNING ? '猫咪马上就来！' : '点击开始营业，迎接第一位客人！';
      elements.making.textContent = '待制作';
      elements.deliver.disabled = true;
      draw();
      return;
    }
    const recipe = recipeFor(currentOrder);
    elements.customer.textContent = '🐱';
    elements.orderName.textContent = recipe.name;
    elements.orderRecipe.textContent = recipe.ingredients.map(key => INGREDIENT_LABELS[key]).join(' → ');
    elements.making.textContent = selected.length
      ? `制作中：${selected.map(key => INGREDIENT_ICONS[key]).join(' ')} (${selected.length}/${recipe.ingredients.length})`
      : '待制作';
    elements.deliver.disabled = selected.length !== recipe.ingredients.length;
    draw();
  }

  function update() {
    output(elements.time, Math.ceil(state.timeRemaining));
    output(elements.income, state.income);
    output(elements.satisfaction, state.satisfaction);
    output(elements.orders, state.ordersCompleted);
    output(elements.best, bestIncome);
    elements.status.textContent = lastFeedback;
    elements.start.disabled = state.status === GAME_STATES.RUNNING || state.status === GAME_STATES.FINISHED;
    elements.pause.disabled = state.status !== GAME_STATES.RUNNING && state.status !== GAME_STATES.PAUSED;
    elements.pause.textContent = state.status === GAME_STATES.PAUSED ? '继续营业' : '暂停';
    elements.result.hidden = state.status !== GAME_STATES.FINISHED;
    updateOrderView();
  }

  function finish() {
    state = { ...state, status: GAME_STATES.FINISHED };
    const evaluation = calculateEvaluation(state);
    elements.finalIncome.textContent = String(evaluation.income);
    elements.finalOrders.textContent = String(evaluation.ordersCompleted);
    elements.rating.textContent = evaluation.rating;
    if (state.income > bestIncome) {
      bestIncome = state.income;
      writeBest(bestIncome);
    }
    currentOrder = null;
    lastFeedback = `营业结束！收入 ${evaluation.income} 金币，完成 ${evaluation.ordersCompleted} 单，评价：${evaluation.rating}。`;
    update();
  }

  function createCustomer() {
    if (currentOrder || state.status !== GAME_STATES.RUNNING) return;
    const ids = Object.keys(RECIPES);
    const recipeId = ids[Math.floor(Math.random() * ids.length)];
    currentOrder = { id: ++orderNumber, recipeId, waited: 0, status: 'open' };
    selected = [];
    secondsSinceCustomer = 0;
    lastFeedback = `新客人来啦！${RECIPES[recipeId].name}：${RECIPES[recipeId].ingredients.map(key => INGREDIENT_LABELS[key]).join(' → ')}。`;
    update();
  }

  function advance(delta) {
    if (state.status !== GAME_STATES.RUNNING) return;
    let remaining = delta;
    while (remaining > 0 && state.status === GAME_STATES.RUNNING) {
      const step = Math.min(remaining, Math.max(.001, state.timeRemaining));
      const tick = tickBusiness(state, step);
      if (tick.ok) state = tick.state;
      remaining -= step;
      secondsSinceCustomer += step;
      if (currentOrder) {
        currentOrder.waited += step;
        if (currentOrder.waited >= CUSTOMER_WAIT_SECONDS) {
          const timeout = customerTimedOut(state, currentOrder);
          if (timeout.ok) state = timeout.state;
          lastFeedback = '猫咪等得太久离店了，满意度 -15。';
          currentOrder = null;
          selected = [];
          secondsSinceCustomer = 0;
        }
      }
      if (!currentOrder && secondsSinceCustomer >= NEW_CUSTOMER_SECONDS && state.status === GAME_STATES.RUNNING) createCustomer();
      if (tick?.finished || state.timeRemaining <= 0) finish();
      if (step === 0) break;
    }
    update();
  }

  function frame(timestamp) {
    if (!lastFrame) lastFrame = timestamp;
    const delta = Math.min((timestamp - lastFrame) / 1000, 1);
    lastFrame = timestamp;
    advance(delta);
    animationFrame = window.requestAnimationFrame(frame);
  }

  elements.ingredientButtons.forEach(button => button.addEventListener('click', () => {
    if (state.status !== GAME_STATES.RUNNING || !currentOrder) return;
    const recipe = recipeFor(currentOrder);
    const ingredient = button.dataset.catSushiIngredient;
    const expected = recipe.ingredients[selected.length];
    if (ingredient !== expected) {
      state = { ...state, satisfaction: Math.max(0, state.satisfaction - 10) };
      lastFeedback = `食材顺序不对！下一步应选${INGREDIENT_LABELS[expected] || '订单食材'}，满意度 -10。`;
      update();
      return;
    }
    selected.push(ingredient);
    lastFeedback = `选好了${INGREDIENT_LABELS[ingredient]}，继续按订单制作。`;
    update();
  }));

  elements.deliver.addEventListener('click', () => {
    if (!currentOrder || state.status !== GAME_STATES.RUNNING) return;
    const result = deliverOrder(state, { ...currentOrder, ingredients: selected });
    if (!result.ok) return;
    state = result.state;
    if (result.correct) {
      lastFeedback = `交付成功！${recipeFor(currentOrder).name}，收入 +${result.income} 金币。`;
      currentOrder.status = 'completed';
      currentOrder = null;
      selected = [];
      secondsSinceCustomer = 0;
    } else {
      lastFeedback = '寿司订单不正确，满意度 -10；请重新按顺序制作。';
      selected = [];
    }
    update();
  });

  elements.start.addEventListener('click', () => {
    const result = startBusiness(state);
    if (!result.ok) return;
    state = result.state;
    lastFeedback = '开店营业！仔细查看猫咪订单，依次点击食材。';
    secondsSinceCustomer = NEW_CUSTOMER_SECONDS;
    createCustomer();
    update();
  });
  elements.pause.addEventListener('click', () => {
    if (state.status === GAME_STATES.RUNNING) {
      const result = pauseBusiness(state);
      if (result.ok) { state = result.state; lastFeedback = '营业已暂停；点击“继续营业”恢复倒计时。'; }
    } else if (state.status === GAME_STATES.PAUSED) {
      const result = resumeBusiness(state);
      if (result.ok) { state = result.state; lastFeedback = '继续营业！'; lastFrame = 0; }
    }
    update();
  });
  function restart() {
    state = createInitialState();
    currentOrder = null;
    selected = [];
    orderNumber = 0;
    secondsSinceCustomer = 0;
    lastFeedback = '新的一天准备好了！点击“开始营业”招待猫咪顾客。';
    update();
  }
  elements.restart.addEventListener('click', restart);
  elements.playAgain.addEventListener('click', restart);

  window.addEventListener('resize', draw, { passive: true });
  if ('ResizeObserver' in window) new ResizeObserver(draw).observe(elements.canvasHost);
  update();
  draw();
  animationFrame = window.requestAnimationFrame(frame);
  // 保持页面卸载时计时循环可清理，避免在游戏页外残留动画。
  window.addEventListener('pagehide', () => window.cancelAnimationFrame(animationFrame), { once: true });
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize, { once: true });
  } else {
    initialize();
  }
}
