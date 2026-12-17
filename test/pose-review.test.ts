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
import { inspectBody, sha256 } from '../src/glb';
import { atTime, exportMotion } from '../src/motion';
import { createProject, makeSuggestion, offer, pose, preview, type Patch } from '../src/project';
import { loadModel, poseModel, reviewChanges } from '../src/stage';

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
  assert.equal(poseModel(vrm, body, hidden.proposed, 2340, 1, 0.4, false).blinkMorph, 0);
  assert.equal(poseModel(vrm, body, shown.proposed, 2340, 1, 0.4, true).blinkMorph, 1);
});
