import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedLock, lockSnapshot, readyIssues, requirementSummary } from '../../src/rig/agent/requirements';
import { defaultMotion, type Binding } from '../../src/rig/rig';

test('normal directions and visual opinions do not invent machine constraints', () => {
  for (const brief of [
    '用一种画法，保留画面左侧一件衣物，回到原来的姿态。',
    '慢眨一次，保持原画风格不变。',
    '听到我说话时侧过头，轻轻眨一下眼。',
    '请抬头看我，再自然回位。',
  ]) {
    assert.deepEqual(requirementSummary(brief), []);
    assert.deepEqual(readyIssues(brief, undefined, {}), []);
  }
});

test('only a complete and measured absolute hold can fulfil the specified duration', () => {
  for (const brief of [
    '眨眼闭合 120 ms',
    '闭眼停顿 １２０ 毫秒',
    '请眨一次眼，完全闭合后保持 0.12 秒。',
    'Hold eyes closed for 120 ms',
  ]) {
    assert.match(requirementSummary(brief).join(), /120/);
    assert.deepEqual(readyIssues(brief, undefined, { blinkHoldMs: 120 }), []);
    assert.match(readyIssues(brief, undefined, { blinkHoldMs: 260 }).join(), /120.*260/);
    assert.match(readyIssues(brief, undefined, {}).join(), /未核实/);
  }
  for (const brief of [
    '闭眼停顿增加 120 ms',
    '转头用时 120 毫秒',
    '闭眼 40 ms，闭眼 120 ms',
    '闭眼 120.5 ms',
    '眨眼 120ms',
    '眼睛再抬高 3 px',
  ]) {
    assert.ok(readyIssues(brief, undefined, { blinkHoldMs: 120 }).length, brief);
  }
});

test('unresolved locks require the artist while a captured local curve permits independent edits', () => {
  const brief = '锁定摆臂曲线，调整转头和注视。';
  assert.match(readyIssues(brief, undefined, { motion: defaultMotion }).join(), /缺少/);
  assert.ok(readyIssues('锁定画面左侧衣袖', defaultMotion, { motion: defaultMotion }).length);
  assert.equal(changedLock(brief, defaultMotion, { ...defaultMotion, turn: 1, gaze: -1 }), undefined);
  assert.ok(changedLock(brief, defaultMotion, { ...defaultMotion, arm: 0.9 }));
  assert.ok(changedLock('锁定转头曲线', defaultMotion, { ...defaultMotion, yaw: 0.4 }));
  assert.ok(changedLock('锁定转头轨道', { ...defaultMotion, yaw: -0.4 }, defaultMotion));
  assert.equal(changedLock('锁定转头曲线', defaultMotion, { ...defaultMotion, yaw: 0 }), undefined);
  assert.ok(changedLock('锁定眨眼曲线', defaultMotion, { ...defaultMotion, blinkMs: 240 }));
  assert.ok(changedLock('锁定注视曲线', defaultMotion, { ...defaultMotion, centerGaze: 1 }));
  assert.ok(changedLock('锁定注视曲线', defaultMotion, { ...defaultMotion, gazeY: -0.5 }));
  assert.equal(changedLock('锁定注视曲线', defaultMotion, { ...defaultMotion, gazeY: 0 }), undefined);
  assert.ok(changedLock('锁定张口曲线', defaultMotion, { ...defaultMotion, preserveLipShape: true }));
  assert.equal(changedLock('锁定注视曲线', defaultMotion, { ...defaultMotion, centerGaze: 0 }), undefined);
  assert.ok(
    changedLock('锁定张口轨道', defaultMotion, {
      ...defaultMotion,
      singleOpening: !defaultMotion.singleOpening,
    }),
  );
  assert.match(readyIssues('', undefined, { paintedEyes: true }).join(), /眼形和瞳色/);
});

test('locked timing follows the individual layer and driver, including an initially unshifted sleeve', () => {
  const bindings = new Map<string, Binding>([
    ['p0', { role: 'hair', swayDelayMs: 70 }],
    ['p1', { role: 'skirt', swayDelayMs: 130 }],
    ['p2', { role: 'sleeve' }],
  ]);
  const snapshot = (brief: string, layers = bindings) =>
    lockSnapshot(brief, { motion: defaultMotion, bindings: layers })!;
  const hair = '锁定发梢曲线',
    cloth = '锁定衣摆曲线';
  const a = snapshot(hair),
    b = snapshot(cloth);
  assert.equal(snapshot('看向右侧'), undefined);
  assert.deepEqual(snapshot('锁定注视轨道'), defaultMotion);
  assert.deepEqual(a.sway, { p0: ['hair', 70] });
  assert.deepEqual(b.sway, { p1: ['skirt', 130], p2: ['sleeve', 0] });
  assert.equal(changedLock(cloth, b, snapshot(cloth, new Map([...bindings].reverse()))), undefined);
  bindings.set('p0', { role: 'hair' });
  assert.match(changedLock(hair, a, snapshot(hair))!, /发梢曲线已锁定/);
  assert.equal(changedLock(cloth, b, snapshot(cloth)), undefined);
  bindings.set('p0', { role: 'hair', swayDelayMs: 70 });
  bindings.set('p2', { role: 'sleeve', swayDelayMs: 1 });
  assert.equal(changedLock(hair, a, snapshot(hair)), undefined);
  assert.match(changedLock(cloth, b, snapshot(cloth))!, /衣摆曲线已锁定/);
  bindings.set('p2', { role: 'sleeve' });
  bindings.set('p1', { role: 'sleeve', swayDelayMs: 130 });
  assert.match(changedLock(cloth, b, snapshot(cloth))!, /衣摆曲线已锁定/);
  assert.match(readyIssues(cloth, b, { motion: defaultMotion }).join(), /缺少/);
});
test('a cloth lock protects turn response on each sleeve without locking the face', () => {
  const brief = '锁定衣摆曲线。';
  const snapshot = (sleeveFollow: number) => lockSnapshot(brief, {
    motion: defaultMotion, bindings: new Map([['p0', { role: 'sleeve', sleeveFollow }]]),
  })!;
  const baseline = snapshot(0.6);
  assert.match(changedLock(brief, baseline, snapshot(0.8))!, /袖料跟随/);
  const locked = '锁定衣袖曲线';
  const sleeves = lockSnapshot(locked, {
    motion: defaultMotion,
    bindings: new Map([
      ['p0', { role: 'sleeve', sleeveFollow: 0.6 }],
      ['p1', { role: 'skirt' }],
    ]),
  })!;
  assert.deepEqual(Object.keys(sleeves.sway!), ['p0']);
  assert.match(changedLock(locked, sleeves, snapshot(0))!, /袖料跟随/);
  assert.match(changedLock(brief, baseline, snapshot(0))!, /袖料跟随/);
  assert.equal(changedLock(brief, baseline, { ...baseline, gaze: 0.2 }), undefined);
});

test('an idle blink is separate from the listening blink and honours resting-eye choices', () => {
  const a = defaultMotion;
  for (const change of [{ breath: 0.75 }, { idleBlink: true }, { openEyes: 0.85 }]) {
    assert.match(changedLock('锁定待机曲线', a, { ...a, ...change })!, /待机曲线已锁定/);
  }
  assert.equal(changedLock('锁定待机曲线', a, { ...a, blinkMs: 300, gaze: 0 }), undefined);
  assert.equal(changedLock('锁定呼吸曲线', a, { ...a, idleBlink: true }), undefined);
  assert.match(changedLock('锁定呼吸曲线', a, { ...a, breath: 0.4 })!, /呼吸曲线已锁定/);
});
