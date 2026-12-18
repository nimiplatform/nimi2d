import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectExposure } from '../../src/rig/agent/exposure';
import { hiddenPixels } from '../../src/rig/agent/hidden-paint';
import { paintOwners } from '../../src/rig/agent/paint-owners';
import { start } from '../../src/rig/document';
import { defaultMotion, neutral, poseMesh, structure, type Layer } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

function sheet(id: string, x: number, y: number, w: number, h: number, alpha = (_x: number) => 255): Layer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([61, 40, 30, alpha(i % w)], i * 4);
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data }) }),
  } as unknown as HTMLCanvasElement;
  return { id, name: id, x, y, w, h, texture };
}

async function drawing(layers: Layer[], w = 180, h = 110) {
  const page = { layers, w, h, warnings: [] };
  const figure = buildFigure(page, structure(page, []));
  return {
    ...(await start(Uint8Array.of(1), '层叠', 'psd')),
    figure,
    original: figure,
    basis: figure.basis,
    textures: new Map(),
    page,
  };
}

// Translate known rectangles by exact board pixels. Like two-handed grips,
// the rig can return the same stored vertex array on a second observation.
function slide(figure: ReturnType<typeof buildFigure>, distances: number[]) {
  return figure.parts.map(({ mesh, layer, joint }, k) => {
    const rest = poseMesh(mesh, layer, joint, neutral, 0);
    const away = rest.map((v, i) => (i % 2 ? v : v + distances[k]));
    joint.held = (pose) => (pose.arm ? away : rest);
    return { rest, away };
  });
}

test('the same spot may show another layer after the arm moves; map to paint coordinates, not screen coordinates', async () => {
  const { figure } = await drawing([
    sheet('p0', 8, 15, 60, 40),
    sheet('p1', 15, 20, 20, 20),
    sheet('p2', 35, 20, 20, 20),
  ]);
  const vertices = slide(figure, [6, 70, 70]);
  const crop = { x: 16, y: 22, w: 24, h: 12 };
  const rest = paintOwners(figure, 0, crop, 24, 12);
  assert.equal(rest.labels[0], 2);
  assert.equal(rest.labels[22], 3);
  assert.deepEqual(Array.from(rest.source.keys()), [2, 3]);
  const after = paintOwners(figure, 1460, crop, 48, 24);
  assert.ok(after.labels.every((k) => k === 1));
  assert.deepEqual(after.source.get(1), { count: 48 * 24, left: 10, top: 22, right: 34, bottom: 34 });
  assert.deepEqual(paintOwners(figure, 0, crop, 24, 12), rest);
  assert.notDeepEqual(vertices[0].rest, vertices[0].away);
});

test('a translucent overlap is not attributed to either opaque layer, even at identical colour', async () => {
  const { figure } = await drawing([sheet('p0', 8, 15, 60, 40), sheet('p1', 15, 20, 20, 20, () => 180)]);
  const crop = { x: 10, y: 22, w: 30, h: 12 };
  const owners = paintOwners(figure, 0, crop, 30, 12);
  assert.equal(owners.labels[0], 1);
  assert.equal(owners.labels[13], 0);
  assert.equal(owners.labels[27], 1);
  assert.equal(owners.source.has(2), false);
});

test('tracks a moving base under two adjacent covers and uses the real mask, not the bounding box', async () => {
  const work = await drawing([
    sheet('p0', 8, 15, 60, 40),
    sheet('p1', 15, 20, 20, 20),
    sheet('p2', 35, 20, 20, 20),
  ]);
  slide(work.figure, [6, 70, 70]);
  const mask = hiddenPixels(work, 'p0', ['p1', 'p2']);
  assert.equal(mask[30 * work.page.w + 34], 0);
  const result = inspectExposure(work);
  assert.deepEqual(result, [
    {
      base: 'p0',
      covers: ['p1', 'p2'],
      ms: 1460,
      bounds: [21, 20, 40, 20],
      restBounds: [15, 20, 40, 20],
      pixels: 800,
      writablePixels: mask.reduce((sum, v) => sum + v, 0),
      writableBounds: [17, 22, 36, 16],
    },
  ]);
  assert.equal(result[0].writablePixels, 512);
  assert.deepEqual(inspectExposure(work), result);
});

test('keeps distinct patches from the same pair separate and reports an unwritable narrow contact', async () => {
  const work = await drawing([
    sheet('p0', 8, 15, 70, 40),
    sheet('p1', 15, 20, 60, 20, (x) => (x < 16 || x >= 57 ? 255 : 0)),
  ]);
  slide(work.figure, [0, 90]);
  const hits = inspectExposure(work);
  assert.deepEqual(
    hits.map((p) => p.bounds),
    [
      [15, 20, 16, 20],
      [72, 20, 3, 20],
    ],
  );
  assert.ok(hits[0].writablePixels > 0);
  assert.equal(hits[1].writablePixels, 0);
  assert.equal(hits[1].writableBounds, undefined);
});

test('an opaque layer between two moving sheets owns the reveal while the base stays covered', async () => {
  const work = await drawing([
    sheet('p0', 8, 15, 70, 40),
    sheet('p1', 15, 20, 20, 20),
    sheet('p2', 15, 20, 20, 20),
    sheet('p3', 48, 20, 20, 20, () => 80),
  ]);
  slide(work.figure, [12, 12, 12, 12]);
  assert.deepEqual(inspectExposure(work), []);
  const second = await drawing(work.page.layers);
  slide(second.figure, [0, 80, 0, 80]);
  const hits = inspectExposure(second);
  assert.deepEqual(
    hits.map(({ base, covers }) => [base, covers]),
    [['p1', ['p2']]],
  );
  assert.deepEqual(hits[0].bounds, [95, 20, 20, 20]);
});

test('the original arm motion uncovers a painted torso without changing the source or inferring a defect', async () => {
  const work = await drawing(
    [sheet('p0', 62, 5, 43, 42), sheet('p1', 26, 30, 94, 120), sheet('p2', 108, 40, 28, 142)],
    180,
    210,
  );
  const { page } = work;
  const figure = buildFigure(
    page,
    structure(page, [
      { kind: 'bind', layer: 'p0', settings: { role: 'face' } },
      { kind: 'bind', layer: 'p1', settings: { role: 'body' } },
      { kind: 'bind', layer: 'p2', settings: { role: 'arm' } },
      { kind: 'motion', motion: { ...defaultMotion, arm: 1, turn: 0, drag: 0 } },
    ]),
  );
  const [hit] = inspectExposure({ ...work, figure });
  assert.equal(hit.base, 'p1');
  assert.deepEqual(hit.covers, ['p2']);
  assert.ok(hit.writablePixels > 0 && hit.writablePixels < hit.pixels);
  assert.equal(hit.restBounds[0], 108);
  assert.equal(hit.restBounds[2], 12);
});

test('downsampling a wide drawing does not rescale shared neutral and motion buffers', async () => {
  const work = await drawing([sheet('p0', 600, 150, 160, 90), sheet('p1', 660, 180, 60, 45)], 1800, 1000);
  const held = slide(work.figure, [0, 110]);
  const original = structuredClone(held);
  const first = inspectExposure(work);
  assert.equal(first.length, 1);
  assert.ok(first[0].writablePixels > 0);
  assert.deepEqual(held, original);
  assert.deepEqual(inspectExposure(work), first);
});

test('a thin stroke and a translucent cover leave no fully hidden region', async () => {
  const work = await drawing([
    sheet('p0', 8, 15, 70, 40),
    sheet('p1', 15, 20, 55, 20, (x) => (x === 0 ? 255 : 145)),
  ]);
  slide(work.figure, [0, 90]);
  assert.deepEqual(inspectExposure(work), []);
});

test('the largest distinct reveals take precedence over repeated small ones', async () => {
  const islands = Array.from({ length: 8 }, (_, i) => sheet('p' + (i + 1), 10 + i * 20, 20, 5 + i, 12));
  const work = await drawing([sheet('p0', 5, 10, 175, 40), ...islands], 370);
  slide(work.figure, [0, ...islands.map(() => 180)]);
  const hits = inspectExposure(work);
  assert.deepEqual(
    hits.map((p) => p.pixels),
    [144, 132, 120, 108, 96, 84],
  );
  assert.deepEqual(
    hits.map((p) => p.covers[0]),
    ['p8', 'p7', 'p6', 'p5', 'p4', 'p3'],
  );
});
