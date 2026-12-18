import { MathUtils, Vector3 } from 'three';
import type { Body } from './glb';
import {
  endOf,
  expressionEnd,
  numericFields,
  type Blink,
  type Expression,
  type Motion,
  type Pose,
  type Preset,
} from './project';

const { degToRad, radToDeg, clamp } = MathUtils;
const xAxis = new Vector3(1, 0, 0);
function progress(p: Pose, duration: number, t: number) {
  const x = clamp(Math.min(t / p.enter, (duration - t) / p.leave), 0, 1);
  return x * x * (3 - 2 * x);
}

// Prefer the longest open-eye interval at full pose. If a single blink
// spans the entire hold, show its more fully posed open boundary.
export function posturePreviewTime(m: Motion) {
  const end = m.duration - m.leave;
  let start = m.enter,
    longest = -1,
    preview = start;
  function consider(stop: number) {
    if (stop - start > longest) {
      longest = stop - start;
      preview = Math.round((start + stop) / 2);
    }
  }
  for (const blink of m.blinks) {
    if (blink.start > end) break;
    const next = endOf(blink);
    if (blink.start < m.enter && next > end)
      return progress(m, m.duration, blink.start) >= progress(m, m.duration, next) ? blink.start : next;
    consider(blink.start);
    start = Math.max(start, next);
  }
  consider(end);
  return preview;
}

// Two different holds look identical at full closure. Compare at the
// later opening, or when the shorter blink has fully reopened.
export function blinkPreviewTime(blink: Blink, baseline?: Motion) {
  const old = baseline?.blinks.find((b) => b.id === blink.id);
  const closed = blink.start + blink.close;
  if (
    old && old.start === blink.start && old.close === blink.close &&
    old.open === blink.open && old.hold !== blink.hold
  )
    return Math.min(closed + Math.max(old.hold, blink.hold), endOf(old), endOf(blink));
  return Math.round(closed + blink.hold / 2);
}

// Work in normalized VRM space. The observer stays 1.2 m in front of the eyes at rest.
function solve(body: Body, p: Pose, duration: number, t: number, eyeRange = 1) {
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
  const limit = map.outputScale * Math.min(1, 85 / map.inputMaxValue) * eyeRange;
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

// Offer a head-assisted pose with the eyes in the inner third of this body's
// range. Playback and export still use exactly the ordinary nod control.
export function shareGaze(body: Body, motion: Motion): Motion | undefined {
  if (motion.locked) return;
  const before = atTime(body, motion, motion.enter);
  if (before.required >= 0) return;
  const { head } = solve(body, motion, motion.duration, motion.enter, 1 / 3);
  if (head >= before.head) return;
  const nod = Math.max(numericFields.angles.nod.minValue!, Math.round(head * 10) / 10);
  if (nod >= before.head) return;
  const option = { ...motion, nod };
  const after = atTime(body, option, motion.enter);
  if (Math.abs(after.required) >= Math.abs(before.required) || Math.abs(after.error) > 0.001) return;
  return option;
}

function blinkAt(m: Motion, t: number) {
  const b = m.blinks.find((b) => b.start <= t && endOf(b) >= t);
  return b ? b.weight * Math.min(1, (t - b.start) / b.close, (endOf(b) - t) / b.open) : 0;
}

function weight(e: Expression | undefined, t: number) {
  return e
    ? e.weight * clamp(Math.min(1, (t - e.start) / e.enter, (expressionEnd(e) - t) / e.leave), 0, 1)
    : 0;
}

const blockFade = 60;
function blockWindow(t: number, start: number, end: number) {
  return clamp(Math.max(start - t, t - end) / blockFade, 0, 1);
}

// Author protection applies even to additive VRMs. A smile and a blink may
// move the same eyelid vertices without declaring an override. A blocking
// preset needs a full fade before the protected stroke starts.
export function expressionAt(body: Body, m: Motion, t: number) {
  const blink = blinkAt(m, t);
  const mouth = m.expressions?.find((e) => e.preset === 'aa' && e.start <= t && t <= expressionEnd(e));
  const smile = m.expressions?.find((e) => e.preset === 'happy' && e.start <= t && t <= expressionEnd(e));
  const aa = weight(mouth, t),
    requested = weight(smile, t);
  let happy = requested;
  if (smile?.preset === 'happy' && smile.protect && happy) {
    const { overrideBlink, overrideMouth } = body.preset?.happy ?? {};
    if (overrideBlink === 'block') {
      for (const b of m.blinks) happy *= blockWindow(t, b.start, endOf(b));
    } else happy *= 1 - blink;
    if (overrideMouth === 'block') {
      for (const e of m.expressions ?? [])
        if (e.preset === 'aa') happy *= blockWindow(t, e.start, expressionEnd(e));
    } else happy *= 1 - aa;
  }
  return { blink, happy, aa, requested };
}
export function atTime(body: Body, m: Motion, t: number) {
  const pose = solve(body, m, m.duration, t);
  const input = m.locked ? solve(body, m.locked, m.duration, t).input : pose.input;
  const map = (input < 0 ? body.lookAt?.rangeMapVerticalDown : body.lookAt?.rangeMapVerticalUp) ?? {
    inputMaxValue: 90,
    outputScale: 10,
  };
  const error = clamp(input / map.inputMaxValue, -1, 1) * map.outputScale - pose.required;
  return { ...pose, input, error, ...expressionAt(body, m, t) };
}

type Key = [timeMs: number, value: number];
function expressionKeys(body: Body, m: Motion, preset: Preset): Key[] {
  const clips = m.expressions ?? [];
  const protectedSmile = preset === 'happy' && clips.some((e) => e.preset === 'happy' && e.protect);
  const times = new Set([0, m.duration]);
  const range = (start: number, enter: number, hold: number, end: number, block: boolean) => {
    for (const t of [start, start + enter, start + enter + hold, end]) times.add(t);
    if (block) {
      times.add(Math.max(0, start - blockFade));
      times.add(Math.min(m.duration, end + blockFade));
    }
  };
  for (const e of clips)
    if (e.preset === preset || protectedSmile)
      range(
        e.start,
        e.enter,
        e.hold,
        expressionEnd(e),
        protectedSmile && e.preset === 'aa' && body.preset?.happy?.overrideMouth === 'block',
      );
  if (protectedSmile)
    for (const b of m.blinks)
      range(b.start, b.close, b.hold, endOf(b), body.preset?.happy?.overrideBlink === 'block');
  return linearKeys(
    [...times].sort((a, b) => a - b),
    (t) => expressionAt(body, m, t)[preset],
    protectedSmile ? 1e-5 : undefined,
  );
}

// Preserve authored boundaries and refine curved intervals. A smooth turn
// can cross the chord at its midpoint, so check the quarter points too.
function linearKeys(times: number[], at: (t: number) => number, tolerance?: number): Key[] {
  const keys: Key[] = [[0, 0]];
  function add(t: number, v: number) {
    const [prev, a] = keys.at(-1)!;
    if (tolerance !== undefined && t - prev > 1) {
      const mid = Math.floor((t + prev) / 2);
      if (
        [mid, Math.floor((prev + mid) / 2), Math.ceil((mid + t) / 2)].some(
          (time) => Math.abs(at(time) - (a + ((v - a) * (time - prev)) / (t - prev))) > tolerance,
        )
      ) {
        add(mid, at(mid));
        add(t, v);
        return;
      }
    }
    keys.push([t, v]);
  }
  for (const t of times) if (t) add(t, at(t));
  return keys;
}
const quaternion = (deg: number) => [Math.sin(degToRad(deg / 2)), 0, 0, Math.cos(degToRad(deg / 2))];

export type ExpressionSupport = Record<Preset, boolean>;
export function unavailableExpression(body: Body, m: Motion, support?: ExpressionSupport) {
  for (const e of m.expressions ?? []) {
    const label = e.preset === 'happy' ? '笑容' : '张口';
    if (!body.preset?.[e.preset]?.morphTargetBinds?.some((b) => b.weight > 0) || !support?.[e.preset])
      return '身体缺少有效的' + label + '形变，请移除对应片段或换身体。';
    if (body.preset?.[e.preset]?.isBinary && e.weight <= 0.5)
      return '此身体的' + label + '是开关，请把强度调到 0.5 以上。';
  }
  return '';
}
export function expressionOverlap(body: Body, m: Motion, smileMoves: (target: 'blink' | 'aa') => boolean) {
  const messages = new Set<string>();
  for (const e of m.expressions ?? []) {
    const label = e.preset === 'happy' ? '笑容' : '张口';
    if (body.preset?.[e.preset]?.isBinary) messages.add('此身体的' + label + '仅支持开关。');
    if (e.preset !== 'happy') continue;
    const { overrideBlink, overrideMouth } = body.preset?.happy ?? {};
    const overlap = (start: number, end: number) => start < expressionEnd(e) && end > e.start;
    const blocked: string[] = [];
    const shared: string[] = [];
    const check = (label: string, target: 'blink' | 'aa', override?: string) => {
      if (e.protect || (override && override !== 'none')) blocked.push(label);
      else if (smileMoves(target)) shared.push(label);
    };
    if (m.blinks.some((b) => overlap(b.start, endOf(b)))) check('眨眼', 'blink', overrideBlink);
    if (m.expressions?.some((o) => o.preset === 'aa' && overlap(o.start, expressionEnd(o))))
      check('张口', 'aa', overrideMouth);
    if (shared.length)
      messages.add(e.start + ' ms 开始的笑容会改变' + shared.join('和') + '的形状。重叠时可减弱笑容。');
    if (!blocked.length) continue;
    messages.add(
      e.start +
        ' ms 的笑容' +
        (e.protect ? '已在重叠时减弱，保留' : '会减弱或遮住') +
        blocked.join('和') +
        '。',
    );
  }
  return [...messages].join('');
}

// VRMA uses tightly packed little-endian float accessors.
export function exportMotion(
  body: Body,
  bodySha256: string,
  m: Motion,
  support?: ExpressionSupport,
): Uint8Array<ArrayBuffer> {
  if (body.limitations.length) throw new Error(body.limitations.join(' '));
  const invalid = unavailableExpression(body, m, support);
  if (invalid) throw new Error(invalid);
  const extension = 'VRMC_vrm_animation';
  const humanBones: Record<string, { node: number }> = {};
  const nodes = body.bones.map((bone, i) => {
    // VRMC_vrm_animation excludes eye bones. Preserve the rest hierarchy
    // and node indices; the authored gaze is carried solely by LookAt.
    if (bone.name !== 'leftEye' && bone.name !== 'rightEye') humanBones[bone.name] = { node: i };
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
    for (const value of values) floats.push(value);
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
  const presets: Record<string, { node: number }> = { blink: { node: blink } };
  const roots = [humanBones.hips.node, blink, lookAt];
  for (const preset of ['happy', 'aa'] as const) {
    if (!m.expressions?.some((e) => e.preset === preset)) continue;
    const node = nodes.push({ name: preset, translation: [0, 0, 0] }) - 1;
    roots.push(node);
    presets[preset] = { node };
    track(node, expressionKeys(body, m, preset), 'translation');
  }
  // Sample each rotation independently. Changing the head must not move
  // torso keys, and a locked LookAt retains its original timing and values.
  function sample(p: Pose, channel: 'spine' | 'head' | 'input') {
    return linearKeys(
      [p.enter, m.duration - p.leave, m.duration],
      (t) => solve(body, p, m.duration, t)[channel],
      0.0005, // degrees, before float32 quantization
    );
  }
  track(humanBones.spine.node, sample(m, 'spine'));
  track(humanBones.head.node, sample(m, 'head'));
  track(lookAt, sample(m.locked ?? m, 'input'));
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
        expressions: { preset: presets },
        lookAt: { node: lookAt, offsetFromHeadBone: body.eye!.clone().sub(body.head).toArray() },
      },
    },
    scene: 0,
    scenes: [{ nodes: roots }],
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
