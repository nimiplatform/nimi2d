import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultMotion, duration, motion, sample } from '../../src/rig/rig';

test('joining two speech beats keeps a single opening with no change to the rest of the performance', () => {
  const once = motion.parse({ ...defaultMotion, singleOpening: true });
  const twice = motion.parse({ ...defaultMotion, singleOpening: false });
  const openings = [0, 0],
    last = [false, false];
  for (let ms = 0; ms <= duration; ms++) {
    const pairs = [sample(once, ms), sample(twice, ms)];
    for (const [i, pose] of pairs.entries()) {
      if (pose.mouth && !last[i]) openings[i]++;
      last[i] = pose.mouth > 0;
      assert.ok(pose.mouth >= 0 && pose.mouth <= once.mouth);
    }
    const [{ mouth: a, ...others }, { mouth: b, ...prior }] = pairs;
    assert.deepEqual(others, prior);
    if (ms <= 910 || ms >= 1380) assert.ok(Math.abs(a - b) < 1e-9);
    else assert.ok(a >= once.mouth * 0.64);
  }
  assert.deepEqual(openings, [1, 2]);
  assert.ok(sample(once, 1115).mouth > 0);
  assert.equal(sample(twice, 1115).mouth, 0);
  assert.deepEqual(sample(once, duration), sample(once, 0));
  assert.equal(sample({ ...once, mouth: 0 }, 1115).mouth, 0);
});
