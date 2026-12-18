import assert from 'node:assert/strict';
import { test } from 'node:test';
import { separatePixels, supportLens } from '../../src/rig/separate';
import type { Page } from '../../src/rig/rig';

function sleeves() {
  const w = 56,
    h = 32;
  const page: Page = {
    w,
    h,
    warnings: [],
    layers: ['sleeve_R', 'arm_R', 'sleeve_L', 'arm_L'].map((name, i) => ({
      id: 'p' + i,
      name,
      x: i < 2 ? 4 : 34,
      y: i % 2 ? 16 : 4,
      w: 18,
      h: 12,
      texture: {} as HTMLCanvasElement,
    })),
  };
  const guide = new Uint8ClampedArray(w * h * 4);
  const owners = new Uint8Array(w * h);
  const sleeve = [66, 101, 157, 255];
  const skin = [238, 184, 152, 255];
  for (const [i, layer] of page.layers.entries()) {
    for (let y = layer.y; y < layer.y + layer.h; y++)
      for (let x = layer.x; x < layer.x + layer.w; x++) {
        const at = y * w + x;
        owners[at] = i + 1;
        guide.set(i % 2 ? skin : sleeve, 4 * at);
      }
  }
  return { page, guide, owners, sleeve, skin };
}

test('slightly longer left cuff follows the paint, keeping its mirrored sleeve and both hands independent', () => {
  const { page, guide, owners, sleeve } = sleeves();
  const { w } = page;
  const input = guide.slice();
  const unchanged = owners.slice();
  for (let x = 34; x < 52; x++) input.set(sleeve, (16 * w + x) * 4);
  // Retain bright embroidery even though its colour resembles the hand.
  input.set([247, 195, 168, 255], (15 * w + 42) * 4);
  const labels = separatePixels(page, input, guide, owners, 3)?.labels;
  assert.ok(labels);
  assert.deepEqual(owners, unchanged);
  for (let i = 0; i < labels.length; i++) {
    const onCuff = i >= 16 * w + 34 && i < 16 * w + 52;
    assert.equal(labels[i], onCuff ? 3 : owners[i], 'pixel ' + i);
  }
});

test('small transparent gaps survive; empty art and substantial unmatched strokes require review', () => {
  const { page, guide, owners, skin } = sleeves();
  const source = guide.slice();
  const hole = page.w * 12 + 10;
  source[4 * hole + 3] = 0;
  assert.equal(separatePixels(page, source, guide, owners, 3)?.labels[hole], 0);
  for (let y = 10; y < 25; y++) source.set(skin, 4 * (page.w * y + 28));
  assert.equal(separatePixels(page, source, guide, owners, 3), undefined);
  assert.equal(separatePixels(page, source.fill(0), guide, owners, 3), undefined);
});

test('adjacent colours cannot erase visible accessories or claim transparent or occluded ink', () => {
  const { page, guide, owners, sleeve, skin } = sleeves();
  const { w } = page;
  guide.fill(0);
  owners.fill(0);
  const brass = [205, 140, 42, 255];
  const input = guide.slice();
  // Two tiny patches touch. The original colours make the first look like
  // the second, and the second look like the coat. The pin is fully hidden.
  for (const [i, name] of ['coat', 'pin', 'pocket', 'button'].entries()) page.layers[i].name = name;
  for (let y = 5; y < 20; y++)
    for (let x = 5; x < 40; x++) {
      const p = y * w + x;
      const id = y >= 10 && y <= 12 && x >= 11 && x <= 14 ? (x <= 12 ? 3 : 4) : 1;
      owners[p] = id;
      guide.set(id === 3 ? brass : id === 4 ? skin : sleeve, 4 * p);
      input.set(id === 3 ? skin : sleeve, 4 * p);
    }
  const hole = 11 * w + 11;
  input[4 * hole + 3] = 0;
  const original = input.slice();
  const expected = owners.slice();
  expected[hole] = 0;
  assert.deepEqual(separatePixels(page, input, guide, owners, 3)?.labels, expected);
  assert.deepEqual(input, original);
  // A patch without corresponding pixels is not evidence of a new part.
  for (let p = 0; p < owners.length; p++) if (owners[p] === 3) input[4 * p + 3] = 0;
  assert.equal(separatePixels(page, input, guide, owners, 3)?.labels.includes(3), false);
});

test('a lens supports connected iris and glint strokes without duplicating them into the white', () => {
  const w = 12;
  const source = new Uint8ClampedArray(w * 6 * 4);
  const labels = new Uint8Array(w * 6);
  const data = new Uint8ClampedArray(8 * 4 * 4);
  const white = [237, 226, 207, 255];
  const layer = { left: 2, top: 1, imageData: { data, width: 8, height: 4 } as ImageData };
  const index = (x: number, y: number) => (x + y * 8) * 4;
  const pixel = (x: number, y: number) => [...data.slice(index(x, y), index(x, y) + 4)];
  function ink(x: number, y: number, id: number, alpha = 255) {
    const p = (y + 1) * w + x + 2;
    labels[p] = id;
    source.set([20, 15, 36, alpha], p * 4);
  }
  data.set(white, index(1, 0));
  data.set([202, 198, 182, 48], index(4, 2));
  ink(2, 1, 2);
  ink(3, 2, 3);
  ink(4, 2, 2);
  ink(4, 3, 2, 0);
  ink(5, 2, 4); // Another eye
  ink(7, 1, 2); // Detached from the mask
  supportLens(layer, new Set([2, 3]), labels, source, w);
  assert.deepEqual(pixel(2, 1), white);
  assert.deepEqual(pixel(3, 2), white);
  assert.deepEqual(pixel(4, 2), [202, 198, 182, 255]);
  for (const [x, y] of [
    [4, 3],
    [5, 2],
    [7, 1],
  ])
    assert.equal(pixel(x, y)[3], 0);
});

test('a dark strand next to a lower lid stays with the fringe while the actual lashes still blink', () => {
  const { page, guide, owners, skin } = sleeves();
  const { w } = page;
  guide.fill(0);
  owners.fill(0);
  function part(
    id: number,
    name: string,
    x: number,
    y: number,
    width: number,
    height: number,
    color: number[],
  ) {
    Object.assign(page.layers[id - 1], { name, x, y, w: width, h: height });
    for (let v = y; v < y + height; v++)
      for (let u = x; u < x + width; u++) {
        guide.set(color, 4 * (v * w + u));
        owners[v * w + u] = id;
      }
  }
  const dark = [42, 36, 50, 255];
  part(1, 'face_base', 4, 3, 48, 26, skin);
  part(2, 'eye_R_sclera', 20, 9, 12, 10, [240, 240, 240, 255]);
  part(3, 'eye_R_lashes', 20, 9, 12, 2, dark);
  part(4, 'hair_bangs', 11, 3, 6, 22, dark);
  const lower = 21 * w + 22;
  guide.set(dark, 4 * lower);
  owners[lower] = 3;
  assert.equal(separatePixels(page, guide, guide, owners, 6)?.fringe, undefined);
  const ink = guide.slice();
  for (let i = lower - 5; i < lower; i++) ink.set(dark, i * 4);
  const fitted = separatePixels(page, ink, guide, owners, 6);
  assert.ok(fitted?.fringe);
  assert.equal(fitted.labels[lower - 2], 4);
  assert.equal(fitted.labels[lower], 3);
  assert.equal(fitted.labels[10 * w + 20], 3);
});
