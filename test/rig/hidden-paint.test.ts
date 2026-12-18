import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hiddenMask, hiddenPixels, hiddenSample, applyHiddenPaint } from '../../src/rig/agent/hidden-paint';
import { canvas, pixels } from '../../src/rig/artwork';
import { start } from '../../src/rig/document';
import { structure, type Layer, type Page } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

// Test the actual RGBA buffers on either side of the Node canvas boundary.
// PNG encoding and the independent GLB renderer are exercised in Chromium.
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
            putImageData: (input: ImageData) => {
              image = input;
            },
          }),
          toDataURL() {
            encoded = image;
            return 'data:image/png;base64,' + btoa('canvas boundary');
          },
        };
      },
    },
  }),
);
test.after(() => {
  Reflect.deleteProperty(globalThis, 'document');
});

const body = [57, 95, 136, 255];
const arm = [162, 46, 70, 255];
const repair = [255, 20, 160, 255];
function field(width: number, height: number, sample: (x: number, y: number) => number[]) {
  const c = canvas(width, height);
  const ctx = c.getContext('2d')!;
  const bitmap = ctx.createImageData(width, height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) bitmap.data.set(sample(x, y), (y * width + x) * 4);
  ctx.putImageData(bitmap, 0, 0);
  return c;
}

async function illustration(scale = 1) {
  const layers: Layer[] = [
    {
      id: 'p0',
      name: 'body',
      x: 8,
      y: 8,
      w: 80,
      h: 56,
      texture: field(80 * scale, 56 * scale, (x) => (Math.floor(x / scale) === 19 ? [8, 2, 9, 122] : body)),
    },
    // The narrow translucent thread falls between document pixel centres.
    {
      id: 'p1',
      name: 'arm',
      x: 16,
      y: 16,
      w: 64,
      h: 40,
      texture: field(128, 80, (x) => (x === 64 ? [0, 0, 0, 254] : arm)),
    },
    { id: 'p2', name: 'veil', x: 66, y: 20, w: 4, h: 24, texture: field(4, 24, () => [130, 12, 110, 127]) },
    { id: 'p3', name: 'mouth_closed', x: 26, y: 26, w: 15, h: 2, texture: field(15, 2, () => arm) },
    { id: 'p4', name: 'mouth_open', x: 26, y: 20, w: 15, h: 14, texture: field(15, 14, () => arm) },
  ];
  const page: Page = { w: 96, h: 72, warnings: [], layers };
  const model = structure(page, [
    { kind: 'bind', layer: 'p0', settings: { role: 'body', gain: 0.6, pivot: [0.4, 0.3] } },
  ]);
  const figure = buildFigure(page, model);
  return {
    ...(await start(Uint8Array.of(1, 2), '衣服', 'psd')),
    figure,
    original: figure,
    page,
    basis: figure.basis,
    textures: new Map(),
  };
}

test('only opaque overlap in the actual neutral stack is writable, including at twice the document density', async () => {
  for (const scale of [1, 2]) {
    const work = await illustration(scale);
    const { layers } = work.page;
    const before = layers.map((l) => pixels(l.texture));
    const mask = pixels(hiddenMask(work, 'p0', ['p1']));
    const writable = hiddenPixels(work, 'p0', ['p1']);
    assert.equal(mask.width, 96);
    assert.equal(mask.height, 72);
    const white = (x: number, y: number) => mask.data[(y * mask.width + x) * 4];
    for (let i = 0; i < mask.data.length; i += 4) {
      const c = mask.data[i];
      assert.ok(c === 0 || c === 255);
      assert.equal(writable[i / 4] * 255, c);
      assert.equal(mask.data[i + 1], c);
      assert.equal(mask.data[i + 2], c);
      assert.equal(mask.data[i + 3], 255);
    }
    for (const x of [9, 16, 17, 27, 48, 67, 79, 82]) assert.equal(white(x, 32), 0, String(x));
    for (const x of [22, 35, 57, 75]) assert.equal(white(x, 32), 255, String(x));
    const patch = await applyHiddenPaint(
      work,
      'p0',
      ['p1'],
      field(96, 72, () => repair),
    );
    assert.equal(patch.layer, 'p0');
    assert.deepEqual(patch.bounds, [8, 8, 80, 56]);
    assert.deepEqual(patch.settings, work.figure.structure.bindings.get('p0'));
    assert.equal(patch.keepShade, true);
    assert.deepEqual(
      layers.map((l) => pixels(l.texture)),
      before,
    );
    assert.equal(encoded.width, before[0].width);
    const stamp = pixels(field(80 * scale, 56 * scale, () => repair));
    assert.deepEqual(hiddenSample(work, 'p0', ['p1'], stamp), encoded);
    assert.throws(() => hiddenSample(work, 'p0', ['p1'], mask), /尺寸/);
    assert.deepEqual(pixels(layers[0].texture), before[0]);
    for (let i = 0; i < encoded.data.length; i += 4) {
      const x = 8 + Math.floor(((i / 4) % encoded.width) / scale);
      const y = 8 + Math.floor(i / (4 * encoded.width * scale));
      const expected = white(x, y) ? repair : before[0].data.subarray(i, i + 4);
      assert.deepEqual([...encoded.data.subarray(i, i + 4)], [...expected]);
    }
  }
});

test('missing, duplicate, reversed, translucent and collapsed cover selections cannot dispatch a mask', async () => {
  const work = await illustration();
  for (const bad of [[], ['p0'], ['p99'], ['p1', 'p99'], ['p1', 'p1'], ['p2'], ['p4']])
    assert.throws(() => hiddenMask(work, 'p0', bad));
  assert.throws(() => hiddenMask(work, 'p1', ['p0']));
  assert.throws(() => hiddenMask(work, 'p99', ['p1']));
});

test('a wrong, unreadable, unchanged or empty result cannot create an edit', async () => {
  const work = await illustration();
  const apply = (c: HTMLCanvasElement) => applyHiddenPaint(work, 'p0', ['p1'], c);
  await assert.rejects(apply(field(96, 71, () => repair)), /画幅/);
  const broken = field(96, 72, () => repair);
  broken.getContext = () => {
    throw new Error('private details');
  };
  await assert.rejects(apply(broken), /无法读取补画图像/);
  for (const pixel of [body, arm, [90, 20, 10, 0], [90, 20, 10, 127]])
    await assert.rejects(apply(field(96, 72, () => pixel)), /没有有效变化/);
  await assert.rejects(apply(field(96, 72, (x) => (x < 14 ? repair : body))), /没有有效变化/);
});
