import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paintChanges, paintFocus } from '../../src/rig/agent/paint-preview';

function raster(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  const put = (x: number, y: number, rgba: number[]) => data.set(rgba, 4 * (y * width + x));
  return { width, height, data, put };
}

test('a hidden patch or empty RGB under a transparent pixel needs no visible review', () => {
  const current = raster(4, 3);
  const proposed = raster(4, 3);
  for (const view of [current, proposed]) view.put(2, 1, [44, 83, 75, 255]);
  proposed.put(1, 2, [220, 36, 74, 0]);
  assert.equal(paintChanges(current, proposed), undefined);
});

test('use the latest composite and include erased, translucent and newly painted edge pixels', () => {
  const current = raster(10, 7);
  const proposed = raster(10, 7);
  for (const view of [current, proposed]) view.put(0, 0, [191, 76, 57, 255]);
  current.put(2, 4, [33, 24, 55, 174]);
  current.put(4, 3, [80, 72, 222, 255]);
  proposed.put(4, 3, [80, 72, 221, 255]);
  proposed.put(9, 6, [48, 32, 93, 127]);
  const previous = current.data.slice();
  const next = proposed.data.slice();
  const changes = paintChanges(current, proposed)!;
  assert.equal(changes.pixels, 3);
  assert.equal(changes.maxDelta, 174);
  assert.deepEqual(changes.bounds, [2, 3, 8, 4]);
  assert.deepEqual(
    [...changes.changed.keys()].filter((p) => changes.changed[p]),
    [34, 42, 69],
  );
  assert.deepEqual(current.data, previous);
  assert.deepEqual(proposed.data, next);
});

test('a new hole cannot be hidden by adding equal coverage elsewhere', () => {
  const before = raster(8, 2),
    after = raster(8, 2);
  before.put(1, 0, [30, 30, 30, 255]);
  before.put(5, 0, [20, 30, 40, 201]);
  after.put(5, 0, [20, 30, 40, 150]);
  after.put(2, 1, [30, 30, 30, 255]);
  after.put(3, 1, [30, 30, 30, 51]);
  for (const image of [before, after]) image.put(7, 0, [40, 20, image === before ? 0 : 230, 255]);
  const change = paintChanges(before, after, { x: 0, y: 1, w: 4, h: 1 })!;
  assert.equal(change.lostCoveragePx, 1.2);
  assert.equal(change.addedCoveragePx, 1.2);
  assert.equal(change.clearedPx, 1);
  assert.equal(change.outside, 3);
});

test('a single alpha change has nonempty bounds, even at the canvas origin', () => {
  const current = raster(2, 2);
  const proposed = raster(2, 2);
  current.put(0, 0, [38, 72, 169, 255]);
  proposed.put(0, 0, [38, 72, 169, 254]);
  const changes = paintChanges(current, proposed)!;
  assert.deepEqual(changes.bounds, [0, 0, 1, 1]);
  assert.equal(changes.maxDelta, 1);
  assert.equal(changes.pixels, 1);
  assert.throws(() => paintChanges(current, raster(1, 4)), /尺寸/);
});

test('choose the most overlapping exposure on this layer and include the moving brush in the view', () => {
  const box = paintFocus(
    800,
    640,
    'p1',
    [200, 210, 30, 25],
    [
      { base: 'p2', ms: 800, restBounds: [200, 210, 30, 25], bounds: [270, 160, 30, 25] },
      { base: 'p1', ms: 840, restBounds: [225, 210, 22, 25], bounds: [220, 230, 22, 25] },
      { base: 'p1', ms: 890, restBounds: [200, 210, 21, 25], bounds: [310, 140, 21, 25] },
    ],
  );
  assert.equal(box.ms, 890);
  assert.ok(box.x <= 200 && box.y <= 140);
  assert.ok(box.x + box.w >= 340 && box.y + box.h >= 235);
});

test('an unrelated or touching exposure cannot choose the frame and a clipped view stays inside the canvas', () => {
  const box = paintFocus(
    300,
    220,
    'p1',
    [285, 200, 15, 20],
    [
      { base: 'p2', ms: 800, restBounds: [285, 200, 15, 20], bounds: [110, 90, 15, 20] },
      { base: 'p1', ms: 890, restBounds: [265, 200, 20, 20], bounds: [285, 200, 20, 20] },
    ],
  );
  assert.equal(box.ms, 1460);
  assert.equal(box.x + box.w, 300);
  assert.equal(box.y + box.h, 220);
});

test('full-frame differences remain counted even when a tiny brush preview excludes a distant mark', () => {
  const current = raster(320, 210),
    proposed = raster(320, 210);
  const focus = paintFocus(320, 210, 'p1', [90, 120, 8, 8], []);
  assert.equal(paintChanges(current, proposed, focus), undefined);
  proposed.put(91, 126, [50, 70, 80, 230]);
  proposed.put(317, 6, [10, 0, 0, 255]);
  const moved = paintChanges(current, proposed, focus)!;
  assert.equal(moved.pixels, 2);
  assert.equal(moved.outside, 1);
  assert.equal(moved.changed[126 * 320 + 91], 230);
  assert.deepEqual(moved.bounds, [91, 6, 227, 121]);
});
