import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blinkStudy, filmstrip, inspectLayers, mouthStudy } from '../../src/rig/agent/frames';
import { compositionStrip, contactCrop } from '../../src/rig/agent/contacts';
import { duration, sample, skeleton, structure, type Layer, type Page, type Pose } from '../../src/rig/rig';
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

test('local comparisons keep the neutral and moving marks in one view at the same scale', () => {
  const paint = {
    kind: 'uncovered' as const,
    ms: 890,
    bounds: [50, 78, 12, 10] as [number, number, number, number],
    restBounds: [7, 11, 6, 22] as [number, number, number, number],
    magnitude: 72,
    layers: ['p4', 'p6'],
  };
  const crop = contactCrop(paint);
  assert.ok(crop.x < 7 && crop.y < 11);
  assert.ok(crop.x + crop.side > 62 && crop.y + crop.side > 88);
  assert.deepEqual(contactCrop({ ...paint, restBounds: paint.bounds, bounds: paint.restBounds }), crop);
  const close = contactCrop(paint, true);
  assert.ok(close.side < crop.side);
  assert.ok(close.x < 7 && close.y < 11);
  assert.ok(close.x + close.side > 62 && close.y + close.side > 88);
  const seam = contactCrop({
    kind: 'gap',
    ms: 890,
    bounds: [0, 12, 4, 40],
    magnitude: 21,
    layers: ['p2', 'p3'],
  });
  assert.equal(seam.x + seam.side / 2, 2);
  assert.equal(seam.y + seam.side / 2, 32);
  assert.ok(seam.side > 40);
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
  const reference = { width: 100, height: 140 } as HTMLCanvasElement;
  for (const ids of [['p1', 'p1'], ['p0', 'p1', 'p2', 'p3', 'p4']])
    await assert.rejects(
      filmstrip(figure, 'all', times, ids, [0, 0, 50, 40], undefined, reference),
      /一到四个不同的图层/,
    );
  await assert.rejects(filmstrip({ ...figure, parts: [] }, 'face', times), /脸部/);
});

function studyStage(t: { after(fn: () => void): void }) {
  const poses: Pose[] = [], crops: number[][] = [];
  const solo: (string | undefined)[] = [];
  const surface = { width: 100, height: 140 } as HTMLCanvasElement;
  const ctx = {
    fillRect() {},
    fillText() {},
    drawImage(source: HTMLCanvasElement, ...args: number[]) {
      if (source === surface) crops.push(args);
    },
    getImageData(x: number, y: number, w: number, h: number) {
      return { data: new Uint8ClampedArray(4 * w * h).fill(255) };
    },
  };
  const stage = {
    focus() {},
    view: { x: 0, y: 0, span: 1 },
    draw(pose: Pose, _wire?: string, id?: string) { poses.push(pose); solo.push(id); },
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => ({ getContext: () => ctx }) },
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'document', old);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  return { stage, surface, poses, crops, solo };
}

test('the separate skin detail shows the same frame as the closed eyes for both rest poses', (t) => {
  const { stage, surface, poses, crops, solo } = studyStage(t);
  for (const closedAtRest of [false, true]) {
    for (const slowed of [false, true]) {
      const figure = drawing();
      figure.structure.motion = {
        ...figure.structure.motion,
        ...(closedAtRest && { closedAtRest: true }),
        ...(slowed && { blinkCloseMs: 225, blinkOpenMs: 350 }),
      };
      poses.length = crops.length = solo.length = 0;
      assert.ok(blinkStudy(figure, stage, surface));
      assert.deepEqual(poses.map(p => p.blink), [0, 1, 1]);
      assert.deepEqual(poses[1], poses[2]);
      assert.deepEqual(solo, [undefined, undefined, 'p1']);
      assert.equal(crops.length, 3);
      assert.deepEqual(crops[1], crops[2]);
    }
  }
});

test('mouth trials hold the pose and the crop fixed and distinguish travel from visible colour', (t) => {
  // An opaque foreground covers a moving mouth. The mesh can respond
  // while all three rendered crops are indistinguishable.
  const { stage, surface, poses, crops } = studyStage(t);
  const figure = drawing();
  assert.equal(mouthStudy(figure, stage, surface, []), undefined);
  const { motion } = figure.structure;
  const face = figure.parts[0];
  for (const role of ['mouth', 'lips'] as const)
    figure.parts.push({
      ...face, joint: { ...face.joint, role, mouth: face.layer },
      mesh: { rest: [44, 30, 56, 30, 48, 34], triangles: [0, 1, 2], uv: [0, 0, 1, 0, 0.5, 1] },
    });
  const { measures } = mouthStudy(figure, stage, surface, [sample(motion, 0)])!;
  assert.deepEqual(poses[1], sample(motion, measures.ms));
  assert.deepEqual(poses, [0, motion.mouth, 1].map(mouth => ({ ...poses[1], mouth })));
  assert.equal(crops.length, 3);
  assert.ok(crops.every(crop => JSON.stringify(crop) === JSON.stringify(crops[0])));
  const [rest, current, full] = measures.trials;
  assert.equal(rest.travelSpanPx, 0);
  assert.ok(current.travelSpanPx > 0 && current.travelSpanPx < full.travelSpanPx);
  assert.ok(measures.trials.every(t => !t.changedPixels && !t.maxDelta));
});

test('review draws the complete reference next to the same page at rest and in motion', (t) => {
  const images: unknown[][] = [];
  const captions: string[] = [];
  const context = {
    drawImage: (...args: unknown[]) => images.push(args),
    fillRect() {},
    fillText: (s: string) => captions.push(s),
  };
  const sheet = () => ({ width: 0, height: 0, getContext: () => context }) as unknown as HTMLCanvasElement;
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: sheet } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  for (const [w, h] of [
    [1152, 864],
    [864, 1152],
  ]) {
    images.length = captions.length = 0;
    const reference = sheet(),
      rest = sheet(),
      moved = sheet();
    const times: number[] = [];
    const strip = compositionStrip({ w, h }, reference, '导出', 1810, (ms, width, height) => {
      times.push(ms);
      assert.ok(Math.abs(width / height - w / h) < 0.01);
      return ms === 0 ? rest : moved;
    });
    assert.deepEqual(times, [0, 1810]);
    assert.deepEqual(captions, ['参考图', '导出 · 0 ms', '导出 · 1810 ms']);
    for (const [i, img] of [reference, rest, moved].entries()) {
      assert.equal(images[i][0], img);
      assert.equal(images[i].length, 5);
      assert.equal(images[i][1], Number(images[0][1]) + (i * strip.width) / 3);
      assert.deepEqual(images[i].slice(2), images[0].slice(2));
    }
  }
});
