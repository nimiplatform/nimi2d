import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coverBase } from '../../src/rig/agent/cover-base';
import { canvas, pixels } from '../../src/rig/artwork';
import { edit, start } from '../../src/rig/document';
import { buildFigure } from '../../src/rig/stage';
import { structure, type Layer, type Page } from '../../src/rig/rig';
import type { Active } from '../../src/rig/project';

// The Node boundary exposes the exact pixels handed to PNG encoding.
let encoded: ImageData;
test.before(() =>
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement() {
        let image: ImageData;
        return {
          getContext: () => ({
            createImageData: (width: number, height: number) => ({
              width,
              height,
              data: new Uint8ClampedArray(width * height * 4),
            }),
            getImageData: () => ({ ...image, data: image.data.slice() }),
            putImageData: (next: ImageData) => {
              image = next;
            },
          }),
          toDataURL: () => {
            encoded = image;
            return 'data:image/png;base64,' + btoa('canvas');
          },
        };
      },
    },
  }),
);
test.after(() => Reflect.deleteProperty(globalThis, 'document'));

async function fixture(variant = 'normal') {
  const page: Page = { w: 92, h: 105, warnings: [], layers: [] };
  function add(
    name: string,
    x: number,
    y: number,
    w: number,
    h: number,
    paint: (x: number, y: number) => number[],
  ) {
    const texture = canvas(w, h),
      ctx = texture.getContext('2d')!,
      image = ctx.createImageData(w, h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) image.data.set(paint(i, j), 4 * (j * w + i));
    ctx.putImageData(image, 0, 0);
    const layer: Layer = { id: 'p' + page.layers.length, name, x, y, w, h, texture };
    page.layers.push(layer);
    return layer;
  }
  add('body', 17, 56, 58, 42, () => [120, 90, 235, 255]);
  const base = add('face', 22, 13, 48, 54, (x, y) => {
    if (y === 24 && x === 24) return [143, 74, 81, 35];
    if ((y >= 15 && y <= 30 && x <= 26) || (x < 5 && y < 15)) return [0, 0, 0, 0];
    return [30 + x, 50 + y, 103, variant === 'noDonor' ? 254 : 255];
  });
  add('plate', 18, 21, 38, 33, (x, y) => [
    255,
    0,
    239,
    variant === 'translucent' || (x === 13 && y === 9) ? 254 : 255,
  ]);
  add('hair', 37, 31, 3, 6, () => [177, 122, 168, 19]);
  if (variant === 'split') add('eye_L_sclera', 53, 32, 11, 6, () => [200, 230, 255, 255]);
  const binding = structure(page, [
    { kind: 'bind', layer: 'p1', settings: { role: 'face', width: variant === 'scaled' ? 1.2 : 1 } },
    { kind: 'bind', layer: 'p2', settings: { role: 'fixed' } },
  ]);
  const original = buildFigure(page, binding);
  const work: Active = {
    ...(await start(new Uint8Array([11, 25, 42]), 'drawing', 'psd', true)),
    original,
    figure: original,
    page,
    textures: new Map(),
    basis: original.basis,
  };
  return { work, base };
}

test('a selected prop over a notch permits only adjacent face ink inside the opaque overlap', async () => {
  const { work, base } = await fixture();
  const before = pixels(base.texture);
  const result = await coverBase(work, 'p1', 'p2');
  assert.equal(result.layer, 'p1');
  assert.deepEqual(result.bounds, [22, 13, 48, 54]);
  assert.deepEqual(result.settings, work.figure.structure.bindings.get('p1'));
  assert.deepEqual(pixels(base.texture), before);
  const prior = work.doc;
  assert.deepEqual(edit(edit(prior, result), 'undo').past, prior.past);
  const pixel = (x: number, y: number) =>
    Array.from(encoded.data.slice((y * 48 + x) * 4, (y * 48 + x + 1) * 4));
  assert.equal(pixel(22, 21)[3], 255);
  assert.equal(pixel(3, 19)[3], 0); // only one bank of original skin
  assert.equal(pixel(9, 17)[3], 0); // a translucent speck in the plate
  assert.equal(pixel(10, 17)[3], 0); // its filtered edge
  assert.equal(pixel(16, 20)[3], 0); // a different layer in front
  assert.deepEqual(pixel(24, 24), [143, 74, 81, 35]);
  for (let i = 0; i < before.width * before.height; i++) {
    const paint = pixel(i % 48, Math.floor(i / 48));
    if (before.data[4 * i + 3]) assert.deepEqual(paint, Array.from(before.data.slice(i * 4, i * 4 + 4)));
    else if (paint[3]) {
      assert.equal(paint[3], 255);
      assert.equal(paint[2], 103);
      assert.ok(paint[0] >= 30 && paint[0] < 78 && paint[1] >= 50 && paint[1] < 104);
    }
  }
});
test('a missing foreground, altered owner, split face, subpixel alignment or missing donor refuses the repair', async () => {
  for (const variant of ['translucent', 'noDonor', 'scaled', 'split']) {
    const { work } = await fixture(variant);
    await assert.rejects(coverBase(work, 'p1', 'p2'), Error, variant);
  }
  const { work, base } = await fixture();
  for (const [target, cover] of [
    ['p1', 'p0'],
    ['p2', 'p1'],
    ['p1', 'p1'],
    ['p1', 'p99'],
  ])
    await assert.rejects(coverBase(work, target, cover));
  const fix = () => coverBase(work, 'p1', 'p2');
  work.doc.generated = false;
  await assert.rejects(fix);
  work.doc.generated = true;
  work.doc.kind = 'svg';
  await assert.rejects(fix);
  work.doc.kind = 'psd';
  work.doc.referenceReview = ['需要对齐'];
  await assert.rejects(fix);
  delete work.doc.referenceReview;
  const upper = work.figure.parts.find((p) => p.layer.id === 'p2')!;
  upper.mesh.uv[0] += 0.005;
  await assert.rejects(fix);
  upper.mesh.uv[0] -= 0.005;
  base.x += 0.5;
  await assert.rejects(fix);
  base.x -= 0.5;
  work.original = {
    ...work.original,
    page: { ...work.page, layers: work.page.layers.map((l) => (l === base ? { ...l } : l)) },
  };
  await assert.rejects(fix);
});
