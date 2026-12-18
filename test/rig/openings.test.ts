import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectOpenings } from '../../src/rig/agent/openings';
import { buildFigure } from '../../src/rig/stage';
import { structure, type Layer, type Page } from '../../src/rig/rig';
import type { Active } from '../../src/rig/project';

function surface(w: number, h: number, opacity: (x: number, y: number) => number) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) data.set([x + y, 2 * x, 3 * y, opacity(x, y)], (y * w + x) * 4);
  return {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
  } as unknown as HTMLCanvasElement;
}

function fixture(blocked = false, edited = false) {
  const interior = (x: number, y: number) => x >= 4 && x < 10 && y >= 3 && y < 11;
  const right = (x: number, y: number) => x >= 21 && x < 33 && y >= 2 && y < 10;
  const paint = (x: number, y: number) =>
    interior(x, y) || right(x, y) || x === 16 || (x === 13 && y === 5) ? 0 : 255;
  const layer: Layer = { name: 'wood', id: 'p0', x: 4, y: 3, w: 38, h: 14, texture: surface(38, 14, paint) };
  const other: Layer = {
    name: 'stone',
    id: 'p1',
    x: blocked ? 27 : 45,
    y: 8,
    w: 2,
    h: 2,
    texture: surface(2, 2, () => 255),
  };
  const page: Page = { w: 50, h: 20, warnings: [], layers: [layer, other] };
  const figure = buildFigure(
    page,
    structure(page, [
      { kind: 'bind', layer: 'p0', settings: { role: 'stationary' } },
      { kind: 'bind', layer: 'p1', settings: { role: 'stationary' } },
    ]),
  );
  const raw = surface(38, 14, (x, y) => (edited && interior(x, y) ? 255 : paint(x, y)));
  const original = { ...figure, page: { ...page, layers: [{ ...layer, texture: raw }, other] } };
  return {
    work: { page, original, figure, doc: { kind: 'psd' } } as Active,
    src: surface(page.w, page.h, () => 255),
  };
}

test('each interior is offered separately without filling the open slit or a single edge pixel', () => {
  const { work, src } = fixture();
  const choices = inspectOpenings(work, src);
  assert.deepEqual(
    choices.map((c) => [c.layer, c.bounds, c.texels.length]),
    [
      ['p0', [25, 5, 12, 8], 96],
      ['p0', [8, 6, 6, 8], 48],
    ],
  );
  assert.equal(choices[0].texels.includes(4 * 38 + 5), false);
  assert.deepEqual(inspectOpenings(work, src), choices);
});

test('an object in front, deliberately erased ink and transparent source pixels cannot be borrowed', () => {
  const { work, src } = fixture(true);
  assert.deepEqual(
    inspectOpenings(work, src).map((p) => p.bounds),
    [[8, 6, 6, 8]],
  );
  assert.deepEqual(inspectOpenings(fixture(true, true).work, src), []);
  assert.deepEqual(
    inspectOpenings(
      work,
      surface(50, 20, (x, y) => (x === 11 && y === 8 ? 0 : 255)),
    ),
    [],
  );
});

test('changing a layer or source grid, or moving the object, invalidates original-space samples', () => {
  const { work, src } = fixture();
  assert.deepEqual(
    inspectOpenings(
      work,
      surface(49, 20, () => 255),
    ),
    [],
  );
  work.figure.parts[0].joint.role = 'arm';
  assert.deepEqual(inspectOpenings(work, src), []);
  work.figure.parts[0].joint.role = 'stationary';
  work.page.layers[0].x++;
  assert.deepEqual(inspectOpenings(work, src), []);
});
