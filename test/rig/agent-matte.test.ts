import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectMatte } from '../../src/rig/agent/matte';
import { defaultMotion, structure, type Layer, type Page } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

const paper = [165, 224, 203, 255];
const cloth = [66, 84, 121, 255];
const glove = [43, 45, 52, 255];

function image(width: number, height: number, color: number[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  function paint(x: number, y: number, w: number, h: number, rgba: number[]) {
    for (let v = y; v < y + h; v++) for (let u = x; u < x + w; u++) data.set(rgba, 4 * (v * width + u));
  }
  paint(0, 0, width, height, color);
  const canvas = {
    width,
    height,
    getContext: () => ({ getImageData: () => ({ data, width, height }) }),
  } as unknown as HTMLCanvasElement;
  return { canvas, data, paint };
}

function drawing() {
  const source = image(180, 210, paper);
  const layers: Layer[] = [];
  function layer(name: string, x: number, y: number, w: number, h: number, color: number[]) {
    const texture = image(w, h, color);
    source.paint(x, y, w, h, color);
    layers.push({ id: 'p' + layers.length, name, x, y, w, h, texture: texture.canvas });
    return texture;
  }
  layer('face', 62, 5, 43, 42, [242, 175, 132, 255]);
  const shirt = layer('body', 26, 30, 94, 120, cloth);
  layer('arm_L', 108, 40, 28, 142, glove);
  const page: Page = { layers, w: source.canvas.width, h: source.canvas.height, warnings: [] };
  const figure = (arm = 1, turn = 0) =>
    buildFigure(
      page,
      structure(page, [
        {
          kind: 'motion',
          motion: { ...defaultMotion, turn, arm, drag: 0 },
        },
      ]),
    );
  return { source, shirt, figure };
}

test('an opaque pocket retains the paper while a tinted panel and a narrow outline are ignored', () => {
  const { source, shirt, figure } = drawing();
  const tint = [180, 212, 203, 255];
  for (const [x, y, w, h, color] of [
    [54, 76, 12, 19, paper],
    [70, 84, 22, 28, tint],
    [27, 90, 1, 50, paper],
  ] as const) {
    source.paint(x, y, w, h, color);
    shirt.paint(x - 26, y - 30, w, h, color);
  }
  const piece = figure();
  const before = shirt.data.slice();
  const result = inspectMatte(piece, source.canvas);
  assert.deepEqual(result, [
    {
      kind: 'enclosed',
      ms: 0,
      layers: ['p1'],
      bounds: [54, 76, 12, 19],
      restBounds: [54, 76, 12, 19],
      magnitude: 12 * 19,
    },
  ]);
  assert.deepEqual(shirt.data, before);
  assert.deepEqual(inspectMatte(piece, source.canvas), result);
});

test('lifting the arm reveals hidden paper at the contour, but a natural opening alone is harmless', () => {
  const { source, shirt, figure } = drawing();
  assert.deepEqual(inspectMatte(figure(), source.canvas), []);
  shirt.paint(84, 78, 10, 18, paper);
  const original = source.data.slice();
  assert.deepEqual(inspectMatte(figure(0), source.canvas), []);
  const [hit] = inspectMatte(figure(), source.canvas);
  assert.equal(hit.kind, 'uncovered');
  assert.deepEqual(hit.layers, ['p1', 'p2']);
  assert.ok(hit.ms > 0 && hit.ms < 3200);
  assert.deepEqual(hit.restBounds, [110, 108, 10, 18]);
  assert.equal(hit.magnitude, 180);
  const [moving] = inspectMatte(figure(1, -1), source.canvas);
  assert.deepEqual(moving.restBounds, hit.restBounds);
  assert.ok(moving.bounds[0] < moving.restBounds[0]);
  assert.deepEqual(source.data, original);
});

test('transparency, an unreliable background or a mismatched canvas supply no matte diagnosis', () => {
  const { source, shirt, figure } = drawing();
  source.paint(50, 72, 20, 24, paper);
  shirt.paint(24, 42, 20, 24, paper);
  const work = figure();
  assert.ok(inspectMatte(work, source.canvas).length);
  assert.deepEqual(inspectMatte(work, image(100, 100, paper).canvas), []);
  source.paint(0, 0, 20, 210, [0, 0, 0, 0]);
  assert.deepEqual(inspectMatte(work, source.canvas), []);
  source.paint(0, 0, 90, 210, [204, 115, 142, 255]);
  assert.deepEqual(inspectMatte(work, source.canvas), []);
});
