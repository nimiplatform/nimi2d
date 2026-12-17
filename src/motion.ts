import { MathUtils, Vector3 } from 'three';
import type { Body } from './glb';
import { endOf, type Motion, type Pose } from './project';

const { degToRad, radToDeg, clamp } = MathUtils;
const xAxis = new Vector3(1, 0, 0);
function progress(p: Pose, duration: number, t: number) {
  const x = clamp(Math.min(t / p.enter, (duration - t) / p.leave), 0, 1);
  return x * x * (3 - 2 * x);
}

// Work in normalized VRM space. The observer stays 1.2 m in front of the eyes at rest.
function solve(body: Body, p: Pose, duration: number, t: number) {
  const eye = body.eye ?? body.head;
  const k = progress(p, duration, t);
  const spine = p.lean * k;
  const headOrigin = body.head.clone().sub(body.spine).applyAxisAngle(xAxis, degToRad(spine)).add(body.spine);
  function pitchFor(head: number) {
    const center = eye
      .clone()
      .sub(body.head)
      .applyAxisAngle(xAxis, degToRad(spine + head))
      .add(headOrigin);
    const target = radToDeg(Math.atan2(center.y - eye.y - (k * p.targetCm) / 100, 1.2 + eye.z - center.z));
    return target - spine - head;
  }
  const positive = body.lookAt?.rangeMapVerticalUp ?? { inputMaxValue: 90, outputScale: 10 };
  const negative = body.lookAt?.rangeMapVerticalDown ?? { inputMaxValue: 90, outputScale: 10 };
  const requested = p.nod * k;
  let head = requested;
  // Stay clear of the Euler singularity. Turning the head also moves the eyes, so refine
  // against the same eye limit even when the first correction went further than needed.
  let required = pitchFor(requested);
  const map = required < 0 ? negative : positive;
  const limit = map.outputScale * Math.min(1, 85 / map.inputMaxValue);
  const boundary = clamp(required, -limit, limit);
  for (let i = 0; i < 8; i++) {
    const delta = required - boundary;
    if (Math.abs(delta) < 1e-7) break;
    head += delta;
    required = pitchFor(head);
  }
  const range = required < 0 ? negative : positive;
  const input = clamp((required * range.inputMaxValue) / range.outputScale, -85, 85);
  return { spine, head, input, required, headAssist: head - requested };
}
export function atTime(body: Body, m: Motion, t: number) {
  const pose = solve(body, m, m.duration, t);
  const input = m.locked ? solve(body, m.locked, m.duration, t).input : pose.input;
  const map = (input < 0 ? body.lookAt?.rangeMapVerticalDown : body.lookAt?.rangeMapVerticalUp) ?? {
    inputMaxValue: 90,
    outputScale: 10,
  };
  const error = clamp(input / map.inputMaxValue, -1, 1) * map.outputScale - pose.required;
  const b = m.blinks.find((b) => b.start <= t && endOf(b) >= t);
  const blink = b ? b.weight * Math.min(1, (t - b.start) / b.close, (endOf(b) - t) / b.open) : 0;
  return { ...pose, input, error, blink };
}

type Key = [timeMs: number, value: number];
const quaternion = (deg: number) => [Math.sin(degToRad(deg / 2)), 0, 0, Math.cos(degToRad(deg / 2))];

// VRMA only needs tightly packed, little-endian float accessors. Use GLTFLoader + VRMAnimationLoaderPlugin for readback.
export function exportMotion(body: Body, bodySha256: string, m: Motion): Uint8Array<ArrayBuffer> {
  if (body.limitations.length) throw new Error(body.limitations.join(' '));
  const extension = 'VRMC_vrm_animation';
  const humanBones: Record<string, { node: number }> = {};
  const nodes = body.bones.map((bone, i) => {
    humanBones[bone.name] = { node: i };
    const children = body.bones.flatMap((other, j) => (other.parent === bone.name ? [j] : []));
    const parent = body.bones.find((b) => b.name === bone.parent);
    const translation = bone.position
      .clone()
      .sub(parent?.position ?? new Vector3())
      .toArray();
    return { name: bone.name, translation, ...(children.length ? { children } : {}) };
  });
  const lookAt = nodes.push({ name: 'LookAt', translation: [0, 0, 0] }) - 1;
  const blink = nodes.push({ name: 'Blink', translation: [0, 0, 0] }) - 1;
  const accessors: object[] = [],
    bufferViews: object[] = [],
    samplers: object[] = [],
    channels: object[] = [];
  const floats: number[] = [];
  function accessor(values: number[], type: 'VEC3' | 'VEC4' | 'SCALAR', count: number) {
    const bufferView =
      bufferViews.push({ buffer: 0, byteOffset: floats.length * 4, byteLength: values.length * 4 }) - 1;
    floats.push(...values);
    return (
      accessors.push({
        bufferView,
        componentType: 5126,
        count,
        type,
        ...(type === 'SCALAR' ? { min: [0], max: [Math.fround(m.duration / 1000)] } : {}),
      }) - 1
    );
  }
  function track(node: number, keys: Key[], path: 'translation' | 'rotation' = 'rotation') {
    const input = accessor(
      keys.map(([t]) => t / 1000),
      'SCALAR',
      keys.length,
    );
    const output = accessor(
      keys.flatMap(([, v]) => (path === 'rotation' ? quaternion(v) : [v, 0, 0])),
      path === 'rotation' ? 'VEC4' : 'VEC3',
      keys.length,
    );
    const sampler = samplers.push({ input, output, interpolation: 'LINEAR' }) - 1;
    channels.push({ sampler, target: { node, path } });
  }
  const blinkKeys: Key[] = [[0, 0]];
  for (const b of m.blinks)
    blinkKeys.push([b.start, 0], [b.start + b.close, b.weight], [endOf(b) - b.open, b.weight], [endOf(b), 0]);
  blinkKeys.push([m.duration, 0]);
  track(blink, blinkKeys, 'translation');
  function sample(p: Pose) {
    const times = new Set([0, p.enter, m.duration - p.leave, m.duration]);
    for (let t = 33; t < m.duration; t += 33) times.add(t);
    return [...times].sort((a, b) => a - b).map((t) => ({ t, ...solve(body, p, m.duration, t) }));
  }
  const frames = sample(m);
  // Adding a timing key from the edited torso would change a locked LINEAR eye curve.
  const eyes = m.locked ? sample(m.locked) : frames;
  track(
    humanBones.spine.node,
    frames.map((f) => [f.t, f.spine]),
  );
  track(
    humanBones.head.node,
    frames.map((f) => [f.t, f.head]),
  );
  track(
    lookAt,
    eyes.map((f) => [f.t, f.input]),
  );
  const json = {
    asset: {
      version: '2.0',
      generator: 'Nimi 2D Studio',
      extras: { bodySha256, trigger: 'listening', end: 'return' },
    },
    extensionsUsed: [extension],
    extensions: {
      [extension]: {
        specVersion: '1.0',
        humanoid: { humanBones },
        expressions: { preset: { blink: { node: blink } } },
        lookAt: { node: lookAt, offsetFromHeadBone: body.eye!.clone().sub(body.head).toArray() },
      },
    },
    scene: 0,
    scenes: [{ nodes: [humanBones.hips.node, blink, lookAt] }],
    nodes,
    animations: [{ name: 'Listening', channels, samplers }],
    accessors,
    bufferViews,
    buffers: [{ byteLength: floats.length * 4 }],
  };
  const utf8 = new TextEncoder().encode(JSON.stringify(json));
  const padded = (utf8.length + 3) & ~3;
  const bytes = new Uint8Array(28 + padded + floats.length * 4);
  const view = new DataView(bytes.buffer);
  [0x46546c67, 2, bytes.length, padded, 0x4e4f534a].forEach((v, i) => view.setUint32(i * 4, v, true));
  bytes.fill(32, 20, 20 + padded);
  bytes.set(utf8, 20);
  view.setUint32(20 + padded, 4 * floats.length, true);
  view.setUint32(24 + padded, 0x004e4942, true);
  floats.forEach((v, i) => view.setFloat32(28 + padded + i * 4, v, true));
  return bytes;
}
