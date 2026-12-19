import { BufferAttribute, type Mesh, type NumberKeyframeTrack } from 'three';
import type { Page } from './rig';
import type { IdleShape } from './idle';

type Values = ArrayLike<number>;
type Frame = { time: number; delta: Values };
type Plane = { axis: number; sign: number; limit: number };
type Point = [index: number, weight: number][];

function interpolate(point: Point, values: Values, stride: number, axis: number) {
  let sum = 0;
  for (const [i, weight] of point) sum += weight * values[stride * i + axis];
  return sum;
}

// Each cut is in a different pose. Store the intersections in the original
// triangle's barycentric coordinates so every key can use one UV and index buffer.
function split(faces: number[][], points: Point[], side: number[], maxPoints: number) {
  const edges = new Map<number, number>();
  const result: number[][] = [];
  for (const face of faces) {
    if (!face.some((i) => side[i] > 0) || !face.some((i) => side[i] < 0)) {
      result.push(face);
      continue;
    }
    const inside: number[] = [],
      outside: number[] = [];
    for (let k = 0; k < face.length; k++) {
      const a = face[k],
        b = face[(k + 1) % face.length];
      if (side[a] <= 0) inside.push(a);
      if (side[a] >= 0) outside.push(a);
      if (side[a] * side[b] >= 0) continue;
      const edge = Math.min(a, b) * side.length + Math.max(a, b);
      let index = edges.get(edge);
      if (index === undefined) {
        if (points.length >= maxPoints) throw new Error(tooLarge);
        const t = side[a] / (side[a] - side[b]);
        const weights = new Map<number, number>();
        for (const [i, w] of points[a]) weights.set(i, (1 - t) * w);
        for (const [i, w] of points[b]) weights.set(i, (weights.get(i) ?? 0) + t * w);
        index = points.push(Array.from(weights)) - 1;
        edges.set(edge, index);
      }
      inside.push(index);
      outside.push(index);
    }
    result.push(inside, outside);
  }
  return result;
}

const tooLarge = '按原画幅裁切的网格超过 64 MiB，请缩小原画或导出完整动作。';

// A triangle outside the frame may collapse onto an edge. Its swept area
// must never change sign, including between keys where area is quadratic.
function stableFan(face: number[], poses: Float32Array[], height: number) {
  let sign = 0;
  const agrees = (area: number) => {
    if ((Math.abs(area) * height * height) / 8 < 1e-6) return true;
    sign ||= Math.sign(area);
    return sign * area >= 0;
  };
  for (let j = 2; j < face.length; j++) {
    const a = face[0] * 3,
      b = face[j - 1] * 3,
      c = face[j] * 3;
    const cross = (p: Values, q: Values) =>
      (p[b] - p[a]) * (q[c + 1] - q[a + 1]) - (p[b + 1] - p[a + 1]) * (q[c] - q[a]);
    let start = cross(poses[0], poses[0]);
    if (!agrees(start)) return false;
    for (let i = 1; i < poses.length; i++) {
      const p = poses[i - 1],
        q = poses[i],
        end = cross(q, q);
      const linear = cross(p, q) + cross(q, p) - 2 * start;
      const quadratic = end - start - linear;
      const t = -linear / (2 * quadratic);
      if (t > 0 && t < 1 && !agrees(start + t * (linear + t * quadratic))) return false;
      if (!agrees(end)) return false;
      start = end;
    }
  }
  return true;
}

// Keep the resting loop in the same crop. Its breathing poses interpolate
// among themselves, as do its eyelids. The two groups can overlap, and
// the jaw may be driven independently by a voice.
function fitIdle(
  shapes: IdleShape[],
  base: Values,
  bounds: number[],
  speech?: Values,
) {
  if (!shapes.length) return;
  const lids = shapes.filter(s => s.name.startsWith('lid'));
  const body = shapes.filter(s => !s.name.startsWith('lid'));
  for (let axis = 0; axis < 2; ++axis)
    for (let i = axis; i < base.length; i += 3)
      for (const sign of [-1, 1]) {
        const edge = bounds[axis] - sign * base[i] - Math.max(0, sign * (speech?.[i] ?? 0));
        const room = edge - Math.max(0, ...lids.map(s => sign * s.delta[i]));
        if (room < -1e-6) throw new Error('待机时眼睑越出画幅。请为眨眼留出空间或导出完整动作。');
        for (const shape of body)
          if (sign * shape.delta[i] > room) shape.delta[i] = sign * Math.max(0, room);
      }
}

// Only bakeSurface's temporary export mesh is edited here. The listening
// track uses a single full pose at each interior key and zero at both ends.
export function cropBakedSurface(
  mesh: Mesh,
  track: NumberKeyframeTrack,
  { w, h }: Pick<Page, 'w' | 'h'>,
  budget: number,
  idle: IdleShape[] = [],
) {
  const g = mesh.geometry,
    position = g.attributes.position,
    uv = g.attributes.uv.array;
  const base = position.array,
    indices = g.index!.array;
  const shapes = g.morphAttributes.position!;
  const last = shapes.at(-1)!;
  const speech = last.name === 'jawOpen' || last.name === 'mouthClose' ? last.array : undefined;
  const count = shapes.length - Number(!!speech);
  const bounds = [Math.fround(w / h), 1];
  const planes: Plane[] = [];
  for (const axis of [0, 1])
    for (const sign of [-1, 1]) {
      const limit = bounds[axis];
      for (let j = axis; j < base.length; j += 3) {
        // Speech can be driven independently of any listening key.
        let extent = 0;
        for (let k = 0; k < count; k++) extent = Math.max(extent, shapes[k].array[j] * sign);
        if (base[j] * sign + extent + Math.max(0, (speech?.[j] ?? 0) * sign) > limit) {
          planes.push({ axis, sign, limit });
          break;
        }
      }
    }
  if (!planes.length) {
    fitIdle(idle, base, bounds, speech);
    return (base.length * (1 + shapes.length) + uv.length + track.values.length) * 4 + indices.byteLength;
  }
  if (speech) throw new Error('口型会越出原画幅。请为说话留出空间或导出完整动作。');

  const zero = new Float32Array(base.length);
  const frames: Frame[] = [{ time: 0, delta: zero }];
  for (let i = 1; i < track.times.length; i++) {
    const { time, delta: a } = frames.at(-1)!;
    const b = i <= count ? shapes[i - 1].array : zero;
    // A clipped linear segment differs most at the crossing (at most
    // one quarter of its travel). Bound that error to half a page pixel.
    let steps = 1;
    for (const { axis, sign, limit } of planes) {
      let crossing = false,
        travel = 0;
      for (let j = axis; j < base.length; j += 3) {
        crossing ||= base[j] * sign + Math.max(sign * a[j], sign * b[j]) > limit;
        travel = Math.max(travel, Math.abs(a[j] - b[j]));
      }
      if (crossing) steps = Math.max(steps, Math.ceil((travel * h) / 4));
    }
    // Three uploads a texture array with one slice per target. Stay
    // within WebGL2's guaranteed layer count for independent playback.
    if (frames.length + steps - 2 > 256)
      throw new Error('越出画面的动作太大，无法在原画幅内平滑播放。请减小越界幅度或导出完整动作。');
    for (let k = 1; k < steps; k++)
      frames.push({
        time: time + ((track.times[i] - time) * k) / steps,
        delta: Float32Array.from(a, (value, j) => value + ((b[j] - value) * k) / steps),
      });
    frames.push({ time: track.times[i], delta: b });
  }
  const n = frames.length - 2;
  const maxPoints = Math.floor((budget / 4 - n * frames.length) / (5 + 3 * n));
  const points: Point[] = Array.from({ length: position.count }, (_, i) => [[i, 1]]);
  let faces: number[][] = [];
  for (let j = 0; j < indices.length; j += 3) faces.push([indices[j], indices[j + 1], indices[j + 2]]);
  for (const { delta } of frames.slice(0, -1))
    for (const { axis, sign, limit } of planes) {
      const side = points.map((point) => {
        const d = sign * (interpolate(point, base, 3, axis) + interpolate(point, delta, 3, axis)) - limit;
        return (Math.abs(d) * h) / 2 < 1e-4 ? 0 : d;
      });
      if (side.some((v) => v > 0)) faces = split(faces, points, side, maxPoints);
    }
  const indexCount = faces.reduce((total, face) => total + (face.length - 2) * 3, 0);
  const bytes =
    4 * ((5 + 3 * n) * points.length + n * frames.length) +
    indexCount * (points.length >= 65536 ? 4 : 2);
  if (bytes > budget) throw new Error(tooLarge);
  const poses = frames.map(({ delta }) =>
    Float32Array.from({ length: 3 * points.length }, (_, j) => {
      const p = points[Math.floor(j / 3)],
        axis = j % 3;
      const x = interpolate(p, base, 3, axis) + interpolate(p, delta, 3, axis);
      return axis === 2 ? x : Math.max(-bounds[axis], Math.min(bounds[axis], x));
    }),
  );
  const triangles: number[] = [];
  for (const face of faces) {
    // A thin cut polygon can flatten against the frame on one diagonal
    // and fold on another. Use one winding-safe fan for the entire take.
    let first = 0;
    while (!stableFan(face, poses, h)) {
      if (face.length === 3 || ++first === face.length)
        throw new Error('画框边缘出现翻折，请调整动作或导出完整动作。');
      face.push(face.shift()!);
    }
    for (let k = 2; k < face.length; k++) triangles.push(face[0], face[k - 1], face[k]);
  }
  // Fit the original vertices before transferring their displacement.
  // Clamping each cut vertex independently can fold a sliver of the
  // sleeve during breathing, even when its listening track is sound.
  fitIdle(idle, poses[0].subarray(0, base.length), bounds);
  for (const shape of idle)
    shape.delta = Float32Array.from({ length: 3 * points.length }, (_, j) =>
      interpolate(points[Math.floor(j / 3)], shape.delta, 3, j % 3),
    );
  fitIdle(idle, poses[0], bounds);
  g.setIndex(triangles);
  g.setAttribute('position', new BufferAttribute(poses[0], 3));
  g.setAttribute(
    'uv',
    new BufferAttribute(
      Float32Array.from({ length: 2 * points.length }, (_, j) =>
        interpolate(points[Math.floor(j / 2)], uv, 2, j % 2),
      ),
      2,
    ),
  );
  track.times = Float32Array.from(frames, (f) => f.time);
  track.values = new Float32Array(frames.length * n);
  g.morphAttributes.position = poses.slice(1, -1).map((p, i) => {
    for (let k = 0; k < p.length; k++) p[k] -= poses[0][k];
    track.values[(i + 1) * n + i] = 1;
    const shape = new BufferAttribute(p, 3);
    shape.name = 't' + Math.round(frames[i + 1].time * 1e6) / 1000;
    return shape;
  });
  mesh.updateMorphTargets();
  return bytes;
}
