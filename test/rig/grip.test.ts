import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnimationClip, AnimationMixer, Group, type Mesh, Vector3 } from 'three';
import { edit, matchBasis, pack, start, unpack } from '../../src/rig/document';
import { gripBinding, gripReview, releaseGrip } from '../../src/rig/grip';
import { candidates, canHold } from '../../src/rig/grip-options';
import type { Active } from '../../src/rig/project';
import {
  type Binding,
  type Edit,
  type Layer,
  type Page,
  defaultMotion,
  followTargets,
  gripFor,
  poseMesh,
  sample,
  structure,
  surfaceAnchor,
} from '../../src/rig/rig';
import { bakeSurface, buildFigure, exportGLB, gripKeys, type Figure } from '../../src/rig/stage';

function layer(id: string, name: string, x: number, y: number, w: number, h: number): Layer {
  const image = { data: new Uint8ClampedArray(w * h * 4).fill(255), width: w, height: h };
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => image }),
  } as unknown as HTMLCanvasElement;
  return { id, name, x, y, w, h, texture };
}
const page: Page = {
  w: 180,
  h: 190,
  warnings: [],
  layers: [
    layer('p0', 'face', 68, 12, 44, 46),
    layer('p1', 'body', 41, 49, 98, 129),
    layer('p2', 'arm_R', 13, 66, 44, 88),
    layer('p3', 'arm_L', 124, 60, 43, 94),
    layer('p4', 'box', 56, 105, 76, 53),
    layer('p5', 'hand_R', 42, 116, 34, 28),
    layer('p6', 'hand_L', 107, 113, 34, 29),
    layer('p7', 'bracelet', 43, 125, 6, 6),
  ],
};
const bind = (layer: string, settings: Binding): Edit => ({ kind: 'bind', layer, settings });
const base = [
  bind('p4', { role: 'fixed', follow: 'p1', pivot: [0.25, 0.75] }),
  bind('p5', { role: 'fixed', follow: 'p2' }),
  bind('p6', { role: 'fixed', follow: 'p3' }),
  bind('p7', { role: 'fixed', follow: 'p5' }),
];
const pairs = [
  { hand: 'p5', cuff: 'p2' },
  { hand: 'p6', cuff: 'p3' },
];
function build(history: Edit[], art = page) {
  return buildFigure(art, structure(art, history));
}
const original = build(base);
const settings = gripBinding(original, 'p4', pairs);
const active = [...base, bind('p4', settings)];
const part = (figure: Figure, id: string) => figure.parts.find((p) => p.layer.id === id)!;
function pose(f: Figure, id: string, ms: number) {
  const p = part(f, id),
    m = f.structure.motion;
  return poseMesh(p.mesh, p.layer, p.joint, sample(m, ms), m.leftCorrection);
}
function samplePoint(f: Figure, id: string, point: [number, number]) {
  const { chosen, weights } = surfaceAnchor(part(f, id), point);
  return (t: number) => {
    const value = pose(f, id, t);
    return [0, 1].map((k) => chosen.reduce((s, n, i) => s + weights[i] * value[n * 2 + k], 0));
  };
}
const gap = (a: ArrayLike<number>, b: ArrayLike<number>) => Math.hypot(a[0] - b[0], a[1] - b[1]);

test('the picker offers two different pairs in either order and reserves them for just one object', () => {
  const choices = (...ids: string[]) => candidates(original, 'p4', ids).map((l) => l.id);
  assert.equal(canHold(original, 'p4'), true);
  assert.deepEqual(choices(), ['p5', 'p6']);
  assert.deepEqual(choices('p6'), ['p3']);
  assert.deepEqual(choices('p6', 'p3'), ['p5']);
  assert.deepEqual(choices('p5', 'p2', 'p6'), ['p3']);
  assert.deepEqual(choices('p5', 'p2', 'p5'), []);
  assert.deepEqual(choices('p6', 'p2'), []);
  assert.equal(canHold(build(active), 'p4'), false);
  for (const id of ['p0', 'p1', 'p2', 'p7']) assert.equal(canHold(original, id), false);
  const oneHand = { ...page, layers: page.layers.map((l) => (l.id === 'p6' ? { ...l, y: 40 } : l)) };
  assert.equal(canHold(build(base, oneHand), 'p4'), false);
});

const supported = [bind('p4', { role: 'stationary' }), ...base.slice(1)];

test('the grip is reachable from either hand or cuff without offering invalid parents', () => {
  const attached = structure(page, active);
  for (const pair of pairs) {
    for (const part of [pair.hand, pair.cuff])
      assert.deepEqual(gripFor(attached, part), { item: 'p4', ...pair, support: false });
    assert.deepEqual(followTargets(attached, pair.cuff), []);
    assert.deepEqual(followTargets(attached, pair.hand), [pair.cuff]);
  }
  assert.equal(gripFor(attached, 'p4'), undefined);
  assert.equal(gripFor(original.structure, 'p5'), undefined);
  assert.ok(followTargets(original.structure, 'p5').includes('p3'));
  const anchored = gripBinding(build(supported), 'p4', [pairs[0]]);
  const one = structure(page, [...supported, bind('p4', anchored)]);
  assert.equal(gripFor(one, 'p2')?.support, true);
  assert.equal(gripFor(one, 'p6'), undefined);
});

test('a stationary support accepts one hand and cuff only, including drawings with a single arm', () => {
  const single = { ...page, layers: page.layers.filter((p) => p.id !== 'p6' && p.id !== 'p3') };
  const free = build(
    supported.filter((edit) => edit.kind === 'bind' && edit.layer !== 'p6'),
    single,
  );
  const choices = (...ids: string[]) => candidates(free, 'p4', ids).map((l) => l.id);
  assert.ok(canHold(free, 'p4'));
  assert.deepEqual(choices(), ['p5']);
  assert.deepEqual(choices('p5'), ['p2']);
  assert.deepEqual(choices('p5', 'p2'), []);
  assert.throws(() => gripBinding(free, 'p4', pairs));
  assert.throws(() => gripBinding(free, 'p4', []));
  const support = gripBinding(free, 'p4', [pairs[0]]);
  assert.throws(() => build([...base, bind('p4', { ...support, role: 'fixed' })]));
  assert.throws(() => build([...base, bind('p4', { ...settings, role: 'stationary' })]));
  const second = { ...page, layers: [...page.layers, layer('p8', 'table', 10, 90, 140, 70)] };
  assert.throws(() => build([...supported, bind('p4', support), bind('p8', support)], second), /不能重复/);
});

test('lost contact or a folding cuff prevents a support from changing the motion or being exported', async () => {
  const support = gripBinding(build(supported), 'p4', [pairs[0]]);
  const hidden = { ...page, layers: [...page.layers, layer('p8', 'hair', 25, 94, 90, 74)] };
  assert.throws(() => gripBinding(build(supported, hidden), 'p4', [pairs[0]]), /搭接/);
  const gap = { ...page, layers: page.layers.map((l) => (l.id === 'p4' ? { ...l, x: 76 } : l)) };
  assert.throws(() => gripBinding(build(supported, gap), 'p4', [pairs[0]]), /搭接/);
  const motion = { ...defaultMotion, arm: 1, drag: 1, rightInward: 0.22598 };
  const prior: Edit[] = [
    ...supported,
    bind('p2', { role: 'sleeve', side: 'right' }),
    bind('p5', { role: 'arm', follow: 'p2', side: 'right' }),
    { kind: 'motion', motion },
  ];
  // The contact-only rotation folded the sleeve near 1025 ms on this take.
  const corrected = build([...prior, bind('p4', support)]);
  assert.equal(gripReview(corrected, 'p4')!.issue, undefined);
  // A stronger pull still folds the sleeve at 1027–1032 ms, between the 20 ms samples.
  const strong: Edit[] = [...prior, { kind: 'motion', motion: { ...motion, rightInward: 0.72328 } }];
  const before = build(strong);
  const failed = build([...strong, bind('p4', support)]);
  assert.match(gripReview(failed, 'p4')!.issue!, /翻折/);
  for (const id of ['p2', 'p4', 'p5', 'p7']) assert.deepEqual(pose(failed, id, 1029), pose(before, id, 1029));
  await assert.rejects(exportGLB(failed), /翻折/);
});

test('the moving surfaces of each shared grip stay together between baked keys', () => {
  // At illustration scale the moving sleeve needs more keys than the palm.
  const art = {
    ...page,
    w: page.w * 4,
    h: page.h * 4,
    layers: page.layers.map((l) => ({ ...l, x: l.x * 4, y: l.y * 4, w: l.w * 4, h: l.h * 4 })),
  };
  for (const [edits, hands] of [
    [supported, [pairs[0]]],
    [base, pairs],
  ] as const) {
    const binding = gripBinding(build(edits, art), 'p4', hands);
    const held = build([...edits, bind('p4', binding)], art);
    const keys = gripKeys(held);
    const group = new Group();
    const tracks = held.parts.map((p) => {
      const { mesh, track } = bakeSurface(p, held, 0, keys.get(p.layer.id));
      group.add(mesh);
      return track;
    });
    const mixer = new AnimationMixer(group);
    mixer.clipAction(new AnimationClip('Listening', 3.2, tracks)).play();
    assert.equal(keys.has('p4'), binding.role === 'fixed');
    assert.equal(keys.has('p7'), false);
    function point(id: string, at: [number, number]) {
      const { chosen, weights } = surfaceAnchor(part(held, id), at);
      const mesh = group.getObjectByName(id) as Mesh;
      const pos = new Vector3();
      return () => {
        const xyz = new Vector3();
        chosen.forEach((vertex, i) => xyz.addScaledVector(mesh.getVertexPosition(vertex, pos), weights[i]));
        return [(xyz.x * art.h + art.w) / 2, ((1 - xyz.y) * art.h) / 2];
      };
    }
    const anchors = binding.grip!.flatMap(({ hand, cuff, contact, wrist }) => [
      [point(hand, contact), point('p4', contact)],
      [point(hand, wrist), point(cuff, wrist)],
    ]);
    for (let t = 0; t <= 3200; t += 20) {
      mixer.setTime(t / 1000);
      for (const [a, b] of anchors) assert.ok(gap(a(), b()) < 0.001);
    }
    mixer.stopAllAction();
  }
});

test('a local ripple adds sleeve keys without changing the hand, wrist, support or held object', () => {
  for (const [history, hands] of [[base, pairs], [supported, [pairs[0]]]] as const) {
    const clothing: Edit[] = [
      ...history,
      bind('p2', { role: 'sleeve' }),
      { kind: 'motion', motion: { ...defaultMotion, arm: 0.25 } },
    ];
    const grip = gripBinding(build(clothing), 'p4', hands);
    const prior = [...clothing, bind('p4', grip)];
    const before = build(prior), after = build([...prior, bind('p2', { role: 'sleeve', sleeveFollow: 1 })]);
    assert.equal(gripReview(before, 'p4')?.issue, undefined);
    assert.equal(gripReview(after, 'p4')?.issue, undefined);
    assert.deepEqual(gripKeys(after), gripKeys(before));
    const wrist = grip.grip![0].wrist;
    const a = samplePoint(after, 'p2', wrist), b = samplePoint(after, 'p5', wrist);
    assert.notDeepEqual(pose(before, 'p2', 562), pose(after, 'p2', 562));
    for (const t of [0, 562, 1120, 1450, 2240, 3200]) {
      assert.ok(gap(a(t), b(t)) < 0.001);
      for (const id of ['p3', 'p4', 'p5', 'p6', 'p7'])
        assert.deepEqual(pose(after, id, t), pose(before, id, t));
    }
  }
});

test('a short planted forearm uses the motion of the whole limb without whipping the fingertips', () => {
  const art = {
    ...page,
    layers: page.layers.map((p) => {
      if (p.id === 'p4') return layer('p4', 'ledge', 56, 134, 7, 17);
      if (p.id === 'p5') return layer('p5', 'forearm', 41, 116, 90, 25);
      return p;
    }),
  };
  const free = build(supported, art);
  const grip = gripBinding(free, 'p4', [pairs[0]]);
  const held = build([...supported, bind('p4', grip)], art);
  const { hand, cuff, contact, wrist } = grip.grip![0];
  const anchor = samplePoint(held, hand, contact);
  const a = samplePoint(held, hand, wrist),
    b = samplePoint(held, cuff, wrist);
  const rest = pose(free, hand, 0);
  let planted = 0,
    released = 0;
  for (let t = 0; t <= 3200; t += 20) {
    assert.ok(gap(anchor(t), contact) < 0.001);
    assert.ok(gap(a(t), b(t)) < 0.001);
    const after = pose(held, hand, t),
      before = pose(free, hand, t);
    for (let i = 0; i < rest.length; i += 2) {
      planted = Math.max(planted, gap(rest.subarray(i), after.subarray(i)));
      released = Math.max(released, gap(rest.subarray(i), before.subarray(i)));
    }
  }
  assert.ok(planted > 0 && planted < released, `hand travel ${planted} px, free ${released} px`);
});

test('a resting palm pivots at its support while its wrist, cuff and bracelet keep moving', () => {
  const free = build(supported);
  const support = gripBinding(free, 'p4', [pairs[0]]);
  const held = build([...supported, bind('p4', support)]);
  const review = gripReview(held, 'p4')!;
  assert.equal(review.issue, undefined);
  assert.ok(review.separationPx < 0.001);
  assert.ok(review.travel[0].before > 1);
  assert.ok(review.travel[0].after < 0.001);
  const { hand, cuff, wrist, contact } = support.grip![0];
  const palm = samplePoint(held, hand, contact),
    end = samplePoint(held, hand, wrist),
    sleeve = samplePoint(held, cuff, wrist);
  const radius = gap(pose(held, 'p7', 0), contact);
  for (let t = 0; t <= 3200; t += 20) {
    assert.ok(gap(palm(t), contact) < 0.001);
    assert.ok(gap(sleeve(t), end(t)) < 0.001);
    assert.ok(Math.abs(gap(end(t), contact) - gap(wrist, contact)) < 0.001);
    assert.ok(Math.abs(gap(pose(held, 'p7', t), contact) - radius) < 0.001);
    assert.deepEqual(pose(held, 'p4', t), pose(free, 'p4', 0));
    assert.deepEqual(pose(held, 'p6', t), pose(free, 'p6', t));
  }
  assert.ok(gap(end(0), end(1460)) > 0.1);
  assert.deepEqual(pose(held, hand, 3200), pose(free, hand, 0));
});

test('cross-camera side choices drive the intended wrist and keep a held object attached', () => {
  const inverted = [
    bind('p2', { role: 'arm', side: 'left' }),
    bind('p3', { role: 'arm', side: 'right' }),
    bind('p5', { role: 'arm', follow: 'p2', side: 'left' }),
    bind('p6', { role: 'arm', follow: 'p3', side: 'right' }),
    { kind: 'motion' as const, motion: { ...defaultMotion, arm: 0, turn: 0, rightInward: 0.08 } },
  ];
  const free = build([...base, ...inverted]);
  assert.deepEqual(pose(free, 'p5', 0), pose(free, 'p5', 1460));
  assert.notDeepEqual(pose(free, 'p6', 0), pose(free, 'p6', 1460));
  const grip = gripBinding(free, 'p4', pairs);
  const held = build([...base, ...inverted, bind('p4', grip)]);
  for (const { hand, cuff, contact, wrist } of grip.grip!) {
    const palm = samplePoint(held, hand, contact),
      prop = samplePoint(held, 'p4', contact);
    const anchor = samplePoint(held, cuff, wrist),
      end = samplePoint(held, hand, wrist);
    for (const t of [0, 807, 1460, 2200, 3200]) {
      assert.ok(gap(palm(t), prop(t)) < 0.001);
      assert.ok(gap(anchor(t), end(t)) < 0.001);
    }
  }
});

test('both hands and the attached bracelet stay on the rigid object while each arm still drives it', () => {
  const held = build(active);
  assert.equal(settings.follow, undefined);
  assert.ok(!held.issues.some((s) => s.includes('未绑定')));
  const review = gripReview(held, 'p4')!;
  assert.equal(review.issue, undefined);
  assert.ok(review.correctionPx > 0);
  assert.ok(review.travel.every((u) => u.after > 0));
  const pins = settings.grip!.flatMap(({ hand, cuff, wrist, contact }) => [
    [samplePoint(held, hand, wrist), samplePoint(held, cuff, wrist)],
    [samplePoint(held, hand, contact), samplePoint(held, 'p4', contact)],
  ]);
  const rest = pose(held, 'p4', 0);
  const brace = gap(rest, pose(held, 'p7', 0));
  for (let t = 0; t <= 3200; t += 40) {
    const now = pose(held, 'p4', t);
    for (let i = 2; i < now.length; i += 2)
      assert.ok(Math.abs(gap(now, now.subarray(i)) - gap(rest, rest.subarray(i))) < 0.001);
    for (const [x, y] of pins) assert.ok(gap(x(t), y(t)) < 0.001);
    assert.ok(Math.abs(gap(now, pose(held, 'p7', t)) - brace) < 0.001);
    assert.deepEqual(pose(held, 'p1', t), pose(original, 'p1', t));
  }
  assert.deepEqual(pose(held, 'p4', 3200), rest);
  for (const id of ['p2', 'p3']) {
    const changed = build([...active, bind(id, { role: 'arm', gain: 1.3 })]);
    assert.ok(gap(pose(changed, 'p4', 1460), pose(held, 'p4', 1460)) > 0.1);
  }
});

test('rescaling a posed layer for a review cannot change the retained pose', () => {
  const w = build(active);
  const samePose = sample(defaultMotion, 1460);
  for (const p of w.parts.filter((q) => q.joint.held)) {
    const xy = () => poseMesh(p.mesh, p.layer, p.joint, samePose, 0);
    const rendered = xy(),
      original = rendered.slice();
    rendered.fill(0);
    assert.deepEqual(xy(), original);
  }
});

test('a wrist crossing a soft sleeve seam keeps its contact and the sewn shoulder follows the body', () => {
  const sewn: Edit[] = [
    ...base,
    bind('p2', { role: 'sleeve' }),
    { kind: 'motion', motion: { ...defaultMotion, arm: 0.25 } },
  ];
  const free = build(sewn);
  const grip = gripBinding(free, 'p4', pairs);
  const cuff = part(free, 'p2');
  const site = surfaceAnchor(cuff, grip.grip![0].wrist);
  const seam = cuff.joint.seam!;
  assert.ok(site.chosen.some((i) => seam[i] > 0 && seam[i] < 1));
  const held = build([...sewn, bind('p4', grip)]);
  const check = gripReview(held, 'p4')!;
  assert.equal(check.issue, undefined);
  assert.ok(check.separationPx < 0.001);
  const pinned = Array.from(seam.keys()).filter((i) => seam[i] === 1);
  assert.ok(pinned.length);
  for (const t of [0, 650, 1460, 2200, 3200]) {
    const a = pose(held, 'p2', t),
      b = pose(free, 'p2', t);
    for (const i of pinned) assert.deepEqual(a.subarray(i * 2, i * 2 + 2), b.subarray(i * 2, i * 2 + 2));
  }
  // At full lift the wrist crosses the sewn edge. Refuse the fold rather
  // than moving the locked seam or reducing the artist's curve.
  const raised = { ...defaultMotion, arm: 1 };
  const conflict = build([...sewn, bind('p4', grip), { kind: 'motion', motion: raised }]);
  assert.match(gripReview(conflict, 'p4')!.issue!, /翻折/);
  assert.ok(conflict.issues.some((message) => message.includes('翻折')));
  assert.deepEqual(conflict.structure.motion, raised);
});

test('hand contacts use drawing order after an occluder moves, keeping the authoring basis in source order', () => {
  const cover = layer('p8', 'backdrop', 10, 95, 160, 70);
  const art = { ...page, layers: [...page.layers, cover] };
  const behind: Edit = { kind: 'stack', layer: 'p8', inFrontOf: 'p0' };
  const moves = [...active, bind('p8', { role: 'stationary' }), behind];
  const posed = build(moves, art);
  assert.equal(gripReview(posed, 'p4')?.issue, undefined);
  assert.ok(gripReview(posed, 'p4'));
  assert.deepEqual(
    posed.basis.layers.map((p) => p.id),
    art.layers.map((p) => p.id),
  );
  const expected = build(active);
  for (const ms of [0, 890, 1460, 2200, 3200]) {
    for (const id of ['p4', 'p5', 'p6']) assert.deepEqual(pose(posed, id, ms), pose(expected, id, ms));
  }
  const hidden = build([...moves, { kind: 'stack', layer: 'p8', inFrontOf: 'p7' }], art);
  assert.match(gripReview(hidden, 'p4')!.issue!, /搭接/);
});

test('shared masks do not authorize unrelated, hidden, repeated or cyclic drivers', () => {
  assert.throws(() => gripBinding(original, 'p4', [pairs[0]]));
  assert.throws(() => gripBinding(original, 'p4', [pairs[0], pairs[0]]));
  assert.throws(() => gripBinding(original, 'p4', [pairs[0], { hand: 'p6', cuff: 'p2' }]));
  assert.throws(() => build([...active, bind('p4', { ...settings, follow: 'p5' })]), /同时跟随/);
  assert.throws(() => build([...active, bind('p3', { role: 'arm', follow: 'p6' })]));
  assert.throws(() => build([...active, bind('p5', { role: 'fixed', follow: 'p3' })]));
  const covered = { ...page, layers: [...page.layers, layer('p8', 'hair', 10, 95, 160, 70)] };
  assert.throws(() => gripBinding(build(base, covered), 'p4', pairs), /搭接/);
  const changed = { ...page, layers: page.layers.map((p) => (p.id === 'p6' ? { ...p, y: 70 } : p)) };
  assert.match(gripReview(build(active, changed), 'p4')!.issue!, /搭接/);
});

test('reopening and undoing a hold restores the recorded follow and does not alter the source', async () => {
  const work = await start(new Uint8Array([1, 2, 3]), 'two hands', 'psd');
  const initial = build([]);
  const doc = active.reduce((d, act) => edit(d, act), work.doc);
  const saved = await unpack(pack({ ...work, basis: initial.basis, doc }));
  function buildDoc(d: typeof doc) {
    return buildFigure(page, structure(page, d.past, matchBasis(page, saved.basis)), saved.basis);
  }
  const loaded = buildDoc(saved.doc);
  const released = releaseGrip({ doc: saved.doc, figure: loaded, original: initial } as Active, 'p4');
  assert.deepEqual(released, original.structure.bindings.get('p4'));
  const dropped = buildDoc(edit(saved.doc, bind('p4', released)));
  const undone = buildDoc(edit(saved.doc, 'undo'));
  const redone = buildDoc(edit(edit(saved.doc, 'undo'), 'redo'));
  for (const t of [0, 650, 1460, 2440, 3200]) {
    for (const id of ['p2', 'p3', 'p4', 'p5', 'p6', 'p7']) {
      assert.deepEqual(pose(dropped, id, t), pose(original, id, t));
      assert.deepEqual(pose(undone, id, t), pose(original, id, t));
      assert.deepEqual(pose(redone, id, t), pose(loaded, id, t));
    }
  }
  assert.deepEqual(saved.bytes, work.bytes);
  assert.deepEqual(loaded.structure.motion, defaultMotion);
});

test('a support reopens with the original anchors and releases back to an independent stationary layer', async () => {
  const free = build(supported);
  const support = gripBinding(free, 'p4', [pairs[0]]);
  const work = await start(new Uint8Array([4, 5, 6]), 'resting hand', 'psd');
  const initial = build([]);
  const doc = [...supported, bind('p4', support)].reduce((d, op) => edit(d, op), work.doc);
  const saved = await unpack(pack({ ...work, basis: initial.basis, doc }));
  const read = (d: typeof doc) =>
    buildFigure(page, structure(page, d.past, matchBasis(page, saved.basis)), saved.basis);
  const held = read(saved.doc);
  assert.equal(gripReview(held, 'p4')?.issue, undefined);
  assert.deepEqual(held.structure.bindings.get('p4'), support);
  const restored = releaseGrip({ doc: saved.doc, figure: held, original: initial } as Active, 'p4');
  assert.deepEqual(restored, { role: 'stationary' });
  const released = read(edit(saved.doc, bind('p4', restored)));
  const undone = edit(saved.doc, 'undo');
  const back = read(undone);
  const again = read(edit(undone, 'redo'));
  for (const id of ['p2', 'p4', 'p5', 'p7'])
    for (const ms of [0, 721, 1460, 2270, 3200]) {
      assert.deepEqual(pose(released, id, ms), pose(free, id, ms));
      assert.deepEqual(pose(back, id, ms), pose(free, id, ms));
      assert.deepEqual(pose(again, id, ms), pose(held, id, ms));
    }
});

test('a redraw invalidating an exact wrist point cannot silently choose another point or deliver', async () => {
  const revised = structuredClone(settings);
  revised.grip![0].wrist = [71.5, 121.5];
  const bad = build([...base, bind('p4', revised)]);
  assert.match(gripReview(bad, 'p4')!.issue!, /搭接/);
  assert.ok(bad.issues.some((v) => v.includes('搭接')));
  await assert.rejects(exportGLB(bad), /搭接/);
});

test('fabric motion changes a free fold without pulling the gripping hand, item or bracelet', () => {
  const motion = { ...defaultMotion, arm: 0.25 };
  for (const [history, hands] of [
    [base, pairs],
    [supported, [pairs[0]]],
  ] as const) {
    const clothing: Edit[] = [...history, bind('p2', { role: 'sleeve' }), { kind: 'motion', motion }];
    const grip = gripBinding(build(clothing), 'p4', hands);
    const original = [...clothing, bind('p4', grip)];
    const before = build(original);
    const delayed = build([...original, bind('p2', { role: 'sleeve', swayDelayMs: 170 })]);
    assert.equal(gripReview(delayed, 'p4')?.issue, undefined);
    assert.ok(gripReview(delayed, 'p4')!.separationPx < 0.001);
    assert.notDeepEqual(pose(before, 'p2', 720), pose(delayed, 'p2', 720));
    const edited = build([...original, { kind: 'motion', motion: { ...motion, clothFlow: 0 } }]);
    assert.equal(gripReview(before, 'p4')?.issue, undefined);
    assert.equal(gripReview(edited, 'p4')?.issue, undefined);
    assert.ok(gripReview(edited, 'p4')!.separationPx < 0.001);
    assert.notDeepEqual(pose(before, 'p2', 720), pose(edited, 'p2', 720));
    for (const t of [0, 720, 1460, 2200, 3200])
      for (const id of ['p1', 'p3', 'p4', 'p5', 'p7']) {
        assert.deepEqual(pose(edited, id, t), pose(before, id, t), id + ' at ' + t);
        assert.deepEqual(pose(delayed, id, t), pose(before, id, t), id + ' delayed at ' + t);
      }
  }
});
