import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blendTexture } from '../../src/rig/agent/blend';

function patch(width: number, height: number, paint: (x: number, y: number) => number[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(paint(x, y), 4 * (x + y * width));
  return { width, height, data } as ImageData;
}

test('flat offsets and isolated texels introduce no false gradients or row wrap', () => {
  const a = patch(7, 4, () => [45, 40, 35, 255]);
  const shifted = patch(7, 4, () => [195, 192, 166, 255]);
  assert.deepEqual(blendTexture(a, shifted), a);
  const corners = patch(7, 4, (x, y) =>
    x === 6 && y === 0 ? [170, 45, 35, 255] : x === 0 && y === 1 ? [90, 110, 147, 255] : [45, 40, 35, 255],
  );
  assert.deepEqual(blendTexture(a, corners), a);
});

test('a masked bright fabric transfers texture without copying its bright flat field', () => {
  const a = patch(31, 19, () => [45, 40, 35, 255]);
  const original = a.data.slice();
  const shifted = patch(31, 19, (x, y) => {
    const grain = (x + y) % 2 ? 13 : -13;
    return x > 2 && y > 1 && x < 28 && y < 17
      ? [175 + grain, 164 + grain, 150 + grain, 255]
      : [45, 40, 35, 255];
  });
  const b = blendTexture(a, shifted);
  let interior = 0,
    edgeWorst = 0;
  for (let y = 0; y < 19; y++)
    for (let x = 0; x < 31; x++) {
      const i = 4 * (x + y * 31);
      assert.equal(b.data[i + 3], 255);
      if (x <= 2 || y <= 1 || x >= 28 || y >= 17)
        assert.deepEqual(b.data.slice(i, i + 4), a.data.slice(i, i + 4));
      if (x === 3 || y === 2 || x === 27 || y === 16)
        edgeWorst = Math.max(edgeWorst, Math.abs(b.data[i] - 45));
      if (x > 6 && x < 23 && y > 5 && y < 13) interior = Math.max(interior, Math.abs(b.data[i] - 45));
    }
  assert.ok(edgeWorst <= 16 && interior >= 12);
  assert.deepEqual(a.data, original);
});

test('a translucent lock or unpainted line separates islands and never changes alpha', () => {
  for (const alpha of [0, 1, 160, 254, 255]) {
    const base = patch(9, 7, (x) => [50, 40, 35, x === 4 ? alpha : 255]);
    const move = (e: number) =>
      patch(9, 7, (x, y) =>
        x === 4 && alpha === 255
          ? [50, 40, 35, 255]
          : [100 + ((x + y) % 2) * 9 + (x > 4 ? e : 0), 160, 120, 255],
      );
    const p = blendTexture(base, move(30)).data,
      q = blendTexture(base, move(120)).data;
    for (let y = 0; y < 7; y++) {
      assert.deepEqual(p.slice(y * 36, y * 36 + 20), q.slice(y * 36, y * 36 + 20));
      assert.deepEqual(p.slice(y * 36 + 16, y * 36 + 20), base.data.slice(y * 36 + 16, y * 36 + 20));
    }
  }
});
