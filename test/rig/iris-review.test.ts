import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewIrises } from '../../src/rig/iris-review';
import type { Figure } from '../../src/rig/stage';

// One row of opaque paint. The white covers the complete row, so drawing
// a lens into it copies just that lens's texels.
function row(values: number[]) {
  const rgba = new Uint8ClampedArray(values.flatMap((v) => [v, v, v, 255]));
  const width = values.length;
  return {
    width,
    height: 1,
    getContext: () => ({
      scale() {},
      drawImage(image: HTMLCanvasElement, x: number) {
        const pixels = image.getContext('2d')!.getImageData(0, 0, image.width, 1);
        rgba.set(pixels.data, x * 4);
      },
      getImageData: () => ({ width, height: 1, data: rgba.slice() }),
    }),
  };
}

function take(x: number, width: number, { glint = false, shaded = false, surface = false } = {}) {
  const base = Array<number>(10).fill(80);
  if (surface) base[0] = 130;
  const white = { id: 'p1', x: 0, y: 0, w: 10, h: 1, texture: row(base) };
  const iris = { id: 'p2', x, y: 0, w: width, h: 1, texture: row(base.slice(x, x + width)) };
  const lens = [{ joint: { role: 'iris' }, layer: iris }];
  if (glint)
    lens.push({ joint: { role: 'light' }, layer: { ...iris, id: 'p3', x: 4, w: 1, texture: row([80]) } });
  const paint = base.slice();
  if (shaded) paint.fill(40, x, x + width);
  return {
    parts: [{ layer: white, joint: { role: 'white', dir: -1, white, iris }, lens, map: row(paint) }],
    structure: {
      stains: shaded ? [{ layers: ['p2'], shade: 0.5 }] : [],
      redraws: new Map(
        [white, ...lens.map((p) => p.layer)].map((p) => [
          p.id,
          {
            fromSelection: true,
            bounds: [p.x, p.y, p.w, p.h],
            digest: JSON.stringify(p.texture.getContext().getImageData().data),
          },
        ]),
      ),
    },
  } as unknown as Figure;
}

test('a newly isolated glint is useful even when the open image and gaze stay the same', () => {
  const current = take(2, 4);
  const next = take(3, 4, { glint: true });
  assert.deepEqual(reviewIrises(current, next), [
    {
      id: 'p1',
      side: 'viewerLeft',
      layerOnly: true,
      appearanceChanged: false,
      gazeChanged: false,
      shadeChanged: false,
      glintAdded: true,
    },
  ]);
  assert.deepEqual(reviewIrises(current, current), []);
  assert.deepEqual(reviewIrises({ ...current, parts: [] }, next), []);
});

test('a different motion range and a visible colour change are independent', () => {
  const initial = take(2, 4);
  const [range] = reviewIrises(initial, take(2, 5));
  assert.ok(range.gazeChanged && !range.appearanceChanged && !range.layerOnly);
  const [appearance] = reviewIrises(initial, take(2, 4, { surface: true }));
  assert.ok(appearance.appearanceChanged && !appearance.gazeChanged && !appearance.shadeChanged);
});

test('a new assignment can move an existing tint, while an unaffected tint needs no approval', (t) => {
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => row(Array(10).fill(0)) },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document');
  });
  const initial = take(2, 4, { shaded: true });
  const [shift] = reviewIrises(initial, take(3, 4, { shaded: true }));
  assert.ok(shift.shadeChanged && shift.appearanceChanged && !shift.gazeChanged && !shift.layerOnly);
  const [outside] = reviewIrises(initial, take(2, 4, { shaded: true, surface: true }));
  assert.ok(outside.appearanceChanged && !outside.shadeChanged);
});
