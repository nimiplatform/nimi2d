import assert from 'node:assert/strict';
import { test } from 'node:test';
import { referencePaint, applyReferencePaint, NoRecoverableInk } from '../../src/rig/agent/reference-paint';
import { reviewedInk } from '../../src/rig/agent/map-review';

const width = 72,
  height = 48;
const at = (x: number, y: number) => x + y * width;
const selection = { region: 12, polygon: [9, 13, 48, 13, 48, 33, 9, 33] };
const stroke = [59, 36, 34, 255],
  paper = [236, 231, 207, 255];

function material() {
  const labels = new Uint8Array(width * height);
  const data = new Uint8ClampedArray(labels.length * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = at(x, y);
      if (x >= 6 && x < 64 && y >= 6 && y < 43) {
        labels[p] = selection.region;
        data.set(x < 13 ? stroke : [196, 149, 90, 255], 4 * p);
      } else data.set(paper, 4 * p);
    }
  const source = { width, height, data },
    ink = data.slice();
  for (let p = 0; p < labels.length; p++) if (!labels[p]) ink.fill(0, 4 * p, 4 * p + 4);
  const hole = (x: number, y: number, color = stroke) => {
    const p = at(x, y);
    data.set(color, 4 * p);
    labels[p] = 0;
    ink.fill(0, 4 * p, 4 * p + 4);
    return p;
  };
  return { source, ink, labels, hole };
}

test('a failed recovery distinguishes an intact region from another owner and a protected gap', () => {
  const { source, ink, labels, hole } = material();
  const inspect = (surface: boolean, reserved?: Uint8Array) => {
    try {
      referencePaint(source, labels, ink, { ...selection, surface }, reserved);
      assert.fail('unexpected patch');
    } catch (error) {
      assert.ok(error instanceof NoRecoverableInk);
      return error.inspected;
    }
  };
  const n = 39 * 20;
  assert.deepEqual(inspect(true), { visible: n, unchanged: n, otherRegion: 0, gaps: 0 });
  labels[at(16, 20)] = 2;
  const gap = hole(20, 20, paper);
  const protectedGap = new Uint8Array(labels.length);
  protectedGap[gap] = 1;
  assert.deepEqual(inspect(true, protectedGap), { visible: n, unchanged: n - 2, otherRegion: 1, gaps: 0 });
  assert.deepEqual(inspect(false), { visible: n, unchanged: n - 2, otherRegion: 1, gaps: 1 });
  assert.equal(ink[4 * gap + 3], 0);
  assert.equal(labels[at(16, 20)], 2);
});

test('a detail choice uses only strokes in the shown column and preserves the other selections', () => {
  const { source, ink, labels, hole } = material();
  const point = hole(22, 20);
  const patch = referencePaint(source, labels, ink, selection);
  const shown = new Map([[selection.region, patch]]);
  assert.deepEqual(reviewedInk(shown, [2]), { restore: [2], patches: [] });
  assert.throws(() => reviewedInk(shown, [], [2]), /对照/);
  assert.throws(() => reviewedInk(undefined, [], [12]), /对照/);
  assert.throws(() => reviewedInk(shown, [], [12, 12]), /一次/);
  const selected = reviewedInk(shown, [2, 12], [12]);
  assert.deepEqual(selected.restore, [2, 12]);
  assert.equal(selected.patches.length, 1);
  assert.equal(labels[point], 0);
  applyReferencePaint(source, labels, ink, selected.patches[0]);
  assert.equal(labels[point], 12);
});

test('only the chosen material enters the mask and preview and application use identical source pixels', () => {
  const { source, ink, labels, hole } = material();
  const lost = [hole(21, 20), hole(22, 20), hole(22, 21)];
  ink.set([70, 66, 47, 5], 4 * lost[1]);
  ink.set([65, 42, 31, 42], 4 * lost[2]);
  labels[lost[2]] = selection.region;
  hole(30, 20, paper);
  hole(34, 20, [...stroke.slice(0, 3), 0]);
  hole(38, 20, [...stroke.slice(0, 3), 254]);
  hole(51, 20);
  const foreign = hole(19, 24);
  labels[foreign] = 2;
  const initial = [source.data.slice(), labels.slice(), ink.slice()];
  const review = referencePaint(source, labels, ink, selection);
  assert.deepEqual([source.data, labels, ink], initial);
  assert.deepEqual(review.bounds, [21, 20, 2, 2]);
  assert.equal(review.pixels, lost.length);
  const assigned = labels.slice(),
    paint = ink.slice();
  applyReferencePaint(source, assigned, paint, review);
  for (let p = 0; p < labels.length; p++) {
    const selected = lost.includes(p);
    assert.equal(review.mask[p], Number(selected));
    assert.equal(assigned[p], selected ? selection.region : labels[p]);
    for (let c = 4 * p; c < 4 * p + 4; c++) assert.equal(paint[c], selected ? source.data[c] : ink[c]);
  }
  assert.deepEqual([source.data, labels, ink], initial);
  assert.throws(() => applyReferencePaint(source, assigned, paint, review));
});

test('local paint cannot consume an isolated stroke waiting for a separate decision', () => {
  const { source, ink, labels, hole } = material();
  const reserved = new Uint8Array(labels.length);
  const separate = hole(21, 20),
    local = hole(32, 20);
  ink.set([32, 43, 28, 93], 4 * separate);
  reserved[separate] = 1;
  const preview = referencePaint(source, labels, ink, selection, reserved);
  assert.equal(preview.pixels, 1);
  applyReferencePaint(source, labels, ink, preview);
  assert.equal(labels[local], selection.region);
  assert.equal(labels[separate], 0);
  assert.deepEqual([...ink.slice(4 * separate, 4 * separate + 4)], [32, 43, 28, 93]);
});

test('two matching banks do not own the visible paper or a mixed-layer opening', () => {
  const { source, ink, labels, hole } = material();
  for (let y = 15; y < 26; y++) for (let x = 20; x < 25; x++) hole(x, y, paper);
  // One fleck of the target colour in an actual opening is still detached.
  hole(22, 20);
  assert.throws(() => referencePaint(source, labels, ink, selection), /没有能确认/);
  for (let y = 15; y < 26; y++) {
    for (let x = 20; x < 25; x++) hole(x, y);
    labels[at(25, y)] = 3;
  }
  assert.throws(() => referencePaint(source, labels, ink, selection), /没有能确认/);
});

test('transparent original art preserves real holes, including selections which touch the edge', () => {
  const { source, ink, labels, hole } = material();
  for (let p = 0; p < labels.length; p++) if (!labels[p]) source.data[4 * p + 3] = 0;
  const chosen = hole(24, 17);
  const keep = hole(28, 17, [0, 0, 0, 0]);
  const rect = [0, 0, 31, 0, 31, 34, 0, 34];
  const review = referencePaint(source, labels, ink, { region: 12, polygon: rect });
  assert.equal(review.mask[chosen], 1);
  assert.equal(review.mask[keep], 0);
});

test('a single crossing cannot bridge an opening, but a fine stroke can reach the outer contour', () => {
  const { source, labels, ink, hole } = material();
  for (let x = 22; x < 40; x++) {
    hole(x, 18, paper);
    hole(x, 19);
    hole(x, 20, paper);
  }
  assert.throws(() => referencePaint(source, labels, ink, selection), /没有能确认/);
  const line = Array.from({ length: 24 }, (_, i) => hole(6 + i, 27));
  const diagonal = Array.from({ length: 20 }, (_, i) => hole(6 + i, 31 + Math.floor(i / 2)));
  const review = referencePaint(source, labels, ink, {
    region: selection.region,
    polygon: [0, 12, 48, 12, 48, 43, 0, 43],
  });
  assert.equal(review.pixels, line.length + diagonal.length);
  for (const p of [...line, ...diagonal]) assert.equal(review.mask[p], 1);
  for (let x = 22; x < 40; x++) assert.equal(review.mask[at(x, 19)], 0);
});

test('invalid geometry, missing targets and changed inputs fail before a single label is written', () => {
  const { source, ink, labels, hole } = material();
  hole(21, 20);
  const last = hole(23, 21);
  for (const polygon of [
    [1, 2],
    [1, 2, 3, 4, 5, 6, 7],
    [-1, 2, 3, 4, 5, 6],
    [1, 2, 3, 4, 5, 0.5],
    [9, 13, 48, 33, 48, 13, 9, 33],
    [9, 13, 9, 13, 45, 21],
    new Array(98).fill(0),
  ])
    assert.throws(() => referencePaint(source, labels, ink, { region: 12, polygon }));
  for (const region of [0, 1, 17, 12.5])
    assert.throws(() => referencePaint(source, labels, ink, { ...selection, region }));
  assert.throws(() => referencePaint(source, labels.slice(1), ink, selection));
  for (const action of ['origin', 'colour', 'owner', 'claimed', 'mask', 'target']) {
    const review = referencePaint(source, labels, ink, selection);
    const changed = { ...source, data: source.data.slice() },
      copy = ink.slice(),
      next = labels.slice();
    if (action === 'origin') changed.data[4 * last]++;
    if (action === 'colour') copy[4 * last + 1]++;
    if (action === 'owner') next[last] = 2;
    if (action === 'claimed') next[last] = selection.region;
    if (action === 'target') review.region = 3;
    if (action === 'mask') review.mask[at(28, 28)] = 1;
    const before = [next.slice(), copy.slice()];
    assert.throws(() => applyReferencePaint(changed, next, copy, review));
    assert.deepEqual([next, copy], before);
  }
});

test('an explicit surface proposal can preview paper-coloured face ink without assigning it by default', () => {
  const { source, ink, labels, hole } = material();
  for (let y = 15; y < 26; y++) for (let x = 20; x < 25; x++) hole(x, y, paper);
  const untouched = hole(55, 20, paper);
  const gap = hole(31, 19, [0, 0, 0, 0]);
  const before = [labels.slice(), ink.slice()];
  const pick = { ...selection, surface: true };
  assert.throws(() => referencePaint(source, labels, ink, selection), /没有能确认/);
  const shown = referencePaint(source, labels, ink, pick);
  assert.equal(shown.pixels, 55);
  assert.equal(shown.mask[untouched], 0);
  assert.equal(shown.mask[gap], 0);
  assert.deepEqual([labels, ink], before);
  for (let y = 15; y < 26; y++) labels[at(25, y)] = 4;
  assert.throws(() => referencePaint(source, labels, ink, pick), /没有能确认/);
});
