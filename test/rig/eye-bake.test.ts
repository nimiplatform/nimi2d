import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnimationClip, AnimationMixer, LoopOnce, Vector3 } from 'three';
import { defaultMotion, poseMesh, sample, structure, type Layer, type Page } from '../../src/rig/rig';
import { bakePart, bakeSurface, buildFigure, surfaceKeys } from '../../src/rig/stage';

function drawing(closed: boolean) {
  const layers: Layer[] = [];
  function add(name: string, x: number, y: number, w: number, h: number) {
    const image = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) };
    const texture = {
      width: w,
      height: h,
      getContext: () => ({ getImageData: () => image }),
    } as unknown as HTMLCanvasElement;
    layers.push({ id: 'p' + layers.length, name, x, y, w, h, texture });
  }
  // An earlier face detail makes the test sensitive to drawing order.
  add('face_detail', 130, 69, 22, 14);
  // A small eye on the far cheek needs less interpolation detail than the face.
  add('head_base', 110, 65, 180, 156);
  add('eye_L_sclera', 264, 144, 26, 10);
  add('eye_L_lash', 257, 142, 33, 4);
  add('eye_L_closed', 261, 148, 29, 4);
  add('body', 145, 202, 110, 80);
  add('mouth_closed', 170, 170, 46, 6);
  add('mouth_open', 170, 170, 46, 12);
  const page: Page = { w: 530, h: 660, layers, warnings: [] };
  const motion = {
    ...defaultMotion,
    turn: 0.8,
    ...(closed ? { closedAtRest: true as const } : {}),
    reduceLipOverlap: true,
  };
  return buildFigure(page, structure(page, [{ kind: 'motion', motion }]));
}

test('baked lids and white follow the head on return without adding blink keys to other surfaces', () => {
  for (const closed of [false, true]) {
    const figure = drawing(closed);
    const {
      page,
      parts,
      structure: { motion },
    } = figure;
    const head = bakePart(parts[1], motion);
    const shared = surfaceKeys(figure);
    assert.equal(shared.has(parts[0].layer.id), false);
    let extra = 0;
    for (const p of parts) {
      const role = p.joint.role;
      const own = bakePart(p, motion);
      const keys = shared.get(p.layer.id) ?? own;
      if (!['lash', 'blink', 'white'].includes(role)) {
        assert.deepEqual(keys, own);
        continue;
      }
      const { mesh, track } = bakeSurface(p, figure, 0, keys);
      const mixer = new AnimationMixer(mesh);
      const action = mixer.clipAction(new AnimationClip('Listening', 3.2, [track]));
      action.setLoop(LoopOnce, 1);
      action.clampWhenFinished = true;
      action.play();
      for (const ms of head) {
        mixer.setTime(ms / 1000);
        const pose = sample(motion, ms);
        const expected = poseMesh(p.mesh, p.layer, p.joint, pose, motion.leftCorrection);
        const v = new Vector3();
        for (let i = 0; i < expected.length; i += 2) {
          mesh.getVertexPosition(i / 2, v);
          const delta = Math.hypot(
            (v.x * page.h + page.w) / 2 - expected[i],
            ((1 - v.y) * page.h) / 2 - expected[i + 1],
          );
          assert.ok(delta < 0.001, role + ' differs at ' + ms + 'ms by ' + delta);
        }
      }
      extra += keys.length - own.length;
      assert.ok(own.every((t) => keys.includes(t)));
      assert.ok(keys.every((t, i) => (!i || keys[i - 1] < t) && (own.includes(t) || head.includes(t))));
      assert.equal(mesh.geometry.morphAttributes.position.length, keys.length - 2);
      mixer.stopAllAction();
      mesh.geometry.dispose();
      mesh.material.map?.dispose();
      mesh.material.dispose();
    }
    assert.ok(extra > 0);
  }
});
