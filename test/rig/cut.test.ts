import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutLabels, CutIssue } from '../../src/rig/cut';
import { restU, type Point } from '../../src/rig/rig';

function bitmap(width = 40, height = 20) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let x = 0; x < width; x++)
    for (let y = 0; y < height; y++)
      data.set([x, y, 91, x === 0 ? 0 : y === 0 ? 87 : 255], 4 * (x + y * width));
  return { width, height, data };
}
const layer = { x: 100, y: 200, w: 80, h: 60 };
test('a local cut uses the actual document scale, preserves alpha and cannot erase the entire parent', () => {
  const image = bitmap(),
    original = image.data.slice();
  const polygon: Point[] = [
    [116, 185],
    [148, 185],
    [148, 230],
    [116, 230],
  ];
  const { labels, box } = cutLabels(image, layer, polygon);
  assert.deepEqual(box, { x: 8, y: 0, w: 16, h: 10 });
  assert.equal(labels[0], 0);
  assert.equal(labels[7], 1);
  assert.equal(labels[8], 2);
  assert.equal(labels[9 * 40 + 23], 2);
  assert.equal(labels[9 * 40 + 24], 1);
  assert.equal(labels[10 * 40 + 8], 1);
  assert.deepEqual(image.data, original);
  for (const path of [
    [],
    [
      [0, 0],
      [1, 1],
      [0, 2],
    ],
    [
      [0, 0],
      [500, 0],
      [500, 500],
      [0, 500],
    ],
  ]) {
    assert.throws(() => cutLabels(image, layer, path as Point[]), CutIssue);
  }
});
test('concave cuts on a widened sleeve match the neutral mesh on both sides of the notch', () => {
  const image = bitmap();
  const path: Point[] = [
    [100, 220],
    [180, 220],
    [180, 270],
    [156, 270],
    [156, 237],
    [132, 237],
    [132, 270],
    [100, 270],
  ];
  for (const breadth of [0.7, 1, 1.4]) {
    const { labels } = cutLabels(image, layer, path, breadth);
    for (let p = 0; p < labels.length; p++) {
      const v = (Math.floor(p / 40) + 0.5) / 20;
      const x = layer.x + 80 * restU(((p % 40) + 0.5) / 40, v, breadth);
      const y = layer.y + 60 * v;
      const inside = x >= 100 && x < 180 && y >= 220 && (y < 237 || x < 132 || x >= 156);
      assert.equal(labels[p], p % 40 === 0 ? 0 : inside ? 2 : 1);
    }
  }
});
