import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gazeSamples } from '../../src/rig/agent/gaze-study';
import {
  defaultMotion,
  skeleton,
  structure,
  triangulate,
  type Layer,
  type Page,
  type Motion,
} from '../../src/rig/rig';
import type { Figure } from '../../src/rig/stage';

function portrait(
  patch: Partial<Motion>,
  { mirror = false, indistinct = false, slit = false, partial = false, gain = 1 } = {},
): Figure {
  const layers: Layer[] = [];
  const add = (name: string, x: number, y: number, w: number, h: number, value = 220) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(value);
    for (let i = 0; i < w * h; i++) {
      const row = Math.floor(i / w);
      const opening = (slit && row === 8) || (partial && row >= 10);
      data[4 * i + 3] = name === 'screen' && opening ? 0 : 255;
    }
    const texture = {
      width: w,
      height: h,
      getContext: () => ({ getImageData: () => ({ data: data.slice(), width: w, height: h }) }),
    } as unknown as HTMLCanvasElement;
    layers.push({ id: 'p' + layers.length, name, x: mirror ? 200 - x - w : x, y, w, h, texture });
  };
  add('face', 20, 0, 160, 160);
  add('eye_L_sclera', 120, 60, 24, 12);
  add('eye_L_iris', 128, 62, 8, 8, indistinct ? 220 : 34);
  add('eye_L_highlight', 130, 64, 2, 2);
  add('eye_L_closed', 120, 66, 24, 2);
  add('cover', 46, 56, 32, 22);
  if (slit || partial) add('screen', 116, 56, 32, 22);
  const page: Page = { w: 200, h: 200, warnings: [], layers };
  const motion = { ...defaultMotion, turn: 0, arm: 0, gaze: 0, ...patch };
  const controls = structure(page, [
    { kind: 'motion', motion },
    {
      kind: 'bind',
      layer: 'p0',
      settings: {
        role: 'face',
        coveredEye: { layer: 'p5', side: mirror ? 'left' : 'right', center: [mirror ? 138 : 62, 66] },
      },
    },
    { kind: 'bind', layer: 'p1', settings: { role: 'white', gain } },
    { kind: 'bind', layer: 'p5', settings: { role: 'stationary' } },
  ]);
  const { bind } = skeleton(page, controls);
  const [face, eye, iris, light, lid, ...foreground] = layers.map((layer) => ({
    layer,
    joint: bind(layer),
    map: layer.texture,
    mesh: triangulate(
      layer,
      layer.texture.getContext('2d')!.getImageData(0, 0, layer.w, layer.h).data,
      layer.w,
      layer.h,
    ),
  }));
  return {
    page,
    structure: controls,
    parts: [face, { ...eye, lens: [iris, light] }, lid, ...foreground],
    basis: { motion, layers: [] },
    issues: [],
    changed: 0,
    missedMasks: new Map(),
  };
}

test('the same painted iris moves relative to the aperture, with reflections excluded', () => {
  for (const gaze of [-1, 1]) {
    const { measurements: m, studies } = gazeSamples(portrait({ gaze, blinkMs: 420 }));
    assert.equal(m.eyes.length, 1);
    const [e] = m.eyes;
    assert.equal(e.layer, 'p1');
    assert.equal(e.iris, 'p2');
    assert.ok(Math.abs(e.visiblePx2[0] - 60) < 1);
    assert.ok(studies[0].mask.some(Boolean));
    assert.ok(e.deltaPx && e.deltaPx[0] * gaze > 3 && Math.abs(e.deltaPx[1]) < 0.05);
    assert.deepEqual(JSON.parse(JSON.stringify(m)), m);
  }
});

test('a covered side is never measured and the opening trial stays clear of a long blink', () => {
  for (const mirror of [false, true]) {
    const { measurements: m, pose } = gazeSamples(
      portrait({ gaze: 0.5, closedAtRest: true, blinkMs: 420 }, { mirror }),
    );
    assert.equal(m.restClosed, true);
    assert.equal(m.covered, mirror ? 'viewerRight' : 'viewerLeft');
    assert.deepEqual(
      m.eyes.map((e) => e.side),
      [mirror ? 'viewerLeft' : 'viewerRight'],
    );
    assert.equal(pose.blink, 0);
    assert.equal(pose.gaze, 0.5);
    assert.equal(m.returnMs, 3200);
  }
});

test('whole-head translation and a nonzero gaze with a frozen binding do not count as a glance', () => {
  const { measurements: m } = gazeSamples(portrait({ arm: 1, gaze: 1 }, { gain: 0 }));
  assert.deepEqual(m.eyes[0].deltaPx, [0, 0]);
});

test('a moving occlusion changes the visible area without moving partially covered texels', () => {
  const { measurements: m } = gazeSamples(portrait({ arm: 1 }, { partial: true }));
  const [before, after] = m.eyes[0].visiblePx2;
  assert.ok(after > 0 && after < before);
  assert.deepEqual(m.eyes[0].deltaPx, [0, 0]);
});

test('disjoint visible strokes or absent contrast never yield a motion estimate', () => {
  const { measurements: m } = gazeSamples(portrait({ arm: 1 }, { slit: true }));
  assert.ok(m.eyes[0].visiblePx2.every((n) => n > 0));
  assert.equal(m.eyes[0].deltaPx, null);
  const { measurements: blank } = gazeSamples(portrait({ gaze: 1 }, { indistinct: true }));
  assert.deepEqual(blank.eyes[0].visiblePx2, [0, 0]);
  assert.equal(blank.eyes[0].deltaPx, null);
});

test('a missing iris cannot be inferred from an eye layer', () => {
  const figure = portrait({});
  delete figure.parts[1].lens;
  assert.throws(() => gazeSamples(figure), /虹膜/);
});
