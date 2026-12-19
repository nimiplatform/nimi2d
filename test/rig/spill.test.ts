import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutFeather, enclosedSpills, spillMarks, type Spill } from '../../src/rig/agent/spill';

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

test('a selected paper pocket follows the cut across sheets without clearing another pocket', () => {
  const { index, set, owner, data } = setup();
  const source = { width: 17, height: 12, data } as ImageData;
  const first = { owner: 1, bounds: [7, 3, 2, 4] as [number, number, number, number] };
  const adjacent = { owner: 2, bounds: [9, 3, 2, 4] as [number, number, number, number] };
  const separate = { owner: 3, bounds: [13, 3, 2, 4] as [number, number, number, number] };
  // Expose clear paper around all four sides of the drawing.
  for (let y = 0; y < 12; y++)
    for (let x = 0; x < 17; x++)
      if (!y || y === 11 || x === 16) set(x, y, 0, 200);
  for (let y = 3; y < 7; y++) {
    for (let x = 7; x < 11; x++) set(x, y, x < 9 ? 1 : 2, 200);
    for (let x = 13; x < 15; x++) set(x, y, x === 13 ? 3 : 2, 200);
  }
  set(8, 4, 1, 122); // A separate brushstroke inside the selected pocket.
  const [chosen] = enclosedSpills(source, owner, [first]);
  assert.equal(chosen.length, 15);
  assert.ok(chosen.includes(index(10, 5)));
  assert.ok(!chosen.includes(index(8, 4)) && !chosen.includes(index(13, 5)));
  assert.deepEqual(enclosedSpills(source, owner, [first, adjacent]), [chosen]);
  assert.equal(enclosedSpills(source, owner, [first, separate]).length, 2);
  set(8, 6, 0, 200);
  assert.throws(() => enclosedSpills(source, owner, [first]), /封闭/);
  set(8, 6, 1, 200, 128);
  assert.throws(() => enclosedSpills(source, owner, [first]), /底色/);
});

test('a duplicate edge must match the generated cut and its solid original beneath', () => {
  const { data, index, set } = setup();
  const image = { width: 17, height: 12, data } as ImageData;
  const source = { ...image, data: data.slice() } as ImageData;
  const below = { ...image, data: data.slice() } as ImageData;
  const p = index(8, 8);
  const matches = () => cutFeather(image, p, source, p, below, p);
  data.fill(0);
  data.set([43, 53, 53, 24], p * 4); // [40, 48, 54] after the canvas round trip.
  assert.equal(matches(), false);
  set(7, 9, 1, 40);
  assert.equal(matches(), true);
  for (const alpha of [0, 23, 25, 127, 255]) {
    data[p * 4 + 3] = alpha;
    assert.equal(matches(), false);
  }
  set(8, 8, 1, 150, 24);
  assert.equal(matches(), false);
  set(8, 8, 1, 40, 24);
  below.data[p * 4 + 3] = 254;
  assert.equal(matches(), false);
  below.data[p * 4 + 3] = 255;
  below.data[p * 4 + 1] = 47; // A different premultiplied colour despite a close source.
  assert.equal(matches(), false);
  below.data[p * 4 + 1] = 48;
  source.data[p * 4] += 2;
  assert.equal(matches(), false);
  source.data[p * 4] -= 2;
  assert.equal(matches(), true);
  set(9, 8, 1, 40, 24); // Wider than a generated edge.
  assert.equal(matches(), false);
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
