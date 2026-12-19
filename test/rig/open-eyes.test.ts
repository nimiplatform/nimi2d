import { test } from 'node:test';
import assert from 'node:assert/strict';
import { edit, start, type Document } from '../../src/rig/document';
import { bakePart } from '../../src/rig/stage';
import {
  blinkHoldStart,
  blinkReviewTime,
  defaultMotion,
  duration,
  motion,
  poseMesh,
  restPose,
  sample,
  skeleton,
  slot,
  structure,
  triangulate,
  type Layer,
  type Motion,
} from '../../src/rig/rig';

const layers: Layer[] = [];
function add(name: string, x: number, y: number, w: number, h: number) {
  const l = { name, id: 'p' + layers.length, x, y, w, h, texture: {} as HTMLCanvasElement };
  layers.push(l);
  return l;
}
const face = add('face', 40, 8, 80, 72),
  eye = add('eye_L_sclera', 90, 36, 20, 12);
add('eye_L_iris', 96, 38, 7, 8);
const lash = add('eye_L_lash', 90, 35, 20, 2),
  closed = add('eye_L_closed', 90, 43, 20, 2);
const hair = add('hair', 18, 0, 120, 118),
  body = add('body', 38, 78, 90, 120);
const skirt = add('skirt', 32, 158, 100, 51),
  arm = add('arm_L', 110, 89, 37, 104),
  sleeve = add('sleeve_L', 107, 79, 37, 90);
const page = { w: 160, h: 220, layers, warnings: [] };
const { bind } = skeleton(page, structure(page, []));
const parts = layers.map((layer) => ({
  layer,
  joint: bind(layer),
  mesh: triangulate(layer, new Uint8ClampedArray(4 * layer.w * layer.h).fill(255), layer.w, layer.h),
}));
function vertices(layer: Layer, m: Motion, t?: number) {
  const p = parts[layers.indexOf(layer)];
  return poseMesh(p.mesh, layer, p.joint, t === undefined ? restPose(m) : sample(m, t), m.leftCorrection);
}
function height(xy: Float32Array) {
  const y = xy.filter((_, i) => i % 2 === 1);
  return Math.max(...y) - Math.min(...y);
}

test('open eye size changes the visible eye, without changing the blink or the returned pose', () => {
  for (const closedAtRest of [undefined, true] as const) {
    const base = { ...defaultMotion, closedAtRest, blinkMs: 240, leftCorrection: 0.6 };
    const open = blinkReviewTime(base, 'openEyes');
    const start = blinkHoldStart(base),
      end = start + base.blinkMs;
    const full = vertices(eye, base, open);
    const half = { ...base, openEyes: 0.5 },
      narrow = { ...base, openEyes: 0 };
    assert.ok(height(full) > height(vertices(eye, half, open)));
    assert.ok(height(vertices(eye, half, open)) > height(vertices(eye, narrow, open)));
    assert.ok(height(vertices(eye, narrow, open)) > 0);
    for (const m of [half, narrow]) {
      assert.equal(sample(m, open).blink, 0);
      assert.equal(height(vertices(closed, m, open)), 0);
      assert.deepEqual(vertices(eye, m), vertices(eye, m, 0));
      assert.deepEqual(vertices(eye, m), vertices(eye, m, duration));
      if (closedAtRest) assert.deepEqual(vertices(closed, m), vertices(closed, base));
      for (const t of [open, start - 55, start, start + 35, end, end + 60]) {
        assert.equal(sample(m, t).blink, sample(base, t).blink);
        assert.deepEqual(vertices(face, m, t), vertices(face, base, t));
        for (const layer of [eye, lash])
          assert.deepEqual(
            vertices(layer, m, t).filter((_, i) => !(i % 2)),
            vertices(layer, base, t).filter((_, i) => !(i % 2)),
          );
        if (t >= start && t <= end) {
          assert.equal(height(vertices(eye, m, t)), 0);
          assert.deepEqual(vertices(closed, m, t), vertices(closed, base, t));
        }
      }
      const keys = bakePart(parts[layers.indexOf(eye)], m);
      assert.ok(keys.includes(start) && keys.includes(end));
      const gentle = { ...m, blink: 0.5 };
      assert.equal(sample(gentle, start).blink, 0.5);
      assert.ok(height(vertices(eye, gentle, start)) > 0);
      assert.equal(height(vertices(closed, gentle, start)), 0);
    }
  }
});

test('narrowing the eye keeps the projected iris centre through a turn', () => {
  const { joint } = parts[layers.indexOf(eye)];
  const { x, y, w, h } = joint.iris!;
  const centre = { rest: [x + w / 2, y + h / 2], uv: [], triangles: [] };
  for (const ms of [0, 375, 807, 1460, duration]) {
    const at = (openEyes: number) =>
      poseMesh(centre, eye, joint, sample({ ...defaultMotion, openEyes }, ms), 0);
    assert.deepEqual(at(0), at(1));
    assert.deepEqual(at(0.5), at(1));
  }
});

test('the closing line meets the narrowed upper lash during the blink', () => {
  const lid = { left: 50, right: 50, texel: 1, travel: 0, gain: 1, lashY: () => lash.y + lash.h / 2 };
  for (const openEyes of [0, 0.5, 1])
    for (const blink of [0.76, 0.84, 0.9]) {
      const pose = { ...sample({ ...defaultMotion, openEyes, gaze: 0 }, 1460), blink };
      const at = (layer: Layer) =>
        poseMesh(
          { rest: [99, layer.y + layer.h / 2], uv: [], triangles: [] },
          layer,
          { ...bind(layer), eyeSurface: lid, eyelid: new Float32Array(2) },
          pose,
          0,
        );
      assert.deepEqual(at(lash), at(closed));
    }
});

test('a late tip follows the original gesture and returns to rest without jumping', () => {
  for (const layer of [hair, skirt, sleeve]) {
    const { mesh, joint } = parts[layers.indexOf(layer)];
    const m = { ...defaultMotion, arm: 0.75, turn: 0.86, drag: 1 };
    const offset = (ms: number, swayDelayMs?: number) => {
      const t = sample(m, ms);
      const moving = poseMesh(mesh, layer, { ...joint, swayDelayMs }, t, 0);
      const calm = poseMesh(mesh, layer, joint, { ...t, hairFlow: 0, clothFlow: 0 }, 0);
      return Math.max(...moving.map((v, i) => Math.abs(v - calm[i])));
    };
    for (const wait of [1, 143, 400]) {
      assert.equal(offset(wait, wait), 0);
      const first = layer === sleeve ? 720 : 560;
      assert.ok(offset(first) > 0.1);
      assert.ok(Math.abs(offset(first) - offset(first + wait, wait)) < 0.001);
      assert.equal(offset(3200, wait), 0);
      assert.ok(offset(3199, wait) < 0.001);
    }
  }
  for (const bad of [0, -1, 1.5, 401]) assert.ok(!slot.safeParse({ role: 'hair', swayDelayMs: bad }).success);
  assert.ok(!slot.safeParse({ role: 'arm', swayDelayMs: 10 }).success);
  assert.ok(!slot.safeParse({ role: 'skirt', follow: 'p1', swayDelayMs: 10 }).success);
});

test('hair and fabric motion undo separately and retain the head and arm movement', async () => {
  const { doc } = await start(new Uint8Array([1]), 'movement', 'psd');
  const before = defaultMotion,
    hairOnly = { ...before, hairFlow: 0 },
    both = { ...hairOnly, clothFlow: 0 };
  const a = edit(doc, { kind: 'motion', motion: hairOnly });
  const b = edit(a, { kind: 'motion', motion: both });
  const resolve = (doc: Document) => structure(page, doc.past).motion;
  const restored = resolve(edit(b, 'undo')),
    original = resolve(edit(edit(b, 'undo'), 'undo'));
  const t = 720;
  for (const layer of [hair, skirt, sleeve, arm, body, face, eye]) {
    const base = vertices(layer, before, t),
      off = vertices(layer, resolve(b), t);
    assert.deepEqual(vertices(layer, original, t), base);
    assert.deepEqual(vertices(layer, { ...before, hairFlow: 1, clothFlow: 1, openEyes: 1 }, t), base);
    assert.deepEqual(off, vertices(layer, { ...before, drag: 0 }, t));
    assert.deepEqual(vertices(layer, restored, t), layer === hair ? off : base);
    if ([hair, skirt, sleeve].includes(layer)) {
      assert.notDeepEqual(off, base);
      assert.notDeepEqual(off, vertices(layer, before, 0));
    } else assert.deepEqual(off, base);
  }
  for (const key of ['openEyes', 'hairFlow', 'clothFlow']) {
    const limit = key === 'openEyes' ? 1 : 1.5;
    assert.ok(motion.safeParse({ ...before, [key]: limit }).success);
    assert.ok(!motion.safeParse({ ...before, [key]: limit + 0.01 }).success);
    assert.ok(!motion.safeParse({ ...before, [key]: -0.01 }).success);
  }
});
