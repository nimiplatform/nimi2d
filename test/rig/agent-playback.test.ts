import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { deliveryPlayback, measureMotion } from '../../src/rig/agent/playback';
import type { Figure } from '../../src/rig/stage';

function motion(values: number[], name = 'Listening', end = 3.2) {
  const group = new THREE.Group();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], 3),
  );
  geometry.setIndex([0, 1, 2, 1, 2, 3]);
  geometry.morphTargetsRelative = true;
  geometry.morphAttributes.position = [
    new THREE.Float32BufferAttribute([0, 0, 0, 0.06, -0.08, 0, 0, 0, 0, 0, 0, 0], 3),
  ];
  const part = new THREE.Mesh(geometry);
  part.name = 'p1';
  group.add(part);
  const track = new THREE.NumberKeyframeTrack(
    'p1.morphTargetInfluences',
    [0, 1.028, 1.029, 1.03, end],
    values,
  );
  const clip = new THREE.AnimationClip(name, -1, [track]);
  return { clip, part, group, measure: () => measureMotion(group, clip, [part], 1000) };
}

test('measures a one millisecond movement from delivered morph keys between the visual frames', () => {
  const { measure, part } = motion([0, 0, 1, 0, 0]);
  const { maxTravelPx, returnErrorPx, seek, bounds } = measure();
  assert.ok(Math.abs(maxTravelPx - 50) < 0.001);
  assert.equal(returnErrorPx, 0);
  assert.ok(bounds[0].max.x > 1.05);
  // Revisit a middle frame after playing through the endpoint.
  seek(1.029);
  assert.ok(part.getVertexPosition(1, new THREE.Vector3()).x > 1.05);
  seek(3.2);
  assert.ok(Math.abs(part.getVertexPosition(1, new THREE.Vector3()).x - 1) < 1e-6);
});

test('a gesture with no vertex movement or a different ending pose cannot pass playback', () => {
  assert.throws(motion([0, 0, 0, 0, 0]).measure, /位移/);
  assert.throws(motion([0, 0, 1, 0, 0.1]).measure, /回到开始/);
  const inert = motion([0, 0, 1, 0, 0]);
  inert.part.geometry.morphAttributes.position[0].array.fill(0);
  assert.throws(inert.measure, /位移/);
  const unused = motion([0, 0, 1, 0, 0]);
  unused.part.geometry.setIndex([0, 2, 3]);
  assert.throws(unused.measure, /位移/);
});

test('requires the listening clip, full duration and one correctly bound track per layer', () => {
  const keys = [0, 0, 1, 0, 0];
  assert.throws(motion(keys, 'Other').measure, /倾听动画/);
  assert.throws(motion(keys, 'Listening', 2).measure, /倾听动画/);
  const missing = motion(keys);
  missing.clip.tracks = [];
  assert.throws(missing.measure, /数量/);
  const wrong = motion(keys);
  wrong.clip.tracks[0].name = 'p0.morphTargetInfluences';
  assert.throws(wrong.measure, /轨道/);
});

test('rejects external image references before a loading attempt', async () => {
  const body = JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ byteLength: 4 }],
    nodes: [{}],
    extensionsUsed: [],
    images: [{ uri: 'external.png' }],
  });
  const json = new TextEncoder().encode(body.padEnd(Math.ceil(body.length / 4) * 4));
  const bytes = new Uint8Array(32 + json.length);
  new Uint32Array(bytes.buffer, 0, 5).set([0x46546c67, 2, bytes.length, json.length, 0x4e4f534a]);
  bytes.set(json, 20);
  new Uint32Array(bytes.buffer, 20 + json.length, 2).set([4, 0x004e4942]);
  await assert.rejects(deliveryPlayback({} as Figure, bytes), /同一个 GLB/);
});
