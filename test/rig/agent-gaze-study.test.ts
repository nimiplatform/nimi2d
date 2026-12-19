import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canTiltGaze, gazeSamples } from '../../src/rig/agent/gaze-study';
import { bindPupil, shadeUnderIris, verticalReach } from '../../src/rig/iris-motion';
import {
  defaultMotion,
  poseMesh,
  sample,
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
  { mirror = false, indistinct = false, slit = false, partial = false, gain = 1, offset = 0 } = {},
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
  add('eye_L_iris', 128 + offset, 62, 8, 8, indistinct ? 220 : 34);
  add('eye_L_highlight', 130 + offset, 64, 2, 2);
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

test('pupils against either corner slide with the glint, without bending the backing, turning or opening the lid', () => {
  for (const mirror of [true, false]) {
    const figure = portrait({ centerGaze: 1 }, { mirror, offset: 8 });
    const eye = figure.parts[1];
    const { mesh, layer, joint } = eye;
    const motion = figure.structure.motion;
    const w = 24, h = 12;
    const data = new Uint8ClampedArray(w * 28 * 4);
    data.fill(255, 0, 4 * w * h);
    for (let y = 2; y < 10; y++) {
      const start = (y + 16) * w + (mirror ? 0 : 16);
      data.fill(255, 4 * start, 4 * (start + 8));
    }
    eye.map = {
      width: w, height: 28,
      getContext: () => ({ getImageData: () => ({ data: data.slice(), width: w, height: 28 }) }),
    } as unknown as HTMLCanvasElement;
    assert.equal(bindPupil({ ...eye, joint: { ...joint, gain: 0 } }), undefined);
    const slide = bindPupil(eye)!;
    eye.mesh = slide.mesh;
    eye.joint = { ...joint, pupil: slide.pupil };
    eye.joint.verticalReach = verticalReach(eye);
    const at = (ms: number) => poseMesh(eye.mesh, layer, eye.joint, sample(motion, ms), 0);
    const first = at(0), held = at(1460);
    assert.deepEqual(first, at(3200));
    for (const centerGaze of [0, 0.5, 1]) {
      const up = poseMesh(eye.mesh, layer, eye.joint, sample({ ...motion, centerGaze, gazeY: -1 }, 1460), 0);
      assert.deepEqual(up.subarray(0, mesh.rest.length), first.subarray(0, mesh.rest.length));
      for (let i = mesh.rest.length; i < up.length; i += 2) {
        assert.ok(up[i + 1] < first[i + 1]);
        assert.ok(up[i + 1] >= layer.y);
        if (i > mesh.rest.length && up[i] === up[i - 2]) assert.ok(up[i + 1] > up[i - 1]);
      }
    }
    assert.deepEqual(first.subarray(0, mesh.rest.length), held.subarray(0, mesh.rest.length));
    for (let i = mesh.rest.length; i < held.length; i += 2) {
      assert.equal(held[i] - first[i], mirror ? 8 : -8);
      assert.equal(held[i + 1], first[i + 1]);
    }
    assert.equal(new Set(at(900).filter((_, i) => i % 2 === 1)).size, 1);
    const { measurements, studies } = gazeSamples(figure);
    assert.equal(measurements.eyes.length, 1);
    const [{ visiblePx2, deltaPx }] = measurements.eyes;
    assert.ok(visiblePx2.every((value) => Math.abs(value - 60) < 1));
    assert.ok(deltaPx && Math.abs(deltaPx[0] - (mirror ? 8 : -8)) < 0.1);
    assert.ok(studies[0].mask.some(Boolean));
    const partlyCovered = portrait({ centerGaze: 1 }, { mirror, offset: 8, partial: true });
    partlyCovered.parts[1] = eye;
    const visible = gazeSamples(partlyCovered).measurements.eyes[0].visiblePx2;
    assert.ok(visible[0] < visiblePx2[0] && visible[1] < visiblePx2[1]);
  }
});

test('a vertical look moves a centered iris inside both lids and closes on the same blink stroke', () => {
  const figure = portrait({});
  const eye = figure.parts[1];
  const { layer, mesh, joint } = eye;
  assert.equal(verticalReach({ ...eye, joint: { ...joint, gain: 0 } }), undefined);
  joint.verticalReach = verticalReach(eye);
  assert.equal(canTiltGaze(figure), true);
  const motion = figure.structure.motion;
  const pose = (gazeY: number, t: number) =>
    poseMesh(mesh, layer, joint, sample({ ...motion, gazeY }, t), 0);
  const base = pose(0, 1460);
  for (const gazeY of [-1, -0.5, 0.5, 1]) {
    const held = pose(gazeY, 1460);
    assert.deepEqual(pose(gazeY, 0), pose(gazeY, 3200));
    assert.deepEqual(pose(gazeY, 900), pose(0, 900));
    for (let i = 0; i < held.length; i += 2) {
      assert.equal(held[i], base[i]);
      if (base[i + 1] === layer.y || base[i + 1] === layer.y + layer.h)
        assert.equal(held[i + 1], base[i + 1]);
      else assert.ok((held[i + 1] - base[i + 1]) * gazeY > 0);
      assert.ok(held[i + 1] >= layer.y && held[i + 1] <= layer.y + layer.h);
    }
  }
});

test('gaze comparisons move off a blink when either eyelid transition is retimed', () => {
  for (const take of [
    { blinkMs: 420, blinkOpenMs: 650 },
    { blinkMs: 420, blinkOpenMs: 1280 },
    { closedAtRest: true as const, blinkCloseMs: 760 },
  ]) {
    const { pose, measurements } = gazeSamples(portrait({ ...take, gazeY: -0.6, gaze: 0.45 }));
    assert.equal(pose.blink, 0);
    assert.equal(pose.gaze, 0.45);
    assert.equal(pose.gazeY, -0.6);
    assert.ok(measurements.eyes[0].visiblePx2[1] > 0);
  }
});

test('the local backing repair cannot change uncovered, translucent or disconnected paint', () => {
  const row = [92, 255, 255, 226, 155, 241];
  const data = Uint8ClampedArray.from(row.flatMap((n) => [n, n, n, 255]));
  data[15] = 0;
  const cover = Uint8ClampedArray.from([0, 255, 255, 0, 180, 255].flatMap((a) => [0, 0, 0, a]));
  const before = data.slice();
  shadeUnderIris({ width: row.length, height: 1, data } as ImageData, cover);
  assert.deepEqual(data.subarray(0, 4), before.subarray(0, 4));
  assert.deepEqual(data.subarray(12), before.subarray(12));
  assert.ok(data[4] < before[4] && data[8] < before[8]);
  assert.equal(data[7], 255);
});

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
