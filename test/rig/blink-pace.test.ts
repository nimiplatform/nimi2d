import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnimationClip, AnimationMixer, LoopOnce, Vector3 } from 'three';
import { edit, pack, start, unpack } from '../../src/rig/document';
import { playback } from '../../src/rig/agent/frames';
import { bakePart, bakeSurface, buildFigure, surfaceKeys } from '../../src/rig/stage';
import {
  blinkReviewTime,
  blinkTiming,
  defaultMotion,
  duration,
  eyeTimes,
  motion,
  openingMs,
  poseMesh,
  sample,
  structure,
  type Layer,
  type Page,
} from '../../src/rig/rig';

const poses = [undefined, true] as const;
test('independent closing and reopening preserve the beat and all other motion', () => {
  for (const closedAtRest of poses) {
    const original = { ...defaultMotion, closedAtRest };
    const explicit = { ...original, blinkCloseMs: 105, blinkOpenMs: 160 };
    const close = { ...original, blinkCloseMs: 300 };
    const slow = { ...close, blinkOpenMs: 480 };
    const { closed, end } = blinkTiming(slow);
    assert.equal(closed, closedAtRest ? 1500 : 860);
    assert.equal(end - closed, original.blinkMs);
    assert.equal(sample(slow, closed - 150).blink, 0.5);
    assert.equal(sample(slow, end + 240).blink, 0.5);
    assert.equal(sample(original, closed - 150).blink, 0);
    assert.equal(sample(original, end + 240).blink, 0);
    for (let ms = 0; ms <= duration; ms++) {
      const base = sample(original, ms),
        adjusted = sample(slow, ms);
      assert.deepEqual(sample(explicit, ms), base);
      assert.deepEqual(sample(close, ms), ms < closed ? adjusted : base);
      assert.deepEqual({ ...adjusted, blink: base.blink }, base);
      if (ms >= closed && ms <= end) assert.equal(adjusted.blink, 1);
      if (closedAtRest && (ms <= openingMs || ms >= duration - openingMs))
        assert.equal(adjusted.blink, base.blink);
    }
    assert.equal(blinkReviewTime(slow, 'leftCorrection'), closed - 150);
    assert.equal(blinkReviewTime(slow, 'blinkOpenMs'), end + 240);
    assert.equal(blinkReviewTime(slow, 'blinkMs'), end);
    assert.deepEqual(eyeTimes(original), eyeTimes(explicit));
  }
});

test('the first preview includes the actual blink before any retiming', () => {
  for (const blinkMs of [40, 120, 420]) {
    const take = { ...defaultMotion, blinkMs };
    const times = playback(take);
    const poses = times.map(t => sample(take, t));
    const shut = poses.findIndex(p => p.blink === 1);
    assert.ok(shut > 0 && poses[shut].mouth > 0);
    assert.ok(poses.slice(shut + 1, -1).some(p => p.blink === 0 && p.turn > 0));
    assert.equal(times.at(-1), duration);
  }
});

test('only time available before and after the hold can be spent on the transitions', () => {
  for (const closedAtRest of poses)
    for (const blinkMs of [40, 420]) {
      const base = { ...defaultMotion, closedAtRest, blinkMs };
      const close = closedAtRest ? 780 : 860;
      const open = (closedAtRest ? 980 : 2340) - blinkMs;
      for (const [blinkCloseMs, blinkOpenMs] of [
        [1, 1],
        [close, open],
        [1, open],
        [close, 1],
      ]) {
        const take = motion.parse({ ...base, blinkCloseMs, blinkOpenMs });
        const times = eyeTimes(take);
        assert.deepEqual(playback(take), times);
        assert.equal(times.length, 6);
        assert.ok(times.every((t, i) => Number.isInteger(t) && (!i || t > times[i - 1]) && t <= duration));
      }
      assert.throws(() => motion.parse({ ...base, blinkCloseMs: close + 1 }), /合眼时间/);
      assert.throws(() => motion.parse({ ...base, blinkOpenMs: open + 1 }), /睁眼时间/);
      for (const blinkOpenMs of [0, 1.5, -1]) assert.ok(!motion.safeParse({ ...base, blinkOpenMs }).success);
    }
});

function layer(id: string, name: string, x: number, y: number, w: number, h: number): Layer {
  const image = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) };
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => image }),
  } as unknown as HTMLCanvasElement;
  return { id, name, x, y, w, h, texture };
}
const page: Page = {
  w: 864,
  h: 1152,
  warnings: [],
  layers: [
    layer('p0', 'face', 220, 116, 400, 370),
    layer('p1', 'eye_L_sclera', 458, 283, 108, 31),
    layer('p2', 'eye_L_closed', 462, 303, 100, 11),
  ],
};

test('reopened eye tracks close for the requested interval, including a shared head key 1 ms after release', async () => {
  const work = await start(Uint8Array.of(4, 8, 5), '眨眼', 'psd');
  const original = buildFigure(page, structure(page, []));
  for (const [closedAtRest, blinkCloseMs, blinkOpenMs, blinkMs] of [
    [undefined, 300, 700, 49],
    [undefined, 860, 2300, 40],
    [true, 300, 480, 280],
    [true, 780, 940, 40],
    [true, 1, 1, 120],
  ] as const) {
    const take = { ...defaultMotion, closedAtRest, blinkCloseMs, blinkOpenMs, blinkMs };
    const doc = edit(work.doc, { kind: 'motion', motion: take });
    const saved = await unpack(pack({ ...work, doc, basis: original.basis }));
    const f = buildFigure(page, structure(page, saved.doc.past), saved.basis);
    const [head, eye] = f.parts;
    const m = f.structure.motion;
    assert.deepEqual(bakePart(head, m), bakePart(head, { ...defaultMotion, blinkMs, closedAtRest }));
    const { start, closed, end, opened } = blinkTiming(m);
    const { mesh, track } = bakeSurface(eye, f, 0, surfaceKeys(f).get(eye.layer.id));
    const mixer = new AnimationMixer(mesh);
    const action = mixer.clipAction(new AnimationClip('Listening', -1, [track])).setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    const v = new Vector3();
    function height(t: number) {
      action.paused = false;
      mixer.setTime(Math.fround(t / 1000));
      const xy = poseMesh(eye.mesh, eye.layer, eye.joint, sample(m, t), m.leftCorrection);
      let top = Infinity,
        bottom = -Infinity;
      for (const i of new Set(eye.mesh.triangles)) {
        mesh.getVertexPosition(i, v);
        const y = ((1 - v.y) * page.h) / 2,
          x = (v.x * page.h + page.w) / 2;
        assert.ok(Math.hypot(x - xy[2 * i], y - xy[2 * i + 1]) < 0.21, 'preview differs at ' + t);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
      return bottom - top;
    }
    for (const t of [start, closed, end, opened]) assert.ok(track.times.includes(Math.fround(t / 1000)));
    for (let t = closed; t <= end; t++) assert.ok(height(t) < 0.001);
    assert.ok(height(closed - 1) > 0 && height(end + 1) > 0);
    for (let t = start; t <= opened; t += 13) height(t);
    assert.ok(height(start) > height((start + closed) / 2));
    assert.ok(height(opened) > height((end + opened) / 2));
    mixer.stopAllAction();
  }
});
