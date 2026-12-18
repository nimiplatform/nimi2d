import assert from 'node:assert/strict';
import { test } from 'node:test';
import { separatePixels } from '../../src/rig/separate';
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
