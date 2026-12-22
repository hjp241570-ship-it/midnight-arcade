// 运行方式：node --test tests/dinosaur-delivery-core.test.mjs
// 使用确定性输入和 Node.js 内置测试模块，不依赖 DOM、网络或外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GAME_STATES,
  RULES,
  calculateScore,
  createInitialState,
  createObstacle,
  createParcel,
  getProgress,
  getResult,
  jump,
  startGame,
  updateGame
} from '../js/dinosaur-delivery-core.mjs';

function runningState(options) {
  return startGame(createInitialState(options));
}

test('落地时可以跳跃；空中重复跳跃无效，经过确定性更新后回到地面', () => {
  const ready = createInitialState();
  assert.equal(ready.playerY, RULES.groundY - RULES.playerHeight);

  const running = startGame(ready);
  const airborne = jump(running);
  assert.ok(airborne.playerVelocityY < 0, '跳跃应赋予向上的速度');
  assert.ok(airborne.playerY < running.playerY, '跳跃起步应离开地面');
  assert.equal(running.playerVelocityY, 0, '跳跃不应修改输入状态');
  assert.strictEqual(jump(airborne), airborne, '空中再次输入不能触发二段跳');

  let landed = airborne;
  for (let index = 0; index < 30; index++) landed = updateGame(landed, {}, 0.1);
  assert.equal(landed.playerY, RULES.groundY - RULES.playerHeight);
  assert.equal(landed.playerVelocityY, 0);
  assert.equal(landed.status, GAME_STATES.RUNNING);
});

test('障碍发生碰撞后计数一次，并且同一障碍不会重复计数', () => {
  const state = runningState();
  const withObstacle = {
    ...state,
    obstacles: [createObstacle('stump', 180)]
  };
  const collided = updateGame(withObstacle, {}, 0.1);
  assert.equal(collided.collisions, 1);
  assert.equal(collided.obstacles.length, 1);
  assert.equal(collided.obstacles[0].hit, true);

  const stillOverlapping = updateGame(collided, {}, 0.01);
  assert.equal(stillOverlapping.collisions, 1, '已命中的障碍只计一次');
  assert.equal(withObstacle.collisions, 0, '更新不能改写旧状态');
});

test('与恐龙重叠的包裹只收集一次，并从场景中移除', () => {
  const state = runningState();
  const withParcel = {
    ...state,
    parcels: [createParcel(180, 270)]
  };
  const collected = updateGame(withParcel, {}, 0.1);
  assert.equal(collected.delivered, 1);
  assert.deepEqual(collected.parcels, []);

  const next = updateGame(collected, {}, 0.1);
  assert.equal(next.delivered, 1, '已收集包裹不能重复计数');
  assert.equal(withParcel.delivered, 0, '更新不能改写旧状态');
});

test('距离推进会更新进度，并在达到目标距离时结束游戏', () => {
  const running = runningState({ distanceTarget: 40 });
  assert.equal(getProgress(running), 0);
  assert.equal(getResult(running), null);

  const midway = updateGame(running, {}, 0.1);
  assert.equal(midway.distance, 25);
  assert.equal(getProgress(midway), 0.625);
  assert.equal(midway.status, GAME_STATES.RUNNING);

  const finished = updateGame(midway, {}, 0.1);
  assert.equal(finished.distance, 40, '终点距离应封顶于目标距离');
  assert.equal(getProgress(finished), 1);
  assert.equal(finished.status, GAME_STATES.FINISHED);
  assert.deepEqual(getResult(finished), {
    delivered: 0,
    collisions: 0,
    distance: 40,
    score: 4
  });
  assert.strictEqual(updateGame(finished, {}, 0.1), finished, '结束后模拟不再推进');
});

test('评分同时计入送达数量和碰撞次数，并且最低为零', () => {
  const distance = 1234;
  const base = calculateScore({ distance, delivered: 0, collisions: 0 });
  const oneDelivery = calculateScore({ distance, delivered: 1, collisions: 0 });
  const oneCollision = calculateScore({ distance, delivered: 0, collisions: 1 });
  const combined = calculateScore({ distance, delivered: 3, collisions: 2 });

  assert.equal(base, 123);
  assert.equal(oneDelivery - base, RULES.deliveryPoints);
  assert.equal(base - oneCollision, RULES.collisionPenalty);
  assert.equal(combined, 123 + 3 * RULES.deliveryPoints - 2 * RULES.collisionPenalty);
  assert.equal(calculateScore({ distance: 0, delivered: 0, collisions: 99 }), 0);
});
