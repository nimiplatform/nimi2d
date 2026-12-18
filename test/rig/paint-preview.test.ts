import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paintChanges } from '../../src/rig/agent/paint-preview';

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
  assert.deepEqual([...changes.changed.keys()].filter((p) => changes.changed[p]), [34, 42, 69]);
  assert.deepEqual(current.data, previous);
  assert.deepEqual(proposed.data, next);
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
