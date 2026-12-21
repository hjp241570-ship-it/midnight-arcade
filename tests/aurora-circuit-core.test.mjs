// 运行方式：node --test tests/aurora-circuit-core.test.mjs
// 仅使用 Node.js 内置测试模块，不依赖浏览器或外部包。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getLevelCount,
  createLevel,
  rotateMirror,
  traceBeam
} from '../js/aurora-circuit-core.mjs';

test('提供三个关卡；每次创建都得到彼此隔离的完整副本', () => {
  assert.equal(getLevelCount(), 3);
  const first = createLevel(0);
  const second = createLevel(0);
  assert.deepEqual(first, second);
  assert.notStrictEqual(first, second);
  assert.notStrictEqual(first.mirrors, second.mirrors);
  assert.notStrictEqual(first.mirrors[0], second.mirrors[0]);
  assert.notStrictEqual(first.source, second.source);
  assert.notStrictEqual(first.receiver, second.receiver);

  first.mirrors[0].orientation = '\\';
  first.source.x = 99;
  first.receiver.y = 99;
  assert.equal(second.mirrors[0].orientation, '/');
  assert.equal(second.source.x, 0);
  assert.equal(second.receiver.y, 4);
  assert.equal(createLevel(0).mirrors[0].orientation, '/');

  assert.throws(() => createLevel(-1), RangeError);
  assert.throws(() => createLevel(3), RangeError);
  assert.throws(() => createLevel(1.5), RangeError);
});

test('旋转指定镜片并返回副本，不修改原关卡', () => {
  const level = createLevel(1);
  const rotated = rotateMirror(level, 2, 2);
  assert.notStrictEqual(rotated, level);
  assert.notStrictEqual(rotated.mirrors, level.mirrors);
  assert.notStrictEqual(rotated.mirrors[0], level.mirrors[0]);
  assert.equal(level.mirrors[0].orientation, '/');
  assert.equal(rotated.mirrors[0].orientation, '\\');
  assert.equal(rotated.mirrors[1].orientation, level.mirrors[1].orientation);
  assert.deepEqual(rotated.source, level.source);
  assert.deepEqual(rotated.receiver, level.receiver);

  const rotatedBack = rotateMirror(rotated, 2, 2);
  assert.equal(rotatedBack.mirrors[0].orientation, '/');
  assert.equal(rotated.mirrors[0].orientation, '\\');

  const unchanged = rotateMirror(level, 99, 99);
  assert.notStrictEqual(unchanged, level);
  assert.deepEqual(unchanged, level);
  assert.throws(() => rotateMirror(null, 0, 0), TypeError);
});

test('光束在空路径中直行；越出网格后明确终止', () => {
  const level = {
    width: 3,
    height: 2,
    mirrors: [],
    source: { x: 0, y: 0, direction: 'right' },
    receiver: { x: 2, y: 1 }
  };
  const result = traceBeam(level, 10);
  assert.deepEqual(result.path, [
    { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }
  ]);
  assert.equal(result.steps, 3);
  assert.equal(result.reachedReceiver, false);
  assert.equal(result.terminatedBy, 'out-of-bounds');
  assert.equal(result.loopDetected, false);
  assert.equal(result.stepLimitReached, false);
});

test('镜面按入射方向反射；正确旋转第一关镜片即可照亮接收器', () => {
  const level = createLevel(0);
  const blocked = traceBeam(level, 20);
  assert.deepEqual(blocked.path, [
    { x: 0, y: 2 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 1 }, { x: 2, y: 0 }, { x: 2, y: -1 }
  ]);
  assert.equal(blocked.terminatedBy, 'out-of-bounds');
  assert.equal(blocked.reachedReceiver, false);

  const solvedLevel = rotateMirror(level, 2, 2);
  const solved = traceBeam(solvedLevel, 20);
  assert.deepEqual(solved.path, [
    { x: 0, y: 2 }, { x: 1, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 3 }, { x: 2, y: 4 }
  ]);
  assert.equal(solved.reachedReceiver, true);
  assert.equal(solved.terminatedBy, 'receiver');
  assert.equal(solved.steps, 4);
  assert.equal(solved.loopDetected, false);
  assert.equal(solved.stepLimitReached, false);
});

test('第二、第三关的正确镜片朝向能将光束送达接收器', () => {
  const second = createLevel(1);
  let solvedSecond = rotateMirror(second, 2, 2);
  solvedSecond = rotateMirror(solvedSecond, 2, 4);
  const secondTrace = traceBeam(solvedSecond, 40);
  assert.equal(secondTrace.reachedReceiver, true);
  assert.equal(secondTrace.terminatedBy, 'receiver');
  assert.deepEqual(secondTrace.path.at(-1), second.receiver);

  const third = createLevel(2);
  let solvedThird = rotateMirror(third, 2, 2);
  solvedThird = rotateMirror(solvedThird, 5, 2);
  const thirdTrace = traceBeam(solvedThird, 40);
  assert.equal(thirdTrace.reachedReceiver, true);
  assert.equal(thirdTrace.terminatedBy, 'receiver');
  assert.deepEqual(thirdTrace.path.at(-1), third.receiver);
});

test('到达接收器即成功；接收器位于光源时无需移动', () => {
  const level = {
    width: 2,
    height: 2,
    mirrors: [],
    source: { x: 0, y: 0, direction: 'right' },
    receiver: { x: 0, y: 0 }
  };
  const result = traceBeam(level, 0);
  assert.deepEqual(result.path, [{ x: 0, y: 0 }]);
  assert.equal(result.steps, 0);
  assert.equal(result.reachedReceiver, true);
  assert.equal(result.terminatedBy, 'receiver');
});

test('最大步数耗尽时终止，不再追加路径或超出步数上限', () => {
  const level = {
    width: 8,
    height: 2,
    mirrors: [],
    source: { x: 0, y: 0, direction: 'right' },
    receiver: { x: 7, y: 1 }
  };
  const result = traceBeam(level, 2);
  assert.deepEqual(result.path, [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }]);
  assert.equal(result.steps, 2);
  assert.equal(result.reachedReceiver, false);
  assert.equal(result.terminatedBy, 'step-limit');
  assert.equal(result.stepLimitReached, true);
  assert.equal(result.loopDetected, false);
  assert.throws(() => traceBeam(level, -1), RangeError);
  assert.throws(() => traceBeam(level, 1.5), RangeError);
});

test('重复的镜片位置与方向状态触发循环保护', () => {
  const level = {
    width: 3,
    height: 3,
    mirrors: [
      { x: 1, y: 1, orientation: '/' },
      { x: 1, y: 0, orientation: '\\' },
      { x: 0, y: 0, orientation: '/' },
      { x: 0, y: 1, orientation: '\\' }
    ],
    // 光源所在格的镜片在起步时不会处理；光束绕圈返回后会进入循环。
    source: { x: 0, y: 1, direction: 'right' },
    receiver: { x: 2, y: 2 }
  };
  const result = traceBeam(level, 30);
  assert.deepEqual(result.path, [
    { x: 0, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 0 },
    { x: 0, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }
  ]);
  assert.equal(result.steps, 5);
  assert.equal(result.reachedReceiver, false);
  assert.equal(result.terminatedBy, 'loop');
  assert.equal(result.loopDetected, true);
  assert.equal(result.stepLimitReached, false);
});
