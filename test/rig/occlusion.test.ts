import { test } from 'node:test';
import assert from 'node:assert/strict';
import { covered, extendInk } from '../../src/rig/agent/occlusion';

test('a hidden texel touching partial coverage or a second owner is not safe to recolour', () => {
  const width = 9;
  const matte = new Uint8ClampedArray(width * width * 4).fill(255);
  const labels = new Uint8Array(width * width).fill(1);
  const centre = 4 * width + 4;
  assert.ok(covered(centre, width, labels, matte));
  assert.ok(!covered(width, width, labels, matte));
  assert.ok(!covered(width * 4 - 2, width, labels, matte));
  assert.ok(!covered(4, width, labels, matte));
  labels[centre + width + 1] = 2;
  assert.ok(!covered(centre, width, labels, matte));
  labels.fill(1);
  matte[4 * (centre - 2 * width) + 3] = 254;
  assert.ok(!covered(centre, width, labels, matte));
});

test('high contrast along a seam does not turn into long bands under an occluder in either axis', () => {
  const width = 48;
  for (const vertical of [false, true]) {
    const data = new Uint8ClampedArray(width * width * 4);
    const distance = new Int16Array(width * width);
    const labels = new Uint8Array(width * width);
    const at = (x: number, y: number) => (vertical ? x * width + y : y * width + x);
    const queue = [];
    // The last visible column has alternating fine pen and paper strokes.
    // The temporary nearest copy would repeat these lines to the far edge.
    for (let x = 0; x < width; x++) {
      for (let y = 0; y < width; y++) {
        const p = at(x, y);
        const shade = y % 2 ? 30 : 240;
        data.set([shade, 90, 255 - shade, 255], 4 * p);
        labels[p] = x < 12 ? 1 : 2;
        if (x < 12) continue;
        distance[p] = x - 11;
        queue.push(p);
      }
    }
    const original = data.slice();
    const hidden = Uint32Array.from(queue.filter((p) => covered(p, width, labels, data)));
    extendInk({ data, width }, distance, hidden);
    for (let p = 0; p < labels.length; p++) {
      const i = p * 4;
      assert.equal(data[i + 3], 255);
      assert.equal(data[i + 1], 90);
      if (!distance[p] || !covered(p, width, labels, original))
        assert.deepEqual(data.subarray(i, i + 4), original.subarray(i, i + 4));
    }
    const sample = Array.from({ length: 24 }, (_, i) => data[at(32, i + 12) * 4]);
    assert.ok(Math.max(...sample) - Math.min(...sample) < 20);
    assert.ok(sample.every((value) => value > 30 && value < 240));
  }
});

test('coarse samples cannot cross a transparent gap between painted islands', () => {
  const width = 19;
  const data = new Uint8ClampedArray(width * 3 * 4);
  const distance = new Int16Array(width * 3).fill(-1);
  const hidden = [];
  for (let x = 0; x < width; x++) {
    for (const y of [0, 2]) {
      const i = y * width + x;
      data.set(y ? [0, 0, 255, 255] : [255, 0, 0, 255], 4 * i);
      distance[i] = x;
      if (x) hidden.push(i);
    }
  }
  const original = data.slice();
  extendInk({ data, width }, distance, Uint32Array.from(hidden));
  assert.deepEqual(data, original);
});
