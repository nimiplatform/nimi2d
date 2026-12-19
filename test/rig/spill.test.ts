import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spillMarks, type Spill } from '../../src/rig/agent/spill';

function setup() {
  const width = 17,
    height = 12;
  const data = new Uint8ClampedArray(width * height * 4);
  const owner = new Uint8Array(width * height);
  const index = (x: number, y: number) => y * width + x;
  function set(x: number, y: number, id: number, shade: number, alpha = 255) {
    const p = index(x, y);
    data.set([shade, shade + 8, shade + 14, alpha], p * 4);
    owner[p] = id;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) set(x, y, x < 4 ? 0 : 1, x < 4 ? 200 : 40);
  }
  const source = { data, width, height } as ImageData;
  const pick: Spill = { area: { x: 1, y: 1, w: 12, h: 10 }, keep: [7, 7], remove: [2, 4] };
  const run = (request: Partial<Spill> = {}) => spillMarks(source, owner, 1, { ...pick, ...request }).marks;
  return { index, set, pick, run, owner, data };
}

test('only the connected mixture is selected, even if another layer has the same color', () => {
  const { index, set, run, owner, data } = setup();
  set(4, 3, 1, 200);
  set(5, 3, 1, 160);
  set(6, 3, 1, 80); // Mostly the original ink.
  set(4, 4, 2, 200); // A sleeve in front of the selected layer.
  set(4, 0, 1, 200); // Outside the artist selection.
  set(4, 5, 1, 200, 0); // The original was already transparent.
  set(9, 6, 1, 200); // A highlight enclosed by opaque paint.
  data[index(4, 8) * 4 + 1] = 204; // Saturated trim cannot be explained by this pair.
  const before = data.slice(),
    layers = owner.slice();
  const marks = run();
  assert.equal(marks.size, 2);
  assert.equal(marks.get(index(4, 3))?.alpha, 0);
  assert.equal(marks.get(index(5, 3))?.alpha, 0.25);
  assert.equal(marks.get(index(5, 3))?.donor, index(7, 7));
  assert.deepEqual(data, before);
  assert.deepEqual(owner, layers);
});

test('a closed loop requires an explicit sample inside and a matching patch of exposed background', () => {
  const { index, set, run, owner } = setup();
  set(9, 6, 1, 200);
  set(10, 6, 1, 176);
  assert.equal(run().size, 0);
  const chosen: Partial<Spill> = { remove: [9, 6] };
  assert.deepEqual([...run(chosen).keys()], [index(9, 6), index(10, 6)]);
  owner.fill(1);
  set(2, 2, 0, 200);
  set(3, 2, 2, 200);
  assert.throws(() => run(chosen), /相符/);
  set(3, 2, 0, 100);
  assert.throws(() => run(chosen), /相符/);
});

test('the visible material, sample positions, contrast and selection must agree', () => {
  const { set, run, pick } = setup();
  assert.throws(() => run({ keep: pick.remove }), /前景/);
  assert.throws(() => run({ remove: [-1, 5] }), /框选/);
  assert.throws(() => run({ area: { ...pick.area, w: 17 } }), /框选/);
  assert.throws(() => run({ keep: [7, 7.1] }), /框选/);
  set(2, 4, 2, 200);
  assert.throws(() => run(), /其他图层/);
  set(2, 4, 0, 41);
  assert.throws(() => run(), /太接近/);
});
