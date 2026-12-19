import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contactLoss } from '../../src/rig/contact-loss';
import type { Active } from '../../src/rig/project';
import { buildFigure } from '../../src/rig/stage';
import { defaultMotion, structure, type Layer, type Role } from '../../src/rig/rig';

function paint(
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
  ink = (u: number, v: number) => true,
): Layer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let v = 0; v < h; v++)
    for (let u = 0; u < w; u++) if (ink(u, v)) data.set([70, 60, 26, 255], 4 * (u + v * w));
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ data, width: w, height: h }) }),
  } as unknown as HTMLCanvasElement;
  return { id, name: id === 'p1' ? '靴子' : id, x, y, w, h, texture };
}
const body = paint('p0', 21, 8, 52, 48);
const boots = paint('p1', 24, 50, 18, 60);
const short = paint('p1', 30, 73, 5, 15);
type Piece = [Layer, Role];
function figure(items: Piece[], turn = 0) {
  const page = { w: 100, h: 128, warnings: [], layers: items.map(([l]) => l) };
  const controls = structure(
    page,
    items.map(([layer, role]) => ({ kind: 'bind', layer: layer.id, settings: { role } })),
  );
  controls.motion = { ...defaultMotion, turn, drag: 1 };
  return buildFigure(page, controls);
}
function check(before: Piece[], after: Piece[], turn = 0) {
  const original = figure(before),
    current = figure(after, turn);
  return contactLoss({ original, figure: current, page: current.page } as Active);
}

test('a visible leg that loses all connection to the body is flagged by identity after a local edit', () => {
  const original: Piece[] = [
    [body, 'body'],
    [boots, 'leg'],
  ];
  const changed: Piece[] = [
    [body, 'body'],
    [short, 'leg'],
  ];
  assert.match(check(original, changed).join(), /靴子/);
  assert.deepEqual(check(changed, original), []);
  assert.deepEqual(check(changed, changed), []);
});

test('connectivity uses paint, including a thin seam and an intervening garment', () => {
  const before: Piece[] = [
    [body, 'body'],
    [boots, 'leg'],
  ];
  const detached = paint('p1', 24, 50, 18, 60, (_x, y) => y >= 21);
  const seam = paint('p1', 24, 50, 18, 60, (x, y) => y >= 21 || x === 2);
  assert.match(
    check(before, [
      [body, 'body'],
      [detached, 'leg'],
    ]).join(),
    /靴子/,
  );
  assert.deepEqual(
    check(before, [
      [body, 'body'],
      [seam, 'leg'],
    ]),
    [],
  );
  const skirt = paint('p2', 22, 48, 46, 29);
  assert.deepEqual(
    check(before, [
      [body, 'body'],
      [short, 'leg'],
      [skirt, 'skirt'],
    ]),
    [],
  );
  assert.match(
    check(before, [
      [body, 'body'],
      [short, 'leg'],
      [skirt, 'stationary'],
    ]).join(),
    /靴子/,
  );
  const trim = paint('p2', 23, 80, 30, 3);
  assert.match(
    check(before, [
      [body, 'body'],
      [short, 'leg'],
      [trim, 'body'],
    ]).join(),
    /靴子/,
  );
});

test('a moving hem that reaches the boot during the turn is not a persistent separation', () => {
  const face = paint('p3', 2, 1, 96, 7);
  const hem = paint('p2', 35, 50, 13, 25);
  const layers = (boot: Layer): Piece[] => [
    [body, 'body'],
    [face, 'face'],
    [hem, 'skirt'],
    [boot, 'leg'],
  ];
  const initial = layers(paint('p1', 29, 70, 8, 35));
  const edited = layers(paint('p1', 26, 70, 8, 35));
  assert.match(check(initial, edited).join(), /靴子/);
  assert.deepEqual(check(initial, edited, 1), []);
});

test('a crop, fully obscured paint, scenery and a previously separate part require no detachment notice', () => {
  const before: Piece[] = [
    [body, 'body'],
    [boots, 'leg'],
  ];
  const front = paint('p2', 22, 70, 46, 24);
  assert.deepEqual(
    check(before, [
      [body, 'body'],
      [short, 'leg'],
      [front, 'stationary'],
    ]),
    [],
  );
  assert.deepEqual(
    check(before, [
      [body, 'body'],
      [paint('p1', 26, 93, 18, 60), 'leg'],
    ]),
    [],
  );
  assert.deepEqual(
    check(before, [
      [body, 'body'],
      [short, 'fixed'],
    ]),
    [],
  );
  assert.deepEqual(
    check(
      [
        [body, 'body'],
        [short, 'leg'],
      ],
      [
        [body, 'body'],
        [paint('p1', 60, 67, 18, 38), 'leg'],
      ],
    ),
    [],
  );
});
