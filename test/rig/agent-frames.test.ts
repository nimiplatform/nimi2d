import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filmstrip, inspectLayers } from '../../src/rig/agent/frames';
import { duration, skeleton, structure, type Layer, type Page } from '../../src/rig/rig';
import type { Figure } from '../../src/rig/stage';

function drawing(): Figure {
  const layer = (id: string, name: string, x: number, w: number): Layer => ({
    id,
    name,
    x,
    y: 25,
    w,
    h: 10,
    texture: {} as HTMLCanvasElement,
  });
  const layers = [
    layer('p0', 'hair', 20, 70),
    layer('p1', 'face', 25, 50),
    layer('p2', 'ink', 32.5, 6),
    layer('p3', 'white', 30, 14),
    layer('p4', 'glint', 36, 1),
  ];
  const page: Page = { w: 100, h: 140, layers, warnings: [] };
  const control = structure(page, [
    { kind: 'bind', layer: 'p2', settings: { role: 'iris' } },
    { kind: 'bind', layer: 'p4', settings: { role: 'light' } },
  ]);
  const { bind } = skeleton(page, control);
  const projected = layers.map((l) => ({
    layer: l,
    joint: bind(l),
    map: l.texture,
    mesh: { rest: [], triangles: [], uv: [] },
  }));
  const [hair, face, iris, white, glint] = projected;
  return {
    page,
    structure: control,
    parts: [face, { ...white, lens: [iris, glint] }, hair],
    basis: { motion: control.motion, layers: [] },
    issues: [],
    changed: 0,
    missedMasks: new Map(),
  };
}

test('inspection follows the rendered stack with clipped eye children and independent author bounds', () => {
  const figure = drawing();
  const result = inspectLayers(figure);
  assert.deepEqual(
    result.map((entry) => entry.id),
    ['p1', 'p3', 'p2', 'p4', 'p0'],
  );
  assert.deepEqual(result[2], { id: 'p2', name: 'ink', role: 'iris', bounds: [32.5, 25, 6, 10] });
  assert.equal(result[3].role, 'light');
  result[2].bounds[0] = 0;
  assert.equal(inspectLayers(figure)[2].bounds[0], 32.5);
});

test('invalid frame requests and missing layers fail before an offscreen stage is created', async () => {
  const figure = drawing();
  for (const times of [
    [0, 1],
    [0, 1, 2, 3, 4, 5, 6],
    [-1, 0, 1],
    [0, 1, 2.5],
    [0, 1, duration + 1],
  ])
    await assert.rejects(filmstrip(figure, 'all', times), /毫秒/);
  const times = [0, 890, duration];
  await assert.rejects(filmstrip(figure, 'face', times, ['p2', 'p999']), /已有的图层/);
  await assert.rejects(filmstrip(figure, 'face', times, []), /已有的图层/);
  await assert.rejects(filmstrip({ ...figure, parts: [] }, 'face', times), /脸部/);
});
