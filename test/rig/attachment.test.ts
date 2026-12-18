import assert from 'node:assert/strict';
import { test } from 'node:test';
import { armResponse, motionBounds } from '../../src/rig/agent/frames';
import { edit, matchBasis, pack, start, unpack } from '../../src/rig/document';
import {
  type Binding,
  type Edit,
  type Layer,
  type Page,
  canFollow,
  defaultMotion,
  duration,
  followTargets,
  poseMesh,
  sample,
  structure,
} from '../../src/rig/rig';
import { buildFigure, type Figure } from '../../src/rig/stage';

function layer(id: string, name: string, x: number, y: number, w: number, h: number): Layer {
  const image = { width: w, height: h, data: new Uint8ClampedArray(4 * w * h).fill(255) };
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => image }),
  } as unknown as HTMLCanvasElement;
  return { id, name, x, y, w, h, texture };
}
const page: Page = {
  w: 140,
  h: 180,
  warnings: [],
  layers: [
    layer('p0', 'face_base', 48, 8, 35, 36),
    layer('p1', 'body', 40, 40, 48, 70),
    layer('p2', 'sleeve_L', 75, 45, 32, 54),
    layer('p3', 'arm_L', 98, 84, 16, 29),
    layer('p4', 'decoration', 107, 99, 13, 9),
    layer('p5', 'hand', 111, 105, 16, 12),
    layer('p6', 'accessory', 82, 94, 42, 18),
    layer('p7', 'eye_L_closed', 66, 19, 6, 2),
  ],
};
const bind = (layer: string, settings: Binding): Edit => ({ kind: 'bind', layer, settings });
const motion = { ...defaultMotion, arm: 1, drag: 1, leftInward: 0.9 };
const base: Edit[] = [
  { kind: 'motion', motion },
  bind('p2', { role: 'sleeve', pivot: [0.2, 0.13], gain: 0.9 }),
  bind('p5', { role: 'arm', gain: 0.7 }),
];
const links: Edit[] = [
  bind('p4', { role: 'fixed', follow: 'p2', pivot: [0, 0] }),
  bind('p5', { role: 'arm', gain: 0.7, follow: 'p4' }),
  bind('p6', { role: 'fixed', follow: 'p5' }),
];
const pose = (figure: Figure, id: string, ms: number) => {
  const p = figure.parts.find((p) => p.layer.id === id)!;
  const m = figure.structure.motion;
  return poseMesh(p.mesh, p.layer, p.joint, sample(m, ms), m.leftCorrection);
};
const distance = (a: Float32Array, b: Float32Array, i = 0, j = 0) =>
  Math.hypot(a[i] - b[j], a[i + 1] - b[j + 1]);

test('only an independent moving surface in this work can anchor a chain', () => {
  const active = structure(page, [...base, ...links]);
  assert.ok(canFollow('fixed'));
  assert.ok(!canFollow('mouth'));
  assert.ok(followTargets(active, 'p6').includes('p4'));
  assert.deepEqual(followTargets(active, 'p7'), []);
  assert.deepEqual(followTargets(active, 'p99'), []);
  assert.ok(!followTargets(structure(page, base), 'p2').includes('p4'));
  for (const follow of ['p2', 'p4', 'p5', 'p6', 'p7', 'p99']) {
    assert.ok(!followTargets(active, 'p2').includes(follow));
    assert.throws(() => structure(page, [...base, ...links, bind('p2', { role: 'sleeve', follow })]), /跟随/);
  }
  assert.throws(() => structure(page, [...links, bind('p7', { role: 'blink', follow: 'p2' })]), /跟随/);
  assert.throws(() => structure(page, [...links, bind('p2', { role: 'fixed' })]), /跟随/);
});

test('a cuff tracks a real sleeve vertex, including bend and cloth lag, without stretching the held object', () => {
  const original = buildFigure(page, structure(page, base));
  const attached = buildFigure(page, structure(page, [...base, ...links]));
  assert.ok(!attached.issues.some((s) => s.includes('保持静止')));
  const arm = pose(attached, 'p2', 0),
    cuff = pose(attached, 'p4', 0);
  const corner = arm.findIndex((x, i) => i % 2 === 0 && x === 107 && arm[i + 1] === 99);
  const pin = cuff.findIndex((x, i) => i % 2 === 0 && x === 107 && cuff[i + 1] === 99);
  assert.ok(corner >= 0 && pin >= 0);
  const rest = pose(attached, 'p6', 0);
  assert.ok(distance(pose(attached, 'p6', 1460), rest) > 15);
  for (let ms = 0; ms <= duration; ms += 40) {
    const now = pose(attached, 'p4', ms),
      item = pose(attached, 'p6', ms);
    assert.ok(distance(pose(attached, 'p2', ms), now, corner, pin) < 0.001);
    for (let i = 0; i < rest.length; i += 2) {
      assert.ok(Math.abs(distance(now, item, pin, i) - distance(cuff, rest, pin, i)) < 0.001);
      assert.ok(Math.abs(distance(item, item, 0, i) - distance(rest, rest, 0, i)) < 0.001);
    }
    for (const id of ['p0', 'p1', 'p2', 'p3'])
      assert.deepEqual(pose(attached, id, ms), pose(original, id, ms));
  }
  for (const id of ['p4', 'p5', 'p6']) {
    assert.deepEqual(pose(attached, id, 0), pose(original, id, 0));
    assert.deepEqual(pose(attached, id, duration), pose(original, id, 0));
  }
});

test('author pivots and attachment identities survive reorder, undo, reopen and redo', async () => {
  const source = await start(Uint8Array.of(1, 2, 3), '动作', 'svg');
  const basis = buildFigure(page, structure(page, [])).basis;
  let doc = source.doc;
  for (const action of [...base, ...links]) doc = edit(doc, action);
  doc = edit(doc, { kind: 'stack', layer: 'p6', inFrontOf: 'p0' });
  doc = edit(doc, bind('p6', { role: 'fixed' }));
  const saved = await unpack(pack({ ...source, doc: edit(doc, 'undo'), basis }));
  const restore = (changes: Edit[]) =>
    buildFigure(page, structure(page, changes, matchBasis(page, saved.basis)), saved.basis);
  const active = restore(saved.doc.past);
  assert.equal(active.structure.order[1], 'p6');
  assert.equal(active.structure.bindings.get('p6')?.follow, 'p5');
  assert.deepEqual(active.structure.bindings.get('p2')?.pivot, [0.2, 0.13]);
  assert.deepEqual(active.structure.motion, motion);
  assert.deepEqual(pose(active, 'p6', 1460), pose(restore([...base, ...links]), 'p6', 1460));
  const released = restore(edit(saved.doc, 'redo').past);
  assert.deepEqual(pose(released, 'p6', 1460), pose(released, 'p6', 0));
  assert.notDeepEqual(pose(active, 'p6', 1460), pose(released, 'p6', 1460));
  assert.deepEqual(saved.bytes, source.bytes);
});

test('an accessory follows the selected region of the torso even when its own role is fixed', () => {
  const shirt: Page = { ...page, layers: [...page.layers, layer('p8', 'badge', 40, 40, 6, 8)] };
  const attached = buildFigure(
    shirt,
    structure(shirt, [bind('p8', { role: 'fixed', follow: 'p1', pivot: [0, 0] })]),
  );
  const corner = (id: string) =>
    pose(attached, id, 0).findIndex((x, i, xy) => i % 2 === 0 && x === 40 && xy[i + 1] === 40);
  const body = corner('p1'),
    badge = corner('p8');
  assert.ok(body >= 0 && badge >= 0);
  for (const ms of [780, 1460, 2220, 3200])
    assert.ok(distance(pose(attached, 'p1', ms), pose(attached, 'p8', ms), body, badge) < 0.001);
  assert.ok(distance(pose(attached, 'p8', 0), pose(attached, 'p8', 1460), badge, badge) > 1);
});

test('a glove on a coat cannot pass an independent arm test by retaining an arm label', () => {
  const rest = buildFigure(page, structure(page, base));
  const attached = buildFigure(page, structure(page, [...base, ...links]));
  assert.ok(armResponse(rest).left! > 0);
  assert.ok(armResponse(attached).left! > 0);
  const rigid = buildFigure(
    page,
    structure(page, [
      ...base,
      bind('p2', { role: 'body' }),
      bind('p3', { role: 'arm', follow: 'p2' }),
      bind('p5', { role: 'arm', follow: 'p1' }),
    ]),
  );
  assert.equal(armResponse(rigid).left, 0);
});

test('one fixed crop follows the union of authored poses on a wide page without panning or clipping', () => {
  const wide = { ...page, w: 630, h: 180, layers: page.layers.map((l) => ({ ...l, x: l.x + 381 })) };
  const f = buildFigure(wide, structure(wide, [...base, ...links]));
  const times = [0, 730, 1460, 2270, 3200];
  const poses = times.map((t) => sample(f.structure.motion, t));
  const view = { x: -0.1, y: -0.1, span: 1.2 };
  const crop = motionBounds(f, poses, view, false);
  assert.ok(crop.w < 0.5);
  assert.ok(crop.x > 0.5);
  for (const { layer, mesh, joint } of f.parts)
    for (const state of poses) {
      const points = poseMesh(mesh, layer, joint, state, f.structure.motion.leftCorrection);
      for (let i = 0; i < points.length; i += 2) {
        const x = (points[i] / wide.w - view.x) / view.span;
        const y = (points[i + 1] / wide.h - view.y) / view.span;
        assert.ok(x >= crop.x && x <= crop.x + crop.w && y >= crop.y && y <= crop.y + crop.h);
      }
    }
});
