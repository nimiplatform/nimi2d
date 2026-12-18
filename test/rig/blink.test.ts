import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnimationClip, AnimationMixer, Vector3 } from 'three';
import { edit, pack, start, unpack } from '../../src/rig/document';
import {
  defaultMotion,
  blinkReviewTime,
  eyeTimes,
  motion,
  neutral,
  poseMesh,
  restPose,
  sample,
  structure,
  type Layer,
  type Page,
} from '../../src/rig/rig';
import { bakePart, bakeSurface, buildFigure } from '../../src/rig/stage';
import { eyelidOffsets } from '../../src/rig/seam';

function layer(id: string, name: string, x: number, y: number, w: number, h: number, stroke = false): Layer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let col = 0; col < w; col++) {
    const mid = 4 + Math.round(15 * Math.sin((Math.PI * (col + 0.5)) / w));
    for (let row = 0; row < h; row++) {
      if (!stroke || Math.abs(mid - row) <= 3) data[(row * w + col) * 4 + 3] = 255;
    }
  }
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
  } as unknown as HTMLCanvasElement;
  return { id, name, x, y, w, h, texture };
}

const page: Page = {
  w: 864,
  h: 1152,
  warnings: [],
  layers: [
    layer('p0', 'face_base', 220, 108, 410, 375),
    layer('p1', 'eye_L_sclera', 466, 282, 124, 60),
    layer('p2', 'eye_L_lashes', 466, 282, 124, 60),
    layer('p3', 'eye_L_closed', 466, 312, 124, 24, true),
  ],
};
const f = buildFigure(page, structure(page, []));
const [, white, lash, closed] = f.parts;

test('a closed original wakes independently of its blink amplitude and survives save, undo and redo', async () => {
  const source = await start(Uint8Array.of(4, 1, 8), 'eyes.psd', 'psd');
  const closedClip = { ...defaultMotion, closedAtRest: true as const };
  const doc = edit(source.doc, { kind: 'motion', motion: closedClip });
  const saved = await unpack(pack({ ...source, doc, basis: f.basis }));
  const before = edit(saved.doc, 'undo');
  assert.deepEqual(restPose(structure(page, before.past).motion), neutral);
  const restored = structure(page, edit(before, 'redo').past).motion;
  assert.deepEqual(restored, closedClip);
  assert.equal(motion.safeParse({ ...defaultMotion, closedAtRest: 'yes' }).success, false);
  assert.deepEqual(eyeTimes(defaultMotion), [0, 807, 890, 1025, 1460, 3200]);
  for (const blinkMs of [40, 120, 420]) {
    const clip = { ...restored, blinkMs };
    assert.deepEqual(
      eyeTimes(clip).map((t) => sample(clip, t).blink),
      [1, 0.5, 0, 1, 0, 1],
    );
    for (const t of [0, 3200]) {
      assert.equal(sample({ ...clip, blink: 0 }, t).blink, 1);
      assert.equal(sample(clip, t).blink, restPose(clip).blink);
    }
    assert.equal(sample({ ...clip, blink: 0 }, 1530).blink, 0);
    assert.notEqual(sample(clip, 720).gaze, 0);
    for (let t = 1; t <= 720; t++) {
      assert.ok(sample(clip, t).blink < sample(clip, t - 1).blink);
      assert.ok(sample(clip, 2480 + t).blink > sample(clip, 2479 + t).blink);
    }
    assert.ok(sample(clip, 1499).blink < 1);
    assert.equal(sample(clip, 1500 + blinkMs).blink, 1);
    assert.ok(sample(clip, 1501 + blinkMs).blink < 1);
  }
});

test('editing the hold locates its actual end, and compensation locates the half-closed eye for either initial pose', () => {
  for (const closedAtRest of [true, undefined] as const) {
    for (const blinkMs of [40, 260, 340, 420]) {
      const take = { ...defaultMotion, closedAtRest, blinkMs, blink: 1 };
      const end = blinkReviewTime(take, 'blinkMs');
      assert.equal(end, (closedAtRest ? 1500 : 860) + blinkMs);
      assert.equal(sample(take, end).blink, 1);
      assert.ok(sample(take, end + 1).blink < 1);
      assert.equal(sample(take, blinkReviewTime(take, 'blink')).blink, 1);
      const atHalf = sample(take, blinkReviewTime(take, 'leftCorrection'));
      assert.ok(atHalf.blink > 0.45 && atHalf.blink < 0.55 && atHalf.turn !== 0);
    }
  }
});

test('the baked mesh starts and stops on the original eyelid, even before the animation runs', () => {
  const clip = { ...defaultMotion, closedAtRest: true as const, blinkMs: 40, turn: -1, leftCorrection: 1 };
  const figure = buildFigure(page, structure(page, [{ kind: 'motion', motion: clip }]));
  for (const p of figure.parts.slice(1)) {
    const { mesh, track } = bakeSurface(p, figure, 0);
    const mixer = new AnimationMixer(mesh),
      action = mixer.clipAction(new AnimationClip('Listening', 3.2, [track]));
    const point = new Vector3();
    const check = (ms: number) => {
      const pose = sample(clip, ms);
      const target = poseMesh(p.mesh, p.layer, p.joint, pose, clip.leftCorrection);
      const folded = p.joint.role === 'blink' ? pose.blink === 0 : pose.blink === 1;
      const rows = [];
      for (let i = 0; i < target.length; i += 2) {
        mesh.getVertexPosition(i / 2, point);
        const x = (point.x * page.h + page.w) / 2,
          y = ((1 - point.y) * page.h) / 2;
        assert.ok(Math.hypot(x - target[i], y - target[i + 1]) < 0.21, p.layer.name + ' at ' + ms);
        rows.push(y);
      }
      if (folded) assert.ok(Math.max(...rows) - Math.min(...rows) < 0.001);
      if (!ms && p.joint.role === 'blink') assert.deepEqual(target, Float32Array.from(p.mesh.rest));
    };
    check(0);
    action.play();
    for (const ms of [1, 120, 360, 720, 1395, 1450, 1500, 1520, 1540, 1700, 2480, 2840, 3199]) {
      mixer.setTime(ms / 1000);
      check(ms);
    }
    action.stop();
    check(0);
    mesh.geometry.dispose();
    mesh.material.dispose();
  }
});

test('a separate crease does not pull the closing stroke away from the curved lash', () => {
  const width = 25,
    height = 32;
  for (const flip of [false, true]) {
    const data = new Uint8ClampedArray(width * height * 4);
    const row = (y: number) => (flip ? height - 1 - y : y);
    const arc = (x: number) => 16 + Math.round(4 * Math.sin((x / (width - 1)) * Math.PI));
    for (let x = 0; x < width; x++) {
      for (let y = arc(x) - 1; y <= arc(x) + 1; y++) data[(row(y) * width + x) * 4 + 3] = 255;
      // The crease is locally thicker at one end. Both strokes use the
      // same ink, so neither color nor always picking the lower stroke works.
      for (let y = 3; y <= (x < 5 ? 7 : 3); y++) data[(row(y) * width + x) * 4 + 3] = 255;
    }
    const original = data.slice();
    const offsets = eyelidOffsets({ width, height, data });
    for (let x = 0; x < width; x++) assert.equal((offsets[x] + 0.5) * height, row(arc(x)) + 0.5);
    assert.deepEqual(data, original);
  }
});

test('a closing eye follows the actual ink of the curved lid instead of leaving a straight second line', () => {
  const offsets = eyelidOffsets({
    width: 2,
    height: 2,
    data: new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255]),
  });
  assert.deepEqual(Array.from(offsets), [-0.25, 0.25]);
  const rest = [474.5, 324, 527.5, 324, 580.5, 324];
  const geometry = { rest, uv: [], triangles: [] };
  const pose = { ...neutral, blink: 0.93 };
  const trace = (part: typeof white) => poseMesh(geometry, part.layer, part.joint, pose, 0);
  const center = trace(white);
  assert.deepEqual(center, trace(lash));
  assert.ok(center[3] > center[1] + 9 && center[3] > center[5] + 9);
  const line = poseMesh(
    { ...geometry, rest: [474.5, 319.5, 527.5, 331.5, 580.5, 320.5] },
    closed.layer,
    closed.joint,
    pose,
    0,
  );
  for (let i = 1; i < line.length; i += 2) assert.ok(Math.abs(line[i] - center[i]) < 1.1);
  const half = poseMesh(geometry, white.layer, white.joint, { ...neutral, blink: 0.5 }, 0);
  assert.equal(half[3], 324);
});

test('eye correction and LINEAR export preserve exact closure timing and synchronized opening', () => {
  const height = (v: Float32Array) => {
    const y = v.filter((_, i) => i % 2 === 1);
    return Math.max(...y) - Math.min(...y);
  };
  for (const blinkMs of [40, 120, 230, 420]) {
    for (const leftCorrection of [-1, 1]) {
      const motion = { ...defaultMotion, turn: 1, blinkMs, leftCorrection };
      const end = 860 + blinkMs;
      const at = (ms: number) =>
        poseMesh(white.mesh, white.layer, white.joint, sample(motion, ms), leftCorrection);
      const keys = bakePart(white, motion),
        values = keys.map(at);
      assert.ok(keys.includes(860) && keys.includes(end));
      for (const t of [859, end + 1]) assert.ok(height(at(t)) > 0, 'hidden outside the hold at ' + t);
      for (let t = 755; t <= end + 160; t++) {
        const actual = at(t);
        const i = keys.findIndex((ms) => ms >= t);
        const amount = (t - keys[i - 1]) / (keys[i] - keys[i - 1]);
        const planned = Float32Array.from(values[i - 1], (v, j) => v + (values[i][j] - v) * amount);
        if (t >= 860 && t <= end) {
          assert.equal(height(actual), 0);
          assert.equal(height(planned), 0);
        }
        for (let k = 0; k < actual.length; k += 2) {
          const error = Math.hypot(actual[k] - planned[k], actual[k + 1] - planned[k + 1]);
          assert.ok(error < 0.25, 'eye export drift ' + error + ' at ' + t);
        }
      }
    }
  }
});
