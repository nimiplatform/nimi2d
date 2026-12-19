import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDetached, measureDetached, type DetachedChoice } from '../../src/rig/agent/detached';
import { regionTexture } from '../../src/rig/occlusion';
import { triangulate } from '../../src/rig/rig';
import { paintedTriangles } from '../../src/rig/seam';

function plate(w = 18, h = 10) {
  const labels = new Uint8Array(w * h),
    ink = new Uint8ClampedArray(4 * w * h);
  const at = (x: number, y: number) => y * w + x;
  function mark(x: number, y: number, alpha = 255, region = 0) {
    const p = at(x, y);
    ink.set([x + 19, y + 27, 201 - x, alpha], 4 * p);
    labels[p] = region;
    return p;
  }
  mark(1, 1, 255, 1);
  mark(3, 6, 255, 2);
  return {
    labels,
    ink,
    mark,
    at,
    measure: () => measureDetached(w, labels, ink),
    apply: (m: ReturnType<typeof measureDetached>, choices: DetachedChoice[]) =>
      applyDetached(w, labels, ink, m, choices, 2),
  };
}

test('a faint fringe stays with its island, but no faint connection joins solid objects', () => {
  const p = plate();
  const first = p.mark(5, 3),
    second = p.mark(9, 3);
  p.mark(4, 3, 128);
  p.mark(3, 3, 1);
  for (let x = 6; x < 9; x++) p.mark(x, 3, 127);
  const measured = p.measure();
  assert.equal(measured.pixels, 7);
  assert.equal(measured.components, 3);
  assert.deepEqual(measured.items, [
    { id: 1, xywh: [3, 3, 3, 1], pixels: 3, solid: 2, components: 1 },
    { id: 2, xywh: [6, 3, 3, 1], pixels: 3, solid: 0, components: 1 },
    { id: 3, xywh: [9, 3, 1, 1], pixels: 1, solid: 1, components: 1 },
  ]);
  assert.equal(measured.mask[first], 1);
  assert.equal(measured.mask[second], 3);
  assert.equal(measured.mask[p.at(1, 1)], 0);
  assert.equal(measured.mask[p.at(8, 3)], 2);
});

test('row edges are not neighbours and no single point is discarded', () => {
  const p = plate();
  p.mark(17, 0);
  p.mark(0, 1);
  p.mark(2, 1, 1);
  p.mark(3, 1);
  const measured = p.measure();
  assert.equal(measured.components, 4);
  assert.equal(
    measured.items.reduce((n, v) => n + v.pixels, 0),
    4,
  );
  assert.equal(measured.items.find((m) => !m.solid)?.pixels, 1);
});

test('rank large pieces first and make the full remainder a required, visible choice', () => {
  const p = plate(48, 10);
  for (let i = 0; i < 20; i++) p.mark(2 * i, 4);
  p.mark(44, 5);
  p.mark(45, 5);
  const measured = p.measure();
  assert.equal(measured.components, 21);
  assert.equal(measured.pixels, 22);
  assert.equal(measured.items.length, 16);
  assert.equal(measured.mask[p.at(44, 5)], 1);
  assert.equal(measured.mask[p.at(0, 4)], 2);
  assert.deepEqual(measured.items.at(-1), {
    id: 16,
    xywh: [28, 4, 11, 1],
    pixels: 6,
    solid: 6,
    components: 6,
  });
  const choices = measured.items.map(({ id }) => ({ id, target: 1 }));
  assert.throws(() => p.apply(measured, choices.slice(0, 15)), /逐项/);
  const kept = p.apply(measured, choices);
  assert.equal(kept.boxes[0].visible, 23);
  assert.deepEqual(kept.ink, p.ink);
  assert.deepEqual(p.measure(), measured);
});

test('explicitly merge, extract or exclude each original pixel and rebuild cropped layer bounds', (t) => {
  const p = plate();
  const a = p.mark(16, 8),
    b = p.mark(15, 8, 35);
  const dot = p.mark(8, 2, 1),
    scene = p.mark(11, 4),
    fresh = p.mark(12, 7);
  const before = [p.labels.slice(), p.ink.slice()];
  const m = p.measure();
  const result = p.apply(m, [
    { id: m.mask[fresh], target: 'layer' },
    { id: m.mask[scene], target: 'scene' },
    { id: m.mask[a], target: 1 },
    { id: m.mask[dot], target: 'layer' },
  ]);
  assert.deepEqual(result.targets, [0, 1, 3, 0, 4]);
  assert.equal(result.labels[a], 1);
  assert.equal(result.labels[b], 1);
  assert.equal(result.labels[dot], 3);
  assert.equal(result.labels[fresh], 4);
  assert.equal(result.labels[scene], 0);
  assert.deepEqual(result.boxes[0], { left: 1, top: 1, right: 17, bottom: 9, visible: 2 });
  assert.deepEqual(result.boxes[2], { left: 8, top: 2, right: 9, bottom: 3, visible: 0 });
  const expected = p.ink.slice();
  expected.fill(0, 4 * scene, 4 * scene + 4);
  assert.deepEqual(result.ink, expected);
  assert.deepEqual([p.labels, p.ink], before);

  // Check the actual crop and triangulation, including an alpha-one island.
  let patch: ImageData;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => ({
        getContext: () => ({
          createImageData: (width: number, height: number) => ({
            width,
            height,
            data: new Uint8ClampedArray(width * height * 4),
          }),
          putImageData: (frame: ImageData) => {
            patch = frame;
          },
        }),
      }),
    },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const composed = new Uint8ClampedArray(p.ink.length);
  for (const [index, bounds] of result.boxes.entries()) {
    const { left: x, top: y, right, bottom } = bounds;
    const box = { x, y, w: right - x, h: bottom - y };
    regionTexture(18, result.ink, result.labels, index + 1, [0, 1, 2, 3, 4], box, 0);
    const mesh = triangulate(box, patch!.data, box.w, box.h);
    assert.ok(paintedTriangles(mesh, patch!).length);
    for (let v = 0; v < box.h; v++)
      for (let u = 0; u < box.w; u++) {
        const i = 4 * (v * box.w + u);
        if (patch!.data[i + 3]) composed.set(patch!.data.subarray(i, i + 4), 4 * p.at(x + u, y + v));
      }
  }
  assert.deepEqual(composed, expected);
});

test('an old selection cannot claim, transfer or clear pixels already taken by a repair', () => {
  const p = plate();
  const q = p.mark(13, 6);
  const review = p.measure();
  for (const choices of [
    [],
    [
      { id: 1, target: 1 },
      { id: 1, target: 1 },
    ],
    [{ id: 2, target: 1 }],
    [{ id: 1, target: 0 }],
    [{ id: 1, target: 3 }],
    [{ id: 1, target: 1.2 }],
    [{ id: 0, target: 1 }],
  ]) {
    assert.throws(() => p.apply(review, choices));
  }
  p.mark(13, 6, 255, 2);
  const before = [p.labels.slice(), p.ink.slice()];
  assert.equal(p.labels[q], 2);
  for (const target of [1, 2, 'scene', 'layer'] as const)
    assert.throws(() => p.apply(review, [{ id: 1, target }]), /已改变/);
  assert.deepEqual([p.labels, p.ink], before);
  const empty = p.measure();
  assert.equal(empty.items.length, 0);
  assert.deepEqual(p.apply(empty, []).labels, p.labels);
  assert.throws(() => measureDetached(4, p.labels, p.ink.slice(4)), /尺寸/);
});

test('sixteen existing colours leave room for an independent piece and a later unrelated repair', () => {
  const p = plate();
  for (let i = 1; i <= 16; i++) p.mark(i, 4, 255, i);
  const loose = p.mark(1, 9, 64);
  const measured = p.measure();
  const restored = p.mark(17, 4, 255, 16);
  const result = applyDetached(18, p.labels, p.ink, measured, [{ id: 1, target: 'layer' }], 16);
  assert.equal(result.labels[loose], 17);
  assert.equal(result.labels[restored], 16);
  assert.equal(result.boxes[15].right, 18);
  assert.equal(result.boxes[16].visible, 0);
  assert.deepEqual(result.ink, p.ink);
  assert.throws(() => applyDetached(18, p.labels, p.ink, measured, [{ id: 1, target: 17 }], 16), /已有色块/);
});
