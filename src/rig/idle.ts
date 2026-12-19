import { BufferAttribute, NumberKeyframeTrack, type Mesh } from 'three';
import { restPose, type Motion, type Pose } from './rig';

// A quieter second breath, an unhurried exhale and irregularly spaced
// blinks. Both ends are the artwork's resting pose. Listening has its
// own timing and always starts from that same pose.
export const idleDuration = 12800;
const breaths = [
  [0, 1570, 3900, 1],
  [3900, 5570, 8310, 0.75],
  [8310, 10060, idleDuration - 180, 0.91],
];
const blinks = [2420, 7460, 10830];
const lid = [0, 0.32, 0.68, 0.8, 0.89, 0.95, 1];
const close = [-110, -73, -42, -33, -24, -16, 0];
const open = [208, 143, 103, 88, 77, 68, 46];
const chestKeys = breaths.flatMap(([start, peak, end]) =>
  Array.from({ length: 28 }, (_, i) =>
    Math.round(i <= 12 ? start + (peak - start) * i / 12 : peak + (end - peak) * (i - 12) / 15),
  ),
);
const breathing = chestKeys.flatMap((t) => [t, t + 180]);

export const hasIdle = (motion: Motion) => !!(motion.breath || motion.idleBlink);

function inhale(t: number) {
  for (const [start, peak, end, gain] of breaths) {
    if (t <= start || t >= end) continue;
    const x = t < peak ? (t - start) / (peak - start) : (end - t) / (end - peak);
    return gain * x * x * (3 - 2 * x);
  }
  return 0;
}

function blink(t: number) {
  for (const at of blinks) {
    const k = t - at;
    if (k <= close[0] || k >= open[0]) continue;
    for (let i = 1; i < lid.length; i++) {
      const side = k <= close[i] ? close : k >= open[i] ? open : undefined;
      if (!side) continue;
      const u = (k - side[i - 1]) / (side[i] - side[i - 1]);
      return lid[i - 1] + (lid[i] - lid[i - 1]) * u;
    }
    return 1;
  }
  return 0;
}

export function idlePose(motion: Motion, ms: number): Pose {
  const pose = { ...restPose(motion) };
  if (motion.breath) {
    pose.breath = motion.breath * inhale(ms);
    pose.rise = motion.breath * inhale(ms - 180);
  }
  if (motion.idleBlink) pose.blink = blink(ms);
  return pose;
}

export type IdleShape = { delta: Float32Array; weight: (ms: number) => number; name: string; keys: number[] };

// Bake the changes from rest, without any of the gesture or speech
// targets. In particular, a painted closed lip can be at weight one.
export function idleShapes(motion: Motion, eye: boolean, height: number, at: (p: Pose) => Float32Array) {
  const neutral = restPose(motion);
  const rest = at(neutral);
  const shapes: IdleShape[] = [];
  function add(name: string, xyz: Float32Array, keys: number[], weight: IdleShape['weight']) {
    const delta = xyz.map((value, i) => value - rest[i]);
    if (delta.some(Boolean)) shapes.push({ name, delta, weight, keys });
  }
  if (motion.breath) {
    // Solve the peak as one pose. Adding two separately computed rigid
    // rotations would shear a held item away from the fingers.
    const rise = (t: number) => inhale(t - 180);
    const both = (t: number) => Math.min(inhale(t), rise(t));
    const { breath } = motion;
    add('inhale', at({ ...neutral, breath, rise: breath }), breathing, both);
    add('shoulders', at({ ...neutral, breath }), breathing, (t) => inhale(t) - both(t));
    add('rise', at({ ...neutral, rise: breath }), breathing, (t) => rise(t) - both(t));
  }
  if (motion.idleBlink && eye) {
    // The appearance of the inked lid is much faster than the blink.
    // Subdivide by its actual screen-space curvature and reuse the same
    // shapes on opening and closing, across all three blinks.
    const sample = (b: number) => at({ ...neutral, blink: b });
    const states = [{ b: 0, xyz: rest, down: close[0], up: open[0] }];
    type State = (typeof states)[number];
    const between = (a: State, c: State, t: number) => {
      const b = a.b + (c.b - a.b) * t;
      return { b, xyz: sample(b), down: a.down + (c.down - a.down) * t, up: a.up + (c.up - a.up) * t };
    };
    function visit(a: State, c: State) {
      if (c.down - a.down > 0.01) {
        for (const u of [0.5, 0.25, 0.75]) {
          const mid = between(a, c, u);
          if (mid.xyz.some((v, i) => Math.abs(v - a.xyz[i] - (c.xyz[i] - a.xyz[i]) * u) * height > 0.14)) {
            const m = u === 0.5 ? mid : between(a, c, 0.5);
            visit(a, m);
            visit(m, c);
            return;
          }
        }
      }
      states.push(c);
    }
    for (let i = 1; i < lid.length; ++i) {
      const b = lid[i];
      visit(states.at(-1)!, { b, xyz: sample(b), down: close[i], up: open[i] });
    }
    const keys = blinks.flatMap((t) => states.flatMap(({ down, up }) => [t + down, t + up]));
    for (let i = 1; i < states.length; ++i)
      add('lid' + i, states[i].xyz, keys, (t) => {
        const b = blink(t);
        const here = states[i].b;
        if (b === here) return 1;
        const other = states[b < here ? i - 1 : i + 1].b;
        return Math.max(0, (other - b) / (other - here));
      });
  }
  return shapes;
}

export function appendIdle(mesh: Mesh, listen: NumberKeyframeTrack, shapes: IdleShape[]) {
  const weights = mesh.morphTargetInfluences!;
  const stride = weights.length + shapes.length;
  if (stride > 256) throw new Error('这个图层的动作过于复杂，请减少越出画幅的部分或关闭待机。');
  const times = new Set([0, idleDuration]);
  for (const { delta, name, keys } of shapes) {
    const attribute = new BufferAttribute(delta, 3);
    attribute.name = name;
    mesh.geometry.morphAttributes.position!.push(attribute);
    for (const ms of keys) times.add(ms);
  }
  const keys = [...times].sort((a, b) => a - b);
  const values = new Float32Array(keys.length * stride);
  for (let i = 0; i < keys.length; ++i) {
    values.set(weights, i * stride);
    shapes.forEach((s, k) => (values[i * stride + weights.length + k] = s.weight(keys[i])));
  }
  if (shapes.length) {
    const padded = new Float32Array(listen.times.length * stride);
    for (let i = 0; i < listen.times.length; ++i)
      padded.set(listen.values.subarray(i * weights.length, (i + 1) * weights.length), i * stride);
    listen.values = padded;
    mesh.updateMorphTargets();
    weights.forEach((w, i) => (mesh.morphTargetInfluences![i] = w));
  }
  return new NumberKeyframeTrack(listen.name, keys.map((t) => t / 1000), values);
}
