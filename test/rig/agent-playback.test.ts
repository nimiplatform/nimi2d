import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { deliveredBlinkHold, deliveredMouthTimes, deliveryPlayback, measureMotion } from '../../src/rig/agent/playback';
import { defaultMotion, mouthReviewTime, sample } from '../../src/rig/rig';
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
  const shape = geometry.morphAttributes.position[0].array;
  return { clip, part, group, shape, measure: () => measureMotion(group, clip, [part], 1000) };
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
  inert.shape.fill(0);
  assert.throws(inert.measure, /位移/);
  const unused = motion([0, 0, 1, 0, 0]);
  unused.part.geometry.setIndex([0, 2, 3]);
  assert.throws(unused.measure, /位移/);
});

test('mouth review follows a thin frame in the delivered track between the eye samples', () => {
  const { group, part, shape } = motion([0, 1, 1, 1, 0]);
  shape.set([0, 0, 0, 0, 0, 0, 0, -1, 0, 0, -1, 0]);
  const settings = { ...defaultMotion, mouth: 0.42, closedAtRest: true as const };
  for (const transition of [613, 688]) {
    const track = new THREE.NumberKeyframeTrack(
      'p1.morphTargetInfluences',
      [0, 0.58, transition / 1000, 0.73, 0.8, 0.91, 1.3, 1.63, 1.71, 1.8, 3.2],
      [0, -0.1, 1, -0.25, -0.3, -0.3, -0.2, -0.15, -0.1, 0, 0],
    );
    const clip = new THREE.AnimationClip('Listening', -1, [track]);
    const { seek } = measureMotion(group, clip, [part], 1000);
    const times = deliveredMouthTimes(settings, clip, [part], seek)!;
    assert.deepEqual(times.slice(0, 3), [0, transition, 800]);
    assert.ok(times[3] > times[2]);
    const falling = sample(settings, times[3]).mouth;
    assert.ok(falling > 0 && falling < settings.mouth);
    assert.equal(deliveredMouthTimes({ ...settings, mouth: 0 }, clip, [part], seek), undefined);
    assert.equal(deliveredMouthTimes(settings, clip, [], seek), undefined);
    // A continuously opening surface has no interior dip. Inspect its
    // ordinary transition instead of duplicating the first or peak pose.
    track.values[2] = -0.2;
    const smooth = measureMotion(group, clip, [part], 1000);
    assert.equal(deliveredMouthTimes(settings, clip, [part], smooth.seek)?.[1], mouthReviewTime(settings));
  }
});

test('a visible blink requires the actual open-eye mesh to stay closed for the full hold', () => {
  const { group, part, shape } = motion([0, 1, 1, 1, 0]);
  shape.set([0, 0, 0, 0, 0, 0, 0, -1, 0, 0, -1, 0]);
  const figure = {
    page: { h: 1000 },
    parts: [{ layer: { id: 'p1' }, joint: { role: 'white', closed: { id: 'p2' } } }],
    structure: { motion: { ...defaultMotion } },
  } as unknown as Figure;
  const layers = [
    { id: 'p1', pixels: [12, 3, 0], mesh: part },
    { id: 'p2', pixels: [0, 2, 6], mesh: new THREE.Mesh() },
  ];
  function hold(mid = 1, end = 0.98, after = 0) {
    const track = new THREE.NumberKeyframeTrack(
      'p1.morphTargetInfluences',
      [0, 0.86, 0.907, end, end + 0.001, 3.2],
      [0, 1, mid, 1, after, 0],
    );
    const clip = new THREE.AnimationClip('Listening', -1, [track]);
    const { seek } = measureMotion(group, clip, [part], 1000);
    return deliveredBlinkHold(figure, clip, layers, seek);
  }
  assert.equal(hold(), 120);
  assert.equal(hold(0.8), null, 'reopens between the rendered frames');
  assert.equal(hold(1, 1.12), null, 'the delivered hold no longer matches the take');
  layers[1].pixels[2] = 0;
  assert.equal(hold(), null, 'a hidden lid cannot establish a visible expression');
  layers[1].pixels[2] = 6;
  figure.structure.motion.blinkMs = 49;
  assert.equal(hold(1, 0.909, 0.99999988), 49, 'the first opening can be far smaller than one pixel');
  assert.equal(hold(1, 0.909, 1), null, 'a closed extra key extends the hold');
  figure.structure.motion.blink = 0;
  assert.equal(hold(1, 0.909), null);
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
