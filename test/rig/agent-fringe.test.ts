import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectFringe, previewFringe } from '../../src/rig/agent/fringe';
import { subjectPixels } from '../../src/rig/foreground';
import type { Active } from '../../src/rig/project';
import { structure, type Layer, type Page } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

const w = 208,
  h = 180;
const paper = [163, 222, 206],
  stroke = [35, 27, 22];

function raster(data: Uint8ClampedArray) {
  return {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
  } as unknown as HTMLCanvasElement;
}

// Known coverage: the dark interior, a partially covered sample and
// occasionally a sharpening overshoot just outside it.
function example(
  mode: 'overshoot' | 'uniform' | 'highlight' | 'clean' | 'flat' | 'rim',
  matte = paper,
  ink = stroke,
) {
  const source = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x,
        depth = Math.min(x - 34, 165 - x, y - 28, 151 - y);
      let alpha = Number(depth > 0);
      if (depth === 1 && mode !== 'flat' && mode !== 'rim') alpha = 0.3;
      // With a crisp rim the intermediate shade is behind the outline.
      if (depth === 2 && mode === 'rim') alpha = 0.6;
      if (depth === 0 && mode !== 'clean' && mode !== 'highlight')
        alpha = mode === 'uniform' ? -0.07 : -0.06 - 0.02 * Math.sin(p);
      const color =
        depth === 0 && mode === 'highlight'
          ? [255, 255, 255]
          : ink.map((v, c) => matte[c] + (v - matte[c]) * alpha);
      source.set([...color, 255], 4 * p);
    }
  }
  const cut = subjectPixels({ data: source, width: w, height: h })!;
  const layer = (id: string, data: Uint8ClampedArray): Layer => ({
    id,
    name: 'cloth',
    x: 0,
    y: 0,
    w,
    h,
    texture: raster(data),
  });
  const rig = (layers: Layer[]) => {
    const page: Page = { w, h, warnings: [], layers };
    return buildFigure(page, structure(page, []));
  };
  const original = rig([layer('p0', cut)]);
  function work(current = cut, cover?: Uint8ClampedArray, behind?: Uint8ClampedArray) {
    const figure = rig([
      ...(behind ? [layer('p2', behind)] : []),
      layer('p0', current),
      ...(cover ? [layer('p1', cover)] : []),
    ]);
    return { original, figure, page: figure.page } as Active;
  }
  return { source, cut, work };
}

test('only visible original strokes with distinct overshoots and an intermediate mixture qualify', () => {
  const { cut, source, work } = example('overshoot');
  const image = raster(source),
    before = cut.slice();
  const [risk] = inspectFringe(work(), image);
  assert.equal(risk.id, 'p0');
  assert.ok(risk.pixels > 20);
  assert.deepEqual(inspectFringe(work(), image, ['p0']), [risk]);
  assert.deepEqual(inspectFringe(work(), image, []), []);
  assert.deepEqual(inspectFringe(work(cut, cut), image), []);
  const manual = cut.slice();
  for (let i = 0; i < manual.length; i += 4) if (manual[i + 3]) manual[i] = 91;
  assert.deepEqual(inspectFringe(work(manual), image), []);
  const donor = cut.slice();
  for (let i = 0; i < donor.length; i += 4) {
    if (donor[i] === stroke[0] && donor[i + 3] >= 224) donor[i] = 215;
  }
  assert.deepEqual(inspectFringe(work(donor), image), []);
  assert.deepEqual(cut, before);
});

test('an overshoot can use an equally valid exposed sample without touching covered paint', () => {
  const { cut, source, work } = example('overshoot');
  const image = raster(source);
  const [visible] = inspectFringe(work(), image);
  const under = new Uint8ClampedArray(cut.length);
  for (let y = 36; y < 145; y++)
    for (let x = 36; x < 120; x++)
      if (y % 2 === 0 || x > 39) under.set([...stroke, 255], 4 * (y * w + x));
  assert.deepEqual(inspectFringe(work(cut, undefined, under), image, ['p0']), [visible]);
  for (let y = 37; y < 145; y += 2)
    for (let x = 36; x <= 39; x++) under.set([...stroke, 255], 4 * (y * w + x));
  const [blocked] = inspectFringe(work(cut, undefined, under), image, ['p0']);
  assert.ok(blocked.pixels < visible.pixels);
});

test('clipping needs a transition between the rim and the stroke, not a similar shade beyond it', () => {
  for (const [matte, ink] of [
    [[244, 222, 224], [32, 39, 52]],
    [[230, 221, 244], [32, 39, 52]],
    [[35, 12, 28], [216, 221, 236]],
  ]) {
    const rim = example('rim', matte, ink);
    assert.deepEqual(inspectFringe(rim.work(), raster(rim.source)), []);
    const soft = example('overshoot', matte, ink);
    assert.ok(inspectFringe(soft.work(), raster(soft.source)).length);
  }
});

test('a bright outline, ordinary antialiasing or colour variation alone cannot justify correction', async () => {
  for (const mode of ['uniform', 'highlight', 'clean', 'flat'] as const) {
    const { source, work } = example(mode);
    const image = raster(source);
    assert.deepEqual(inspectFringe(work(), image), [], mode);
    await assert.rejects(previewFringe(work(), image, ['p0']), /未改动的外缘亮晕/);
  }
});

test('preview requires an explicit, unambiguous selection and an opaque source with a measurable background', async () => {
  const { source, cut, work } = example('overshoot');
  const image = raster(source);
  await assert.rejects(previewFringe(work(), image, []), /请选择/);
  await assert.rejects(previewFringe(work(), image, ['p0', 'p0']), /只选一次/);
  await assert.rejects(previewFringe(work(), image, ['p99']), /本版工程/);
  await assert.rejects(previewFringe(work(), raster(cut), ['p0']), /底色/);
});
