import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { measureMotion } from '../../src/rig/agent/playback';
import { compareDelivery, vertexDifferences, pixelDifferences } from '../../src/rig/agent/take-comparison';
import type { Active } from '../../src/rig/project';

function take(id: string, pulse: boolean) {
  const scene = new THREE.Group();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 0, 0, 0.5, 0, 0, 0, 0.5, 0, 1, 1, 0], 3),
  );
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 0.5, 0, 0, 0.5, 1, 1], 2));
  geometry.setIndex([0, 1, 2]);
  geometry.morphTargetsRelative = true;
  // The unpainted fourth vertex has the largest offset and must be ignored.
  geometry.morphAttributes.position = [
    new THREE.Float32BufferAttribute([0, 0, 0, 0.06, 0.08, 0, 0, 0, 0, 5, 5, 0], 3),
  ];
  const mesh = new THREE.Mesh(geometry);
  mesh.name = id;
  scene.add(mesh);
  const track = new THREE.NumberKeyframeTrack(
    id + '.morphTargetInfluences',
    pulse ? [0, 0.6, 1, 1.028, 1.029, 1.03, 3.2] : [0, 0.6, 1, 3.2],
    pulse ? [0, 0.4, 0, 0, 1, 0, 0] : [0, 0.4, 0, 0],
  );
  const clip = new THREE.AnimationClip('Listening', -1, [track]);
  return { meshes: [mesh], clip, seek: measureMotion(scene, clip, [mesh], 1000).seek };
}

test('reports an actual one-ms peak from either delivery independently of the requested frame', () => {
  const baseline = take('p0', false),
    changed = take('p0', true);
  for (const [a, b] of [
    [baseline, changed],
    [changed, baseline],
  ]) {
    const {
      layers: [layer],
    } = vertexDifferences(a, b, 1000, 1220);
    assert.equal(layer.atPx, 0);
    assert.equal(layer.peakMs, 1029);
    assert.ok(Math.abs(layer.peakPx - 50) < 0.0001);
    const mid = vertexDifferences(a, b, 1000, 1028.5).layers[0];
    assert.ok(Math.abs(mid.atPx - 25) < 0.01);
  }
});

test('matching requires a layer identity and corresponding UVs and triangles', () => {
  const one = take('p1', true),
    two = take('p1', true);
  assert.deepEqual(vertexDifferences(one, two, 1000, 0).unchanged, ['p1']);
  assert.deepEqual(vertexDifferences(one, take('p2', true), 1000, 0).unmatched, ['p1', 'p2']);
  two.meshes[0].geometry.attributes.uv.setX(0, 0.2);
  assert.deepEqual(vertexDifferences(one, two, 1000, 0).unmatched, ['p1']);
  two.meshes[0].geometry.attributes.uv.setX(0, 0);
  two.meshes[0].geometry.setIndex([0, 2, 1]);
  assert.deepEqual(vertexDifferences(one, two, 1000, 0).unmatched, ['p1']);
});

test('uses the composited pixels and locates their changed region in top-left page coordinates', () => {
  const a = new Uint8Array(4 * 4 * 4),
    b = a.slice();
  assert.equal(pixelDifferences(a, b, 4, 4).changedPixels, 0);
  // WebGL readPixels starts with the bottom row. Count each pixel once.
  b.set([4, 3, 21, 0], 4);
  b.set([1, 1, 1, 0], 60);
  const result = pixelDifferences(a, b, 4, 4);
  assert.deepEqual(result, { changedPixels: 2, maxDelta: 21, totalDelta: 22, x: 0.375, y: 0.875 });
});

test('an unrelated work or an invalid time cannot yield a comparison', async () => {
  const work = { page: { w: 100, h: 200 }, doc: { original: 'a' } } as Active;
  await assert.rejects(
    compareDelivery(work, { ...work, doc: { ...work.doc, original: 'b' } }, { at: 1220 }),
    /同一原稿/,
  );
  await assert.rejects(compareDelivery(work, work, { at: 3201 }), /时刻/);
  for (const idleAt of [12801, -1, 0.1, NaN])
    await assert.rejects(compareDelivery(work, work, { at: 0, idleAt }), /时刻/);
});
