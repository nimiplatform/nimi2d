import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inkGaps, inkOptions, restoreInk } from '../../src/rig/agent/ink-gaps';

const w = 160,
  h = 144;
const at = (x: number, y: number) => y * w + x;
const paper = [180, 203, 220, 255];

function plate(stroke = [45, 21, 17, 255]) {
  const data = new Uint8ClampedArray(w * h * 4),
    ink = new Uint8ClampedArray(data.length),
    labels = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = at(x, y);
      if (x >= 16 && x < 144 && y >= 20 && y < 126) {
        labels[p] = 16;
        const rgba = x < 26 ? stroke : [227, 94, 69, 255];
        data.set(rgba, 4 * p);
        ink.set(rgba, 4 * p);
      } else data.set(paper, 4 * p);
    }
  function cut(x0: number, y0: number, width: number, len: number, rgba = stroke) {
    for (let y = y0; y < y0 + len; y++)
      for (let x = x0; x < x0 + width; x++) {
        const p = at(x, y);
        data.set(rgba, p * 4);
        ink.fill(0, p * 4, p * 4 + 4);
        labels[p] = 0;
      }
  }
  const review = () => inkGaps({ width: w, height: h, data }, labels, ink);
  return { data, ink, labels, cut, review };
}

test('a chosen interior detail reuses the untouched source and keeps a neighbouring real opening', () => {
  const { data, ink, labels, cut } = plate();
  cut(47, 45, 11, 6);
  cut(75, 45, 11, 6, paper);
  const before = ink.slice(),
    original = data.slice();
  const src = { width: w, height: h, data };
  const review = inkOptions(src, labels, ink);
  assert.deepEqual(
    review.options.map((s) => s.region),
    [16],
  );
  assert.throws(() => restoreInk(src, labels, ink, review, [16, 3]));
  assert.throws(() => restoreInk(src, labels, ink, review, [16, 16]));
  restoreInk(src, labels, ink, review, []);
  assert.deepEqual(ink, before);
  restoreInk(src, labels, ink, review, [16]);
  assert.deepEqual(data, original);
  for (let p = 0; p < labels.length; p++) {
    const inside = p % w >= 47 && p % w < 58 && Math.floor(p / w) >= 45 && Math.floor(p / w) < 51;
    if (inside) assert.equal(labels[p], 16);
    for (let c = 4 * p; c < 4 * p + 4; c++) assert.equal(ink[c], inside ? data[c] : before[c]);
  }
  assert.equal(labels[at(79, 46)], 0);
});

test('an approved cut can restore its own inferred internal fringe without sealing a loop', () => {
  for (const mode of ['inferred', 'source', 'border', 'other', 'alpha'] as const) {
    const { data, ink, labels, cut } = plate();
    cut(50, 55, 8, 5);
    cut(68, 44, 12, 17, paper);
    const p = at(54, 54);
    ink[4 * p + 3] = 86;
    if (mode === 'alpha') data[4 * p + 3] = 86;
    if (mode === 'other') labels[p] = 3;
    if (mode === 'border') for (let y = 20; y < 54; y++) ink[4 * at(54, y) + 3] = 190;
    const src = { width: w, height: h, data };
    const proposal = inkOptions(src, labels, ink, mode !== 'source');
    if (mode === 'other') {
      assert.deepEqual(proposal.options, []);
      assert.throws(() => restoreInk(src, labels, ink, proposal, [16]));
      assert.equal(ink[4 * at(54, 57) + 3], 0);
      continue;
    }
    restoreInk(src, labels, ink, proposal, [16]);
    assert.equal(ink[4 * p + 3], mode === 'inferred' ? 255 : 86, mode);
    assert.equal(ink[4 * at(54, 57) + 3], 255);
    assert.equal(ink[4 * at(72, 51) + 3], 0);
    assert.equal(labels[at(72, 51)], 0);
  }
});

test('a line between two different owners cannot be restored to either by a region choice', () => {
  const { data, ink, labels, cut } = plate();
  for (let y = 20; y < 126; y++) for (let x = 84; x < 144; x++) labels[at(x, y)] = 2;
  cut(83, 30, 2, 75);
  const review = inkOptions({ width: w, height: h, data }, labels, ink);
  assert.equal(review.areas.length, 1);
  assert.deepEqual(review.options, []);
});

test('mixed ink can borrow evidence from another enclosed mark only within the same owner', () => {
  const stroke = [16, 19, 21, 255];
  const shadow = [42, 33, 27, 255];
  for (const setup of ['matched', 'other', 'no mark', 'transparent', 'open', 'wide', 'matte']) {
    const { data, labels, ink, cut } = plate(stroke);
    // A hatch colour also occurs on the backdrop. It is absent from the
    // intact paint, but repeats in a separate mark supported by that paint.
    for (let i = 0; i < labels.length; i++) if (!labels[i] && !(i % 10)) data.set(shadow, 4 * i);
    if (setup === 'other')
      for (let i = 0; i < labels.length; i++) if (i % w >= 80 && labels[i]) labels[i] = 1;
    if (setup !== 'no mark') {
      cut(38, 42, 10, 5, stroke);
      cut(44, 42, 4, 5, shadow);
    }
    const n = setup === 'wide' ? 9 : 3;
    const y = setup === 'open' ? 20 : 48;
    cut(101, y, n, n, shadow);
    cut(101, y, n, 1, stroke);
    cut(80, 64, 3, 3, shadow);
    cut(55, 42, 3, 3, paper);
    if (setup === 'transparent') data[at(102, 49) * 4 + 3] = 128;
    const src = { width: w, height: h, data };
    const before = ink.slice();
    const review = inkOptions(src, labels, ink, setup !== 'matte');
    assert.deepEqual(ink, before);
    assert.equal(review.pixels[at(102, y + 1)], setup === 'matched' ? 16 : 0, setup);
    assert.equal(review.pixels[at(81, 65)], 0);
    assert.equal(review.pixels[at(56, 43)], 0);
    if (setup === 'matched') {
      restoreInk(src, labels, ink, review, [16]);
      const index = 4 * at(102, y + 1);
      assert.deepEqual([...ink.slice(index, index + 4)], shadow);
    }
  }
});

test('the omitted brush colour can be dark or bright and the slit can open onto the backdrop', () => {
  for (const stroke of [
    [21, 28, 30, 255],
    [252, 236, 214, 255],
    [45, 59, 220, 255],
  ]) {
    const { data, ink, labels, cut, review } = plate(stroke);
    cut(40, 20, 2, 80);
    cut(70, 34, 2, 40);
    cut(94, 34, 2, 60, paper);
    const before = [data.slice(), ink.slice(), labels.slice()];
    const { areas, mask, owners } = review();
    assert.deepEqual(
      areas.map((a) => a.bounds),
      [
        [40, 20, 2, 80],
        [70, 34, 2, 40],
      ],
    );
    assert.deepEqual(
      areas.map((a) => a.enclosedPixels),
      [0, 80],
    );
    assert.deepEqual(
      areas.map((a) => a.regions),
      [[16], [16]],
    );
    assert.deepEqual(
      areas.map((a) => a.pixels),
      [160, 80],
    );
    assert.equal(owners[at(40, 65)], 16);
    assert.equal(mask[at(70, 42)], 2);
    for (let p = 0; p < labels.length; p++) {
      if (owners[p]) assert.ok(mask[p] && !labels[p] && !ink[p * 4 + 3]);
      if (p % w === 94 || p % w === 95) assert.equal(mask[p], 0);
    }
    assert.deepEqual([data, ink, labels], before);
  }
});

test('different owners on the two banks permit inspection but never nominate either layer', () => {
  const { cut, labels, review } = plate();
  cut(63, 26, 2, 90);
  for (let p = 0; p < labels.length; p++) if (labels[p] && p % w >= 65) labels[p] = 3;
  const { areas, mask, owners } = review();
  assert.equal(mask[at(63, 55)], 1);
  assert.deepEqual(areas[0].regions, [3, 16]);
  assert.equal(owners[at(63, 55)], 0);
  assert.equal(areas[0].supportedPixels, 0);
});

test('existing alpha, assigned texels, and transparent source pixels are protected', () => {
  const { data, ink, labels, cut, review } = plate();
  cut(63, 26, 2, 90);
  ink[at(63, 34) * 4 + 3] = 1;
  labels[at(63, 46)] = 3;
  data[at(63, 54) * 4 + 3] = 0;
  const { areas, mask, owners } = review();
  assert.ok(areas[0].supportedPixels < areas[0].pixels);
  assert.equal(owners[at(63, 34)], 0);
  assert.equal(owners[at(63, 46)], 0);
  assert.equal(owners[at(63, 54)], 0);
  assert.equal(mask[at(63, 54)], 0);
  assert.equal(owners[at(63, 75)], 16);
});

test('no open background evidence, isolated flecks or a wide region cut cannot authorize a narrow repair', () => {
  const { labels, cut, review } = plate();
  assert.deepEqual(review().areas, []);
  cut(63, 26, 1, 2);
  cut(90, 34, 24, 60);
  assert.deepEqual(review().areas, []);
  // Close the exterior by painting a frame. The actual slits remain unchanged.
  const blocked = plate();
  blocked.cut(39, 26, 2, 90);
  for (let p = 0; p < labels.length; p++) {
    if (p < w || p >= labels.length - w || p % w === 0 || p % w === w - 1) {
      blocked.labels[p] = 4;
      blocked.ink.set(paper, p * 4);
    }
  }
  assert.equal(blocked.review().areas.length, 0);
});

test('one view across an opening can flag a stroke but cannot identify where to put its paint', () => {
  const { cut, review } = plate();
  // At this resolution a three-pixel vertical cut is too wide to qualify
  // diagonally. Only the horizontal section can bridge it in the middle.
  cut(61, 42, 3, 44);
  const { mask, owners } = review();
  assert.equal(mask[at(62, 60)], 1);
  assert.equal(owners[at(62, 60)], 0);
});

test('review is bounded and indices always correspond to the reported areas', () => {
  const { cut, review } = plate();
  const lengths = [24, 50, 31, 78, 42];
  lengths.forEach((n, i) => cut(40 + 18 * i, 30, 2, n));
  const { areas, mask, owners } = review();
  assert.deepEqual(
    areas.map((a) => a.pixels),
    [156, 100, 84],
  );
  assert.equal(mask[at(40, 30)], 0);
  assert.equal(owners[at(76, 50)], 0);
  assert.equal(mask[at(94, 50)], 1);
  assert.equal(mask[at(58, 50)], 2);
  for (let i = 0; i < areas.length; i++) {
    const selected = mask.map((v) => Number(v === i + 1));
    assert.equal(
      areas[i].pixels,
      selected.reduce((n, k) => n + k, 0),
    );
    assert.equal(
      areas[i].supportedPixels,
      selected.reduce((n, k, p) => n + Number(!!(k && owners[p])), 0),
    );
  }
});
