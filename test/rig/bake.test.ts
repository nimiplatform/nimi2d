import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnimationClip, AnimationMixer, Group, Mesh, Scene, Vector3 } from 'three';
import { bakePart, bakeSurface, deliveryTracks, finishTextures, type Figure } from '../../src/rig/stage';
import { idleDuration, idlePose } from '../../src/rig/idle';
import { measureMotion } from '../../src/rig/agent/playback';
import { firstSwingAtKeys } from '../../src/rig/agent/playback';
import { parseGLB } from '../../src/glb';
import { rasterize } from '../../src/rig/seam';
import {
  motion,
  mouthReviewTime,
  mouthWeight,
  neutral,
  poseMesh,
  sample,
  skeleton,
  structure,
  triangulate,
  type Layer,
  type Page,
} from '../../src/rig/rig';

function layer(name: string, x: number, y: number, w: number, h: number): Layer {
  return { id: name, name, x, y, w, h, texture: {} as HTMLCanvasElement };
}
const page: Page = {
  w: 864,
  h: 1152,
  warnings: [],
  layers: [
    layer('face_base', 225, 100, 410, 380),
    layer('shirt', 271, 460, 322, 341),
    layer('eye_L_sclera', 474, 266, 128, 71),
    layer('eye_L_iris', 504, 276, 49, 50),
    layer('eye_L_closed', 471, 310, 134, 26),
    layer('eye_L_lashes', 471, 264, 132, 75),
    layer('mouth_closed', 393, 394, 84, 16),
    layer('mouth_open', 393, 391, 84, 47),
    layer('sleeve_L', 493, 366, 300, 575),
    layer('back_hair', 180, 60, 470, 855),
  ],
};
const settings = structure(page, []);
for (const [id, slot] of settings.bindings) settings.bindings.set(id, { ...slot, gain: 1.5 });
const rig = skeleton(page, settings);
const parts = page.layers.slice(2).map((layer) => ({
  layer,
  joint: rig.bind(layer),
  mesh: triangulate(layer, new Uint8ClampedArray(4 * layer.w * layer.h).fill(255), layer.w, layer.h),
}));
const clip = { turn: -1, gaze: -1, mouth: 1, blink: 1, blinkMs: 420, arm: 1, drag: 1, leftCorrection: -1 };

test('a resting loop has its own eyelids and breath and never takes over Listening or the speech shapes', () => {
  function read(patch = {}) {
    const scene = new Scene();
    const m = motion.parse({ ...clip, ...patch });
    const figure: Figure = {
      page, structure: { ...settings, motion: m }, parts: parts.map(p => ({ ...p, map: p.layer.texture })),
      issues: [], changed: 0, basis: { motion: m, layers: [] }, missedMasks: new Map(),
    };
    const clips = deliveryTracks(figure, scene, false);
    const root = new Group().add(...scene.children);
    const meshes = root.children as Mesh[];
    return { m, meshes, root, clips };
  }
  const quiet = read();
  assert.deepEqual(quiet.clips.map(c => c.name), ['Listening']);
  const { root, m, clips, meshes } = read({ breath: 0.85, idleBlink: true });
  assert.deepEqual(clips.map(c => c.name), ['Listening', 'Idle']);
  const original = measureMotion(quiet.root, quiet.clips[0], quiet.meshes, page.h);
  const speaking = measureMotion(root, clips[0], meshes, page.h);
  const p = new Vector3(), q = new Vector3();
  for (const ms of [0, 430, 955, 1460, 2490, 3200]) {
    original.seek(ms / 1000);
    speaking.seek(ms / 1000);
    meshes.forEach((mesh, i) => {
      for (const v of new Set(mesh.geometry.index!.array)) {
        mesh.getVertexPosition(v, p);
        quiet.meshes[i].getVertexPosition(v, q);
        assert.deepEqual(p, q);
      }
    });
  }
  speaking.stop();
  const idle = measureMotion(root, clips[1], meshes, page.h, 'Idle');
  assert.ok(idle.maxTravelPx > 1);
  assert.equal(idle.returnErrorPx, 0);
  for (const ms of [0, 450, 1750, 2342, 2382, 2440, 2516, 2540, 3800, 7460, 10830, idleDuration]) {
    idle.seek(ms / 1000);
    meshes.forEach((mesh, i) => {
      const part = parts[i];
      for (const [name, index] of Object.entries(mesh.morphTargetDictionary!)) {
        if (name === 'jawOpen') assert.equal(mesh.morphTargetInfluences![index], 0);
        if (name === 'mouthClose') assert.equal(mesh.morphTargetInfluences![index], 1);
      }
      const xy = poseMesh(part.mesh, part.layer, part.joint, idlePose(m, ms), m.leftCorrection);
      for (const v of new Set(mesh.geometry.index!.array)) {
        mesh.getVertexPosition(v, p);
        const dx = (p.x * page.h + page.w) / 2 - xy[2 * v];
        const dy = ((1 - p.y) * page.h) / 2 - xy[2 * v + 1];
        assert.ok(Math.hypot(dx, dy) < 0.2, [ms, mesh.name, v, dx, dy].join(' '));
      }
    });
  }
  idle.stop();
  assert.throws(() => read({ closedAtRest: true, idleBlink: true }), /待机/);
  assert.throws(() => measureMotion(root, clips[1], meshes, page.h), /倾听/);
  clips[1].tracks[0].values[0] = 0.4;
  assert.throws(() => measureMotion(root, clips[1], meshes, page.h, 'Idle'), /不完整/);
});

function vertices(part: (typeof parts)[number], ms: number, motion = clip) {
  return poseMesh(part.mesh, part.layer, part.joint, sample(motion, ms), motion.leftCorrection);
}
test('a local delay shifts the exported free swing without increasing its amplitude', () => {
  for (const role of ['hair', 'sleeve'] as const) {
    const original = parts.find((p) => p.joint.role === role)!;
    const id = original.layer.id;
    const report = (delay?: number, still = false) => {
      const part = {
        ...original,
        map: original.layer.texture,
        joint: { ...original.joint, swayDelayMs: delay },
      };
      const motion = still ? { ...clip, hairFlow: 0, clothFlow: 0 } : clip;
      const figure = { parts: [part], page, structure: { ...settings, motion } };
      const { mesh, track } = bakeSurface(part, figure, 0);
      const group = new Group();
      group.add(mesh);
      const animation = new AnimationClip('Listening', 3.2, [track]);
      const mixer = new AnimationMixer(group);
      mixer.clipAction(animation).play();
      const take = { meshes: [mesh], clip: animation, seek: (s: number) => mixer.setTime(s) };
      const peak = firstSwingAtKeys(figure, take, id)!;
      if (still) {
        // The gesture carries the material across the screen even when
        // the artist has switched off independent swing.
        take.seek(0);
        const from = mesh.getVertexPosition(mesh.geometry.index!.getX(0), new Vector3());
        take.seek(1.46);
        const to = mesh.getVertexPosition(mesh.geometry.index!.getX(0), new Vector3());
        assert.ok(from.distanceTo(to) * page.h / 2 > 1);
      }
      mixer.stopAllAction();
      return peak;
    };
    const base = report();
    const after = report(160);
    assert.ok(base.peakPx > 1);
    assert.ok(Math.abs(after.peakMs - base.peakMs - 160) < 40, JSON.stringify({ role, base, after }));
    assert.ok(Math.abs(after.peakPx - base.peakPx) < 0.2);
    const carried = report(160, true);
    assert.ok(carried.peakPx < 0.001, JSON.stringify({ role, carried }));
  }
});

test('hidden eye and mouth layers have zero height while retaining their horizontal footprint', () => {
  for (const [role, ms] of [
    ['white', 860],
    ['lash', 860],
    ['blink', 770],
    ['mouth', 565],
    ['lips', 860],
  ] as const) {
    const part = parts.find((p) => p.joint.role === role)!;
    const xy = vertices(part, ms);
    const xs = xy.filter((_, i) => i % 2 === 0);
    assert.ok(Math.max(...xs) - Math.min(...xs) > 0.5 * part.layer.w, role);
    assert.equal(new Set(xy.filter((_, i) => i % 2 === 1)).size, 1, role);
  }
});
test('LINEAR playback follows each part through long and short holds and limb extremes', () => {
  for (const blinkMs of [40, 420]) {
    const motion = { ...clip, blinkMs };
    for (const part of parts.filter((p) => p.joint.role !== 'iris')) {
      const times = bakePart(part, motion);
      const positions = times.map((time) => vertices(part, time, motion));
      assert.deepEqual(positions[0], positions.at(-1));
      for (const ms of [
        290, 643, 786, 807, 824, 849, 859, 860, 890, 925, 995, 1030, 1151, 1285, 1363, 1475, 1830, 2300, 2614,
      ]) {
        const j = times.findIndex((time) => time >= ms);
        const alpha = (ms - times[j - 1]) / (times[j] - times[j - 1]);
        const a = positions[j - 1],
          b = positions[j],
          actual = vertices(part, ms, motion);
        let error = 0;
        for (let k = 0; k < a.length; k += 2) {
          const dx = a[k] + (b[k] - a[k]) * alpha - actual[k];
          const dy = a[k + 1] + (b[k + 1] - a[k + 1]) * alpha - actual[k + 1];
          error = Math.max(error, Math.hypot(dx, dy));
        }
        assert.ok(error < 0.25, part.layer.name + ' at ' + ms + ' ms differs by ' + error + ' px');
      }
    }
  }
});

test('speech shapes follow assigned roles, preserve the take and restore the exact neutral pose', () => {
  const xyz = new Vector3();
  for (const role of ['mouth', 'lips', 'sleeve'] as const) {
    const part = parts.find((p) => p.joint.role === role)!;
    const layer = { ...part.layer, name: role === 'sleeve' ? 'mouth' : 'not labelled', id: 'p3' };
    const { mesh, track } = bakeSurface(
      { ...part, layer, map: layer.texture },
      { page, structure: settings },
      0,
    );
    const dictionary = mesh.morphTargetDictionary!;
    const weights = mesh.morphTargetInfluences!;
    assert.equal(mesh.geometry.morphTargetsRelative, true);
    assert.equal('jawOpen' in dictionary, role === 'mouth');
    assert.equal('mouthClose' in dictionary, role === 'lips');
    const key = role === 'mouth' ? dictionary.jawOpen : dictionary.mouthClose;
    if (role !== 'sleeve') assert.equal(weights[key], role === 'mouth' ? 0 : 1);
    function positions() {
      const xy: number[] = [];
      for (let i = 0; i < mesh.geometry.getAttribute('position').count; i++) {
        mesh.getVertexPosition(i, xyz);
        xy.push((xyz.x * page.h + page.w) / 2, ((1 - xyz.y) * page.h) / 2);
      }
      return xy;
    }
    const rest = positions();
    const group = new Group();
    group.add(mesh);
    const mixer = new AnimationMixer(group);
    mixer.clipAction(new AnimationClip('Listening', 3.2, [track])).play();
    for (const t of [0, 614, 775, 890, 1100, 1460, 1800, 2380]) {
      mixer.setTime(t / 1000);
      const authored = positions();
      const desired = poseMesh(part.mesh, layer, part.joint, sample(settings.motion, t), 0);
      assert.ok(
        authored.every((v, i) => Math.abs(v - desired[i]) < 0.2),
        role + ' at ' + t,
      );
      if (role === 'sleeve') continue;
      const amount = weights[key];
      for (const opening of [0, 0.05, 0.08, 0.15, 0.5, 1]) {
        weights[key] = mouthWeight(role, { ...neutral, mouth: opening, reduceLipOverlap: true });
        const ys = positions().filter((_, i) => i % 2 === 1);
        assert.ok(Math.abs(Math.max(...ys) - Math.min(...ys) - layer.h * weights[key]) < 2);
      }
      weights[key] = amount;
      assert.deepEqual(positions(), authored);
    }
    mixer.stopAllAction();
    assert.deepEqual(positions(), rest);
    mesh.geometry.dispose();
    mesh.material.map?.dispose();
    mesh.material.dispose();
  }
});

test('small-opening correction keeps the transition visible and cannot leak a hidden layer between baked keys', () => {
  assert.equal(mouthReviewTime(settings.motion), 627);
  const tiny = { ...clip, mouth: 0.5, reduceLipOverlap: true };
  for (const role of ['mouth', 'lips'] as const) {
    const part = parts.find((p) => p.joint.role === role)!;
    const keys = bakePart(part, tiny);
    for (let i = 1; i < keys.length; i++) {
      const t0 = keys[i - 1],
        t1 = keys[i];
      if (t1 < 565 || t0 > 1790) continue;
      const lo = mouthWeight(role, sample(tiny, t0)),
        hi = mouthWeight(role, sample(tiny, t1));
      const a = vertices(part, t0, tiny),
        b = vertices(part, t1, tiny);
      for (let ms = t0; ms <= t1; ms++) {
        const pose = sample(tiny, ms);
        const u = (ms - t0) / (t1 - t0);
        const exact = poseMesh(part.mesh, part.layer, part.joint, pose, tiny.leftCorrection);
        assert.ok(
          exact.every((v, k) => Math.abs(v - a[k] - (b[k] - a[k]) * u) < 0.2),
          role + ' at ' + ms,
        );
        if (mouthWeight(role, pose) === 0) assert.equal(lo + (hi - lo) * u, 0);
        assert.ok(mouthWeight('mouth', pose) > 0 || mouthWeight('lips', pose) > 0);
      }
    }
  }
  const opening = { ...neutral, mouth: 0.15 };
  assert.ok(mouthWeight('lips', opening) > 0.5);
  assert.equal(mouthWeight('lips', { ...opening, reduceLipOverlap: true }), 0);
  assert.equal(mouthWeight('mouth', { ...opening, reduceLipOverlap: true }), opening.mouth);
});

test('a translucent stroke is visible in the cover without masking a binding gap', () => {
  const image = { width: 1, height: 1, data: Uint8ClampedArray.of(90, 80, 70, 24) };
  const mesh = { uv: [0, 0, 1, 0, 0, 1], rest: [0, 0, 2, 0, 0, 2], triangles: [0, 1, 2] };
  const xy = new Float32Array(mesh.rest);
  const area = { x: 0, y: 0, w: 2, h: 2 };
  const samples: number[] = [];
  const paint = (i: number) => samples.push(i);
  rasterize({ mesh, xy, image }, area, 2, 2, paint);
  assert.equal(samples.length, 0);
  rasterize({ mesh, xy, image }, area, 2, 2, paint, 1);
  assert.ok(samples.includes(0));
  assert.ok(!samples.includes(3));
});
test('the independent PNG cover preserves texture indices and stable bytes across encoder completion order', () => {
  const inks = [
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWNoAgIABRkCCRR+4mwAAAAASUVORK5CYII=',
      'base64',
    ),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAFUlEQVR4AWP8BQQMUMDEgASYGJAAAI8wA+5QWsdlAAAAAElFTkSuQmCC',
      'base64',
    ),
  ];
  const data = Buffer.from([1, 3, 5, 7]);
  const pack = (order: number[]) => {
    const binary = [
      data,
      ...order.map((i) => Buffer.concat([inks[i], Buffer.alloc((4 - (inks[i].length % 4)) % 4)])),
    ];
    const bin = Buffer.concat(binary);
    let offset = 0;
    const doc = {
      asset: { version: '2.0' },
      extensionsUsed: [],
      nodes: [{}],
      buffers: [{ byteLength: bin.length }],
      textures: inks.map((_, source) => ({ source })),
      images: inks.map((_, i) => ({ bufferView: 1 + order.indexOf(i), mimeType: 'image/png' })),
      bufferViews: binary.map((block) => {
        const v = { buffer: 0, byteOffset: offset, byteLength: block.length };
        offset += block.length;
        return v;
      }),
    };
    const json = Buffer.from(JSON.stringify(doc));
    const n = Math.ceil(json.length / 4) * 4;
    const bytes = Buffer.alloc(28 + n + bin.length, 0x20);
    bytes.write('glTF');
    bytes.writeUInt32LE(2, 4);
    bytes.writeUInt32LE(bytes.length, 8);
    bytes.writeUInt32LE(n, 12);
    bytes.write('JSON', 16);
    json.copy(bytes, 20);
    bytes.writeUInt32LE(bin.length, 20 + n);
    bytes.writeUInt32LE(0x004e4942, 24 + n);
    bin.copy(bytes, 28 + n);
    return Uint8Array.from(bytes).buffer;
  };
  const cover = inks[0];
  const a = Buffer.from(finishTextures(pack([0, 1]), cover)),
    b = Buffer.from(finishTextures(pack([1, 0]), cover));
  assert.deepEqual(a, b);
  const offset = 28 + b.readUInt32LE(12);
  assert.deepEqual(b.subarray(offset, offset + 4), data);
  const doc = parseGLB(b) as {
    images: { bufferView: number }[];
    textures: { source: number }[];
    buffers: { byteLength: number }[];
    bufferViews: { byteOffset: number; byteLength: number }[];
  };
  assert.deepEqual(doc.images.at(-1), { name: 'thumbnail', mimeType: 'image/png', bufferView: 3 });
  assert.deepEqual(doc.textures, [{ source: 0 }, { source: 1 }]);
  assert.equal(doc.buffers[0].byteLength, b.length - offset);
  assert.equal(b.readUInt32LE(offset - 8), b.length - offset);
  for (const [index, image] of doc.images.entries()) {
    const view = doc.bufferViews[image.bufferView];
    const start = offset + view.byteOffset;
    assert.equal(start % 4, 0);
    assert.deepEqual(b.subarray(start, start + view.byteLength), index === 2 ? cover : inks[index]);
  }
});
