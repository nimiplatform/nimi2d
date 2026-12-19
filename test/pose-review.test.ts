import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AnimationMixer, MathUtils, Quaternion, Vector3, type Object3D } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMExpressionMorphTargetBind } from '@pixiv/three-vrm';
import {
  createVRMAnimationClip,
  VRMAnimationLoaderPlugin,
  VRMLookAtQuaternionProxy,
} from '@pixiv/three-vrm-animation';
import { inspectBody, parseGLB, sha256 } from '../src/glb';
import { reviewSelection } from '../src/editor';
import { atTime, exportMotion, expressionAt, posturePreviewTime } from '../src/motion';
import {
  createProject,
  decide,
  edit,
  makeBlink,
  makeSuggestion,
  offer,
  pose,
  preview,
  projectSchema,
  travel,
  type Patch,
  makeExpression,
  withExpression,
  removeExpression,
  type Motion,
} from '../src/project';
import {
  loadModel,
  lockedGaze,
  poseModel,
  reviewChanges,
  expressionSupport,
  expressionReview,
} from '../src/stage';

// Node has no browser image decoder. Keep the VRM and all its geometry intact for skeletal and morph checks.
async function loadGeometry(bytes: Uint8Array<ArrayBuffer>) {
  const { self, createImageBitmap } = globalThis;
  try {
    Object.assign(globalThis, {
      self: globalThis,
      async createImageBitmap(source: Blob) {
        const header = new DataView(await source.slice(0, 24).arrayBuffer());
        assert.equal(header.getUint32(0), 0x89504e47);
        return { width: header.getUint32(16), height: header.getUint32(20), close() {} };
      },
    });
    return await loadModel(bytes);
  } finally {
    Object.assign(globalThis, { self, createImageBitmap });
  }
}

const sample = process.env.NIMI_TEST_VRM;
test(
  'a retimed pose reports the displayed eye direction on a locked candidate and after reopening',
  { skip: !sample },
  async () => {
    const bytes = new Uint8Array(readFileSync(sample!));
    const vrm = await loadGeometry(bytes),
      body = inspectBody(bytes);
    const p = createProject('Listening', await sha256(bytes)),
      initial = p.current.motion;
    const locked = edit(p, { ...initial, locked: pose(initial), enter: 325 }, 'lock then retime');
    const suggestion = makeSuggestion(p, 'Studio', 'lighter', [{ kind: 'lean', value: 5 }]);
    const comparison = preview(locked, suggestion, [0]);
    const saved = edit(locked, comparison, 'lighter');
    const reopened = projectSchema.parse(JSON.parse(JSON.stringify(saved))).current.motion;
    const eyes = (['leftEye', 'rightEye'] as const).map((name) => vrm.humanoid.getRawBoneNode(name)!);
    const center = () =>
      eyes[0].getWorldPosition(new Vector3()).lerp(eyes[1].getWorldPosition(new Vector3()), 0.5);
    poseModel(vrm, body, initial, 0, 0, 0, false);
    const target = center().add(new Vector3(0, 0, 1.2));
    const rest = eyes.map((eye) => eye.getWorldQuaternion(new Quaternion()).invert());
    for (const take of [comparison, reopened]) {
      for (const ms of [take.enter, posturePreviewTime(take), take.duration - 400, take.duration]) {
        const frame = poseModel(vrm, body, take, ms, 0, 0, false);
        assert.equal(frame.input, atTime(body, initial, ms).input);
        const expected = target.clone().sub(center());
        const hint = lockedGaze(frame);
        const deviates = ms > take.enter && ms < take.duration;
        assert.equal(hint.warning, deviates);
        for (const [i, eye] of eyes.entries()) {
          const direction = new Vector3(0, 0, 1).applyQuaternion(
            eye.getWorldQuaternion(new Quaternion()).multiply(rest[i]),
          );
          const degrees = MathUtils.radToDeg(direction.angleTo(expected));
          assert.ok(deviates ? degrees > 3 : degrees < 0.001);
          assert.ok(hint.text.includes(degrees.toFixed(2) + '°'));
        }
      }
    }
  },
);

test('review measures the blink selection against the retimed eyelids', { skip: !sample }, async () => {
  const bytes = new Uint8Array(readFileSync(sample!));
  const vrm = await loadGeometry(bytes),
    body = inspectBody(bytes);
  const p = createProject('Listening', await sha256(bytes)),
    m = p.current.motion;
  const [first, last] = m.blinks;
  const mix = { happy: 0, aa: 0, relaxSmile: false };
  const c = makeSuggestion(p, 'Studio', 'lighter', [
    { kind: 'lean', value: 5 },
    { kind: 'insert', blink: makeBlink(930) },
    { kind: 'hold', id: first.id, value: 140 },
  ]);
  const moved = { ...m, blinks: [{ ...first, start: 600 }, last] };
  const warnings = reviewChanges(vrm, body, moved, c, [0, 1, 2], mix);
  assert.equal(warnings[0], null);
  assert.match(warnings[1]!, /600 ms/);
  assert.match(warnings[2]!, /930 ms/);
  for (const i of [1, 2]) assert.equal(reviewChanges(vrm, body, moved, c, [0, i], mix)[i], null);

  // The old blink opened at 790 ms, exactly when the new one closes.
  const longer = edit(p, { ...m, blinks: [{ ...first, hold: 135 }, last] }, 'linger');
  const closer = makeSuggestion(longer, 'Studio', 'closer', [
    { kind: 'insert', blink: makeBlink(700) },
    { kind: 'hold', id: first.id, value: 30 },
  ]);
  assert.deepEqual(reviewChanges(vrm, body, longer.current.motion, closer, [0, 1], mix), [null, null]);
});

test('late blinks warn only where the proposed take loses an authored smile', { skip: !sample }, async () => {
  const bytes = new Uint8Array(readFileSync(sample!));
  const model = await loadGeometry(bytes),
    body = inspectBody(bytes);
  const original = createProject('Listening', await sha256(bytes));
  const [first, last] = original.current.motion.blinks;
  const base = edit(
    original,
    { ...original.current.motion, lean: 4, blinks: [first, { ...last, hold: 140 }] },
    'linger',
  );
  const suggestion = makeSuggestion(base, 'Studio', 'linger a little longer', [
    { kind: 'hold', id: last.id, value: 220 },
    { kind: 'lean', value: 3 },
    { kind: 'insert', blink: makeBlink(1370) },
  ]);
  const smile = {
    ...makeExpression('happy', 2300),
    preset: 'happy' as const,
    enter: 50,
    hold: 70,
    leave: 40,
    weight: 0.7,
    protect: true,
  };
  const current = withExpression(base.current.motion, smile);
  const pending = offer(edit(base, current, 'smile'), suggestion);
  const overlay = { happy: 0, aa: 0, relaxSmile: false };
  const review = (m: Motion, selected: number[]) => reviewChanges(model, body, m, suggestion, selected, overlay);
  const visible = (m: Motion) => poseModel(model, body, m, 2420, 0, 0, false).happyMorph;
  assert.ok(visible(current) > 0);
  assert.equal(visible(preview(pending, suggestion, [0, 1, 2])), 0);
  const [warning, lean, insert] = review(current, [0, 1, 2]);
  assert.match(warning!, /2300 ms.*笑容/);
  assert.equal(lean, null);
  assert.equal(insert, null);
  assert.deepEqual(review(current, [1, 2]), [warning, null, null]);
  const safe = decide(pending, suggestion.id, [1, 2], false);
  const reopened = projectSchema.parse(JSON.parse(JSON.stringify(safe)));
  assert.equal(reopened.current.motion.lean, 3);
  assert.equal(visible(reopened.current.motion), visible(current));
  assert.deepEqual(travel(reopened, 'past').current.motion, current);
  const deliberate = decide(pending, suggestion.id, [0], true);
  assert.equal(visible(deliberate.current.motion), 0);
  const restore = makeSuggestion(deliberate, 'Studio', 'restore the smile', [
    { kind: 'hold', id: last.id, value: 140 },
    { kind: 'lean', value: 3 },
  ]);
  assert.deepEqual(reviewChanges(model, body, deliberate.current.motion, restore, [0, 1], overlay), [null, null]);
  assert.equal(reviewChanges(model, body, deliberate.current.motion, restore, [], overlay)[0], null);

  const another = withExpression(current, {
    ...smile,
    id: crypto.randomUUID(),
    start: 1460,
    enter: 12,
    hold: 21,
    leave: 20,
  });
  const both = review(another, [0, 1, 2]);
  assert.equal(both[0], warning);
  assert.equal(both[1], null);
  assert.match(both[2]!, /1460 ms.*笑容/);
  assert.deepEqual(review(another, [1]), both);

  // The start, midpoint and end of this long hold all land on closed
  // eyelids. The smile still contributes between those blinks.
  const sustained = withExpression(original.current.motion, { ...smile, start: 510, hold: 1740 });
  const middle = makeSuggestion(original, 'Studio', 'another blink', [
    { kind: 'insert', blink: makeBlink(1310) },
  ]);
  assert.deepEqual(reviewChanges(model, body, sustained, middle, [0], overlay), [null]);
});

test('gaze compensation must not silently displace a newer head pose', { skip: !sample }, async () => {
  const bytes = new Uint8Array(readFileSync(sample!));
  const model = await loadGeometry(bytes),
    body = inspectBody(bytes);
  const original = createProject('Listening', await sha256(bytes));
  const base = { ...original.current.motion, lean: 4 };
  const overlay = { happy: 0, aa: 0, relaxSmile: false };
  const review = (before: Motion, current: Motion, lean: number, selected = [0, 2]) => {
    const proposal = makeSuggestion(edit(original, before, 'start'), 'Studio', 'lean and nod', [
      { kind: 'lean', value: lean },
      { kind: 'nod', value: -2 },
      { kind: 'hold', id: before.blinks[0].id, value: 140 },
    ]);
    return reviewChanges(model, body, current, proposal, selected, overlay);
  };
  const nod = { ...base, nod: 4 };
  assert.equal(atTime(body, nod, nod.enter).head, 4);
  assert.ok(atTime(body, { ...nod, lean: 10 }, nod.enter).head < 0);
  const changed = review(base, nod, 10);
  assert.match(changed[0]!, /注视.*抬头/);
  assert.match(changed[1]!, /你已更改/);
  assert.equal(changed[2], null);
  assert.equal(review(base, nod, 10, [2])[0], changed[0]);
  assert.equal(review(base, nod, 10, [0, 1])[0], null);
  assert.equal(review(base, nod, 5)[0], null);
  assert.equal(review(base, base, 10)[0], null);
  assert.match(review(nod, base, 10)[0]!, /抬头/);
  assert.match(review(base, { ...base, targetCm: 8 }, 10)[0]!, /注视/);
  assert.equal(review(original.current.motion, { ...nod, lean: 10 }, 5)[0], null);
  const raised = { ...original.current.motion, nod: -14, targetCm: -20 };
  assert.match(review(original.current.motion, raised, 3)[0]!, /注视/);
  assert.match(review(base, { ...nod, locked: pose(nod) }, 10)[0]!, /锁定/);

  // The nod was feasible when requested. After the target moves, removing
  // the warned nod leaves the lean alone competing with the new gaze.
  const lifted = { ...base, targetCm: 8 };
  const evaluate = (ids: number[]) => review(base, lifted, 10, ids);
  const initial = reviewSelection([0, 1, 2], [], evaluate);
  assert.deepEqual(initial.kept, [2]);
  assert.match(initial.warnings[0]!, /前倾/);
  assert.match(initial.warnings[1]!, /注视/);
  const explicit = reviewSelection([0, 2], initial.warnings, evaluate);
  assert.deepEqual(explicit.kept, [0, 2]);
  assert.equal(explicit.warnings[0], initial.warnings[0]);
});

test('initial review measures reachable head pose and actual eyelid contribution', { skip: !sample }, async () => {
  const bytes = new Uint8Array(readFileSync(sample!));
  const body = inspectBody(bytes);
  const project = createProject('Listening', await sha256(bytes));
  const motion = project.current.motion;
  const vrm = await loadGeometry(bytes);
  const overlay = { happy: 0, aa: 0, relaxSmile: false };
  function submit(changes: Patch[], mix = overlay) {
    const candidate = makeSuggestion(project, 'AI', 'adjust', changes);
    const all = changes.map((_, i) => i);
    const warnings = reviewChanges(vrm, body, motion, candidate, all, mix);
    const result = offer(project, candidate, {
      initialRevision: 1,
      untouched: true,
      validated: !warnings.some(Boolean),
    });
    return { candidate, result, warnings, proposed: preview(project, candidate, all) };
  }

  const lighter = { kind: 'lean', value: 3 } as const;
  const nod = { kind: 'nod', value: 5 } as const;
  const possible = submit([lighter, nod]);
  assert.equal(possible.result.current.motion.nod, 5);
  assert.equal(possible.result.current.motion.lean, 3);
  assert.equal(submit([{ kind: 'lean', value: 25 }]).result.current.motion.lean, 25);
  // Deselecting the lighter lean makes the same nod infeasible.
  const partial = reviewChanges(vrm, body, motion, possible.candidate, [1], overlay);
  assert.match(partial[1]!, /抬头/);
  const locked = { ...motion, locked: pose(motion) };
  assert.match(reviewChanges(vrm, body, locked, possible.candidate, [0], overlay)[0]!, /锁定/);
  const blocked = submit([nod]);
  assert.equal(blocked.result.current, project.current);
  assert.equal(blocked.result.candidates.length, 1);
  assert.match(blocked.warnings[0]!, /注视/);
  const limit = atTime(body, motion, motion.enter);
  for (const nod of [5, 15]) {
    const constrained = atTime(body, { ...motion, nod }, motion.enter);
    assert.ok(Math.abs(constrained.head - limit.head) < 1e-5);
    assert.ok(Math.abs(constrained.error) < 1e-5);
  }

  poseModel(vrm, body, motion, 0, 0, 0, false);
  const raw = (name: 'leftEye' | 'rightEye' | 'spine' | 'head') => vrm.humanoid.getRawBoneNode(name)!;
  const eyes = [raw('leftEye'), raw('rightEye')];
  const center = () => eyes[0].getWorldPosition(new Vector3()).lerp(eyes[1].getWorldPosition(new Vector3()), 0.5);
  const target = center().add(new Vector3(0, 0, 1.2));
  const orientation = (bone: Object3D) => bone.getWorldQuaternion(new Quaternion()).normalize();
  const rest = [...eyes, raw('head'), raw('spine')].map((bone) => orientation(bone).invert());
  const pitch = (v: Vector3) => MathUtils.radToDeg(Math.atan2(-v.y, v.z));
  function verifyBones() {
    const [left, right, head, spine] = [...eyes, raw('head'), raw('spine')].map((bone, i) =>
      new Vector3(0, 0, 1).applyQuaternion(orientation(bone).multiply(rest[i])),
    );
    const expected = target.clone().sub(center());
    for (const eye of [left, right]) assert.ok(MathUtils.radToDeg(eye.angleTo(expected)) < 0.001);
    assert.ok(Math.abs(pitch(head) - pitch(spine) - limit.head) < 0.001);
  }
  poseModel(vrm, body, blocked.proposed, 1000, 0, 0, false);
  verifyBones();
  const vrma = exportMotion(body, project.bodySha256, blocked.proposed);
  const loader = new GLTFLoader().register((p) => new VRMAnimationLoaderPlugin(p));
  const gltf = await loader.parseAsync(vrma.buffer, '');
  const proxy = new VRMLookAtQuaternionProxy(vrm.lookAt!);
  proxy.name = 'Observer';
  vrm.scene.add(proxy);
  poseModel(vrm, body, motion, 0, 0, 0, false);
  const mixer = new AnimationMixer(vrm.scene);
  mixer.clipAction(createVRMAnimationClip(gltf.userData.vrmAnimations[0], vrm)).play();
  mixer.setTime(1);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);
  verifyBones();
  mixer.stopAllAction();

  const hold: Patch = { kind: 'hold', id: motion.blinks[1].id, value: 140 };
  const smile = { happy: 1, aa: 0.4, relaxSmile: false };
  const protectedSmile = { ...smile, relaxSmile: true };
  const manager = vrm.expressionManager!;
  const binds = manager.getExpression('blink')!.binds.filter((b) => b instanceof VRMExpressionMorphTargetBind);
  const read = () => [
    manager.getValue('happy'),
    manager.getValue('aa'),
    manager.getValue('blink'),
    ...binds.flatMap((b) => b.primitives.map((mesh) => mesh.morphTargetInfluences![b.index])),
  ];
  poseModel(vrm, body, motion, 2340, 0.3, 0.1, false);
  const before = read();
  const hidden = submit([hold], smile);
  assert.match(hidden.warnings[0]!, /眨眼/);
  assert.equal(hidden.result.current, project.current);
  const shown = submit([hold], protectedSmile);
  assert.equal(shown.result.current.motion.blinks[1].hold, 140);
  assert.deepEqual(read(), before);
  const unprotected = poseModel(vrm, body, hidden.proposed, 2340, 1, 0.4, false);
  assert.equal(unprotected.blinkMorph, body.preset!.happy.overrideBlink === 'blend' ? 0 : 1);
  assert.equal(poseModel(vrm, body, shown.proposed, 2340, 1, 0.4, true).blinkMorph, 1);
});

test(
  'VRMA keeps real smile, mouth and eyelid displacement synchronized with authored compensation and ignores temporary overlays',
  { skip: !sample },
  async () => {
    const bytes = new Uint8Array(readFileSync(sample!)),
      body = inspectBody(bytes),
      hash = await sha256(bytes),
      model = await loadGeometry(bytes);
    const support = expressionSupport(model);
    assert.deepEqual(support, { happy: true, aa: true });
    const baseline = createProject('test', hash).current.motion;
    const m = { ...baseline, lean: 5, blinks: [baseline.blinks[0], { ...baseline.blinks[1], hold: 140 }] };
    const smile = { ...makeExpression('happy', 740), enter: 200, hold: 1750, leave: 280, weight: 0.6 };
    const mouth = { ...makeExpression('aa', 1150), enter: 150, hold: 1200, leave: 150, weight: 0.5 };
    const mixed = withExpression(withExpression(m, smile), mouth);
    const protectedMotion = withExpression(mixed, { ...smile, preset: 'happy', protect: true });
    const initial = exportMotion(body, hash, m);
    const noTracks = removeExpression(removeExpression(mixed, mouth.id), smile.id);
    assert.deepEqual(exportMotion(body, hash, noTracks, support), initial);
    assert.deepEqual(exportMotion(body, hash, { ...m, expressions: [] }, support), initial);
    const loader = new GLTFLoader().register((parser) => new VRMAnimationLoaderPlugin(parser));
    const proxy = new VRMLookAtQuaternionProxy(model.lookAt!);
    proxy.name = 'LookAtObserver';
    model.scene.add(proxy);
    const manager = model.expressionManager!;
    const read = () =>
      ['happy', 'aa', 'blink'].map((k) => {
        const bind = manager.getExpression(k)!.binds.find((b) => b instanceof VRMExpressionMorphTargetBind)!;
        let amount = 0,
          delta = 0;
        for (const mesh of bind.primitives) {
          const weight = mesh.morphTargetInfluences![bind.index];
          const positions = mesh.geometry.morphAttributes.position?.[bind.index];
          assert.ok(positions);
          for (let i = 0; i < positions.count; i++) {
            const distance = Math.hypot(positions.getX(i), positions.getY(i), positions.getZ(i));
            if (distance > 0) amount = Math.max(amount, weight);
            delta = Math.max(delta, distance * weight);
          }
        }
        return { amount, delta };
      });
    const trial = async (motion: Motion) => {
      const output = exportMotion(body, hash, motion, support);
      const doc = parseGLB(output) as {
        extensions: {
          VRMC_vrm_animation: {
            humanoid: { humanBones: Record<string, unknown> };
            expressions: { preset: Record<string, unknown> };
          };
        };
        animations: { samplers: { interpolation: string }[] }[];
      };
      const ext = doc.extensions.VRMC_vrm_animation;
      assert.deepEqual(Object.keys(ext.expressions.preset), ['blink', 'happy', 'aa']);
      assert.ok(!ext.humanoid.humanBones.leftEye && !ext.humanoid.humanBones.rightEye);
      assert.ok(doc.animations[0].samplers.every((s) => s.interpolation === 'LINEAR'));
      const gltf = await loader.parseAsync(output.buffer, '');
      const clip = createVRMAnimationClip(gltf.userData.vrmAnimations[0], model);
      const times = [0, 738, 840, 1000, 1200, 1600, 2195, 2240, 2300, 2380, 2440, 2630, 2725, 2970, 3600];
      const expected = times.map((t) => {
        poseModel(model, body, motion, t, 0, 0, false);
        return read();
      });
      poseModel(model, body, motion, 1600, 0.92, 0.85, false);
      assert.deepEqual(exportMotion(body, hash, motion, support), output);
      poseModel(model, body, motion, 0, 0, 0, false);
      const mixer = new AnimationMixer(model.scene);
      mixer.clipAction(clip).play();
      for (const [index, t] of times.entries()) {
        mixer.setTime(t / 1000);
        model.update(0);
        for (const [k, morph] of read().entries()) {
          assert.ok(
            Math.abs(expected[index][k].amount - morph.amount) < 1e-4,
            'wrong facial strength at ' + t,
          );
          assert.ok(
            Math.abs(expected[index][k].delta - morph.delta) < 1e-5,
            'wrong facial displacement at ' + t,
          );
        }
      }
      mixer.stopAllAction();
      return expected[times.indexOf(2300)];
    };
    const [weak, full] = [await trial(mixed), await trial(protectedMotion)];
    assert.ok(weak[0].delta > 0 && weak[1].delta > 0 && weak[2].delta > 0);
    // The Twist model reduces both weights; additive rigs keep the same
    // weights and instead move some of the same vertices a second time.
    for (const [i, rule] of [
      [1, body.preset!.happy.overrideMouth],
      [2, body.preset!.happy.overrideBlink],
    ] as const) {
      if (rule === 'blend') assert.ok(full[i].delta > weak[i].delta);
      else assert.equal(full[i].delta, weak[i].delta);
    }
    assert.ok(Math.abs(full[2].amount - 1) < 1e-6);
    assert.equal(full[0].amount, 0);
    const face = (take: Motion, preset: 'blink' | 'aa') => {
      poseModel(model, body, take, 2300, 0, 0, false);
      const points: Vector3[] = [];
      for (const bind of manager.getExpression(preset)!.binds) {
        if (!(bind instanceof VRMExpressionMorphTargetBind)) continue;
        for (const mesh of bind.primitives) {
          const attr = mesh.geometry.morphAttributes.position?.[bind.index];
          assert.ok(attr);
          for (let i = 0; i < attr.count; i++) {
            if (Math.hypot(attr.getX(i), attr.getY(i), attr.getZ(i)) > 0.0001)
              points.push(mesh.getVertexPosition(i, new Vector3()));
          }
        }
      }
      return points;
    };
    for (const target of ['blink', 'aa'] as const) {
      const withoutSmile = face(removeExpression(mixed, smile.id), target);
      const unprotected = face(mixed, target);
      const corrected = face(protectedMotion, target);
      assert.ok(unprotected.some((v, i) => v.distanceTo(withoutSmile[i]) > 0.0001));
      assert.ok(corrected.every((v, i) => v.distanceTo(withoutSmile[i]) < 0.000001));
    }
    assert.match(expressionReview(model, body, mixed), /眨眼和张口/);
    const prompt = createProject('mixed', hash, mixed);
    const change = makeSuggestion(prompt, 'AI', 'hold', [{ kind: 'hold', id: m.blinks[1].id, value: 200 }]);
    assert.match(
      reviewChanges(model, body, mixed, change, [0], { happy: 0, aa: 0, relaxSmile: false })[0]!,
      /减弱/,
    );
    assert.equal(
      reviewChanges(model, body, protectedMotion, change, [0], { happy: 0, aa: 0, relaxSmile: false })[0],
      null,
    );
    const covered = withExpression(mixed, { ...smile, weight: 1 });
    const hiddenMouth = makeSuggestion(createProject('covered', hash, covered), 'AI', 'lean', [
      { kind: 'lean', value: 5 },
    ]);
    const leanWarning = reviewChanges(model, body, covered, hiddenMouth, [0], {
      happy: 0,
      aa: 0,
      relaxSmile: false,
    })[0];
    if (body.preset!.happy.overrideMouth === 'blend') assert.match(leanWarning!, /张口/);
    else assert.equal(leanWarning, null, 'an additive smile must not block an independent lean');
    const badSmile = manager.getExpression('happy')!;
    for (const bind of [...badSmile.binds]) badSmile.deleteBind(bind);
    const badMouth = manager
      .getExpression('aa')!
      .binds.find((b) => b instanceof VRMExpressionMorphTargetBind)!;
    for (const mesh of badMouth.primitives) {
      const positions = mesh.geometry.morphAttributes.position?.[badMouth.index];
      assert.ok(positions);
      positions.array.fill(0);
    }
    const absent = expressionSupport(model);
    assert.deepEqual(absent, { happy: false, aa: false });
    assert.throws(() => exportMotion(body, hash, mixed, absent), /形变/);
    assert.match(
      reviewChanges(model, body, mixed, change, [0], { happy: 0, aa: 0, relaxSmile: false })[0]!,
      /缺少/,
    );
    assert.deepEqual(exportMotion(body, hash, m, absent), initial);
  },
);

test(
  'a blocking smile fades before the authored jaw or eyelid stroke, then returns',
  { skip: !sample },
  async () => {
    const bytes = new Uint8Array(readFileSync(sample!)),
      body = inspectBody(bytes);
    body.preset!.happy.overrideBlink = 'block';
    body.preset!.happy.overrideMouth = 'block';
    const s = {
      ...makeExpression('happy', 20),
      preset: 'happy' as const,
      protect: true,
      weight: 1,
      hold: 3000,
    };
    const a = makeExpression('aa', 1100);
    const m = withExpression(withExpression(createProject('test', 'a'.repeat(64)).current.motion, s), a);
    for (const t of [440, 480, 530, 710, 1100, 1200, 1600, 1700])
      assert.equal(expressionAt(body, m, t).happy, 0);
    assert.equal(expressionAt(body, m, 410).happy, 0.5);
    assert.equal(expressionAt(body, m, 2040).happy, 1);
  },
);

test(
  'three simultaneous transitions bake the compensated smile with the same shape as the stage',
  { skip: !sample },
  async () => {
    const bytes = new Uint8Array(readFileSync(sample!)),
      body = inspectBody(bytes),
      hash = await sha256(bytes);
    const vrm = await loadGeometry(bytes);
    const smile = {
      ...makeExpression('happy', 2050),
      preset: 'happy' as const,
      weight: 0.8,
      enter: 350,
      protect: true,
    };
    const mouth = { ...makeExpression('aa', 2110), weight: 0.7, enter: 310 };
    const m = withExpression(withExpression(createProject('Overlap', hash).current.motion, smile), mouth);
    const binary = exportMotion(body, hash, m, expressionSupport(vrm));
    const loader = new GLTFLoader().register((p) => new VRMAnimationLoaderPlugin(p));
    const gltf = await loader.parseAsync(binary.buffer, '');
    const track = gltf.userData.vrmAnimations[0].expressionTracks.preset.get('happy');
    const value = track.createInterpolant();
    for (let t = 2000; t <= 3150; t++) {
      const expected = expressionAt(body, m, t).happy;
      const actual = value.evaluate(t / 1000)[0];
      assert.ok(Math.abs(actual - expected) < 0.0001, 'expression drift at ' + t);
    }
  },
);

test(
  'author protection attenuates a smile even with no VRM override, without changing unprotected clips',
  { skip: !sample },
  async () => {
    const bytes = new Uint8Array(readFileSync(sample!)),
      body = inspectBody(bytes);
    const model = await loadGeometry(bytes);
    const smile = { ...makeExpression('happy', 100), weight: 0.8, hold: 3000 };
    assert.equal(smile.preset, 'happy');
    assert.equal(smile.protect, false);
    const mouth = { ...makeExpression('aa', 350), preset: 'aa' as const, enter: 150, hold: 200 };
    const m = createProject('additive', 'b'.repeat(64)).current.motion;
    for (const declaration of ['none', undefined, 'blend']) {
      body.preset!.happy.overrideBlink = body.preset!.happy.overrideMouth = declaration;
      for (const weight of [0.01, 0.25, 0.75, 1]) {
        const mixed = withExpression(withExpression(m, smile), { ...mouth, weight });
        const protectedMotion = withExpression(mixed, { ...smile, protect: true });
        for (const t of [300, 425, 485, 560, 655, 800, 1200]) {
          const original = expressionAt(body, mixed, t),
            safe = expressionAt(body, protectedMotion, t);
          assert.equal(original.happy, smile.weight);
          assert.equal(safe.blink, original.blink);
          assert.equal(safe.aa, original.aa);
          assert.equal(safe.happy, smile.weight * (1 - original.blink) * (1 - original.aa));
        }
        assert.match(expressionReview(model, body, protectedMotion), /眨眼和张口/);
      }
    }
  },
);
