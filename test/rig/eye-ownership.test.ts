import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertEyeOwnership, protectFaceFill } from '../../src/rig/agent/eye-ownership';
import type { Active } from '../../src/rig/project';
import type { Layer, Role } from '../../src/rig/rig';

// Integer, unscaled source layers. Keep the actual crop positions and
// alpha of each pixel copied across the Node canvas boundary.
function bitmap(w: number, h: number, read: (u: number, v: number) => number[] = () => [0, 0, 0, 0]) {
  let data = new Uint8ClampedArray(w * h * 4);
  for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) data.set(read(u, v), 4 * (v * w + u));
  const image = {
    width: w,
    height: h,
    getContext: () => ({
      getImageData: () => ({ width: image.width, height: image.height, data: data.slice() }),
      putImageData: (next: ImageData) => {
        data = next.data.slice();
      },
      clearRect: () => {
        data.fill(0);
      },
      drawImage: (other: HTMLCanvasElement, x: number, y: number) => {
        if (data.length !== image.width * image.height * 4)
          data = new Uint8ClampedArray(image.width * image.height * 4);
        const src = other.getContext('2d')!.getImageData(0, 0, other.width, other.height).data;
        for (let v = 0; v < other.height; v++)
          for (let u = 0; u < other.width; u++) {
            if (u + x < 0 || v + y < 0 || u + x >= image.width || v + y >= image.height) continue;
            const i = 4 * (u + v * other.width);
            if (src[i + 3]) data.set(src.subarray(i, i + 4), 4 * (u + x + (v + y) * image.width));
          }
      },
    }),
  };
  return image as unknown as HTMLCanvasElement;
}
test.before(() =>
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => bitmap(0, 0) },
  }),
);
test.after(() => Reflect.deleteProperty(globalThis, 'document'));

const white = {
  name: 'eye_R_sclera',
  x: 12,
  y: 21,
  w: 9,
  h: 5,
  texture: bitmap(9, 5, () => [220, 211, 184, 255]),
};
const iris = { name: 'eye_R_iris', x: 15, y: 22, w: 3, h: 3, texture: bitmap(3, 3, () => [18, 24, 32, 255]) };
const face = (alpha: (x: number, y: number) => number = () => 255): Layer => ({
  id: 'p0',
  name: 'face',
  x: 10,
  y: 20,
  w: 15,
  h: 8,
  texture: bitmap(15, 8, (x, y) => [201, 170, 152, alpha(x + 10, y + 20)]),
});
function work(original: Layer, current = original, cover?: Role, dir = -1) {
  const parts = [{ layer: current, map: current.texture, joint: { role: 'face', dir: 1 } }];
  if (cover) parts.push({ layer: { ...iris, id: 'p1' }, map: iris.texture, joint: { role: cover, dir } });
  return { original: { page: { layers: [original] } }, figure: { parts } } as unknown as Active;
}

test('a tiny unlit iris survives a clipped eye corner, feathered edges and correction of the same eye', () => {
  const original = face((x) => (x < 14 ? 0 : x === 15 ? 75 : 255));
  for (const role of ['white', 'blink', 'lash', 'iris', 'light'] as const)
    assert.doesNotThrow(() => assertEyeOwnership(work(original, face(), role), [white, iris]));
  assert.throws(() => assertEyeOwnership(work(original, face(), 'white', 1), [white, iris]), /遮挡/);
  assert.throws(() => assertEyeOwnership(work(original, face(), 'hair'), [white, iris]), /遮挡/);
});

test('a re-filled face cannot claim a pupil from the backdrop, a missing centre or an unrelated opening', () => {
  const empty = face((x) => (x >= 15 && x <= 17 ? 0 : 255)),
    hole = face((x, y) => (x === 16 && y === 23 ? 0 : 255));
  for (const blocked of [empty, hole]) {
    assert.throws(() => assertEyeOwnership(work(blocked, face()), [white, iris]), /背景/);
    assert.throws(() => assertEyeOwnership(work(face(), blocked), [white, iris]), /背景/);
  }
  assert.throws(
    () => assertEyeOwnership(work(face((x) => (x >= 15 && x <= 17 ? 255 : 0))), [white, iris]),
    /背景/,
  );
  assert.throws(() => assertEyeOwnership(work(face()), [white, { ...iris, x: 20 }]), /背景/);
});

test('a diagonal lash plus lighter skin lacks pupil depth while a slanted dark iris stays usable', () => {
  const sloped = (deep: boolean) => ({
    ...iris,
    y: 21,
    w: 6,
    h: 5,
    texture: bitmap(6, 5, (x, y) => {
      const row = y - Math.floor(x / 2);
      if (row < 0 || row > 2) return [0, 0, 0, 0];
      return row === 0 || (deep && row === 1 && x >= 2 && x <= 3) ? [22, 18, 13, 255] : [173, 148, 120, 255];
    }),
  });
  assert.throws(() => assertEyeOwnership(work(face()), [white, sloped(false)]), /闭眼/);
  assert.doesNotThrow(() => assertEyeOwnership(work(face()), [white, sloped(true)]));
});

test('the visible opening clips to the original face without cutting its iris, reflection or lash', () => {
  const original = face((x) => (x > 18 ? 0 : x === 18 ? 96 : 255));
  const open = {
    ...white,
    texture: bitmap(9, 5, (x, y) =>
      x >= 7 || (x >= 3 && x < 6 && y >= 1 && y <= 3) ? [255, 255, 255, 255] : [210, 206, 191, 255],
    ),
  };
  const lash = {
    ...open,
    name: 'eye_R_lash',
    y: open.y - 1,
    h: 1,
    texture: bitmap(9, 1, () => [32, 22, 14, 255]),
  };
  const glint = {
    name: 'eye_R_highlight',
    x: iris.x + 1,
    y: iris.y + 1,
    w: 1,
    h: 1,
    texture: bitmap(1, 1, () => [255, 254, 247, 255]),
  };
  const layers = assertEyeOwnership(work(original, face()), [open, iris, glint, lash]);
  const pixel = (piece: Omit<Layer, 'id'>, x: number, y: number) => {
    const ink = piece.texture.getContext('2d')!.getImageData(0, 0, piece.w, piece.h).data;
    const i = 4 * (x + piece.w * y);
    return [...ink.subarray(i, i + 4)];
  };
  assert.equal(pixel(layers[0], 7, 2)[3], 0);
  assert.equal(pixel(layers[0], 6, 2)[3], 96);
  assert.deepEqual(pixel(layers[0], 4, 2), [210, 206, 191, 255]);
  assert.deepEqual(pixel(layers[1], 1, 1), [18, 24, 32, 255]);
  assert.deepEqual(pixel(layers[2], 0, 0), [255, 254, 247, 255]);
  assert.deepEqual(pixel(layers[3], 0, 0), [32, 22, 14, 255]);
  assert.equal(pixel(layers[3], 8, 0)[3], 0);
  assert.equal(pixel(open, 7, 2)[3], 255);
  assert.throws(() => assertEyeOwnership(work(original), [open, iris, { ...glint, x: 19 }, lash]), /背景/);
  const punctured = { ...white, texture: bitmap(9, 5, (x, y) => [0, 0, 0, x === 4 && y === 2 ? 0 : 255]) };
  assert.throws(() => assertEyeOwnership(work(face()), [punctured, iris]), /背景/);
});

test('a sampling margin cannot fill transparent pixels or erase a partially transparent edge', () => {
  const level = new Int32Array([-1, -1, -1, 0]);
  const ink = new Uint8ClampedArray([0, 0, 0, 0, 83, 68, 51, 48, 82, 71, 66, 255, 41, 35, 29, 255]);
  const restore = protectFaceFill(level, ink);
  assert.deepEqual([...level], [0, -1, -1, 0]);
  ink.set([167, 136, 131, 255, 169, 134, 132, 255], 4);
  restore();
  assert.deepEqual([...ink], [0, 0, 0, 0, 83, 68, 51, 48, 169, 134, 132, 255, 41, 35, 29, 255]);
});
