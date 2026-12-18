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
  const labels = separatePixels(page, input, guide, owners, 3);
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
  assert.equal(separatePixels(page, source, guide, owners, 3)?.[hole], 0);
  for (let y = 10; y < 25; y++) source.set(skin, 4 * (page.w * y + 28));
  assert.equal(separatePixels(page, source, guide, owners, 3), undefined);
  assert.equal(separatePixels(page, source.fill(0), guide, owners, 3), undefined);
});
