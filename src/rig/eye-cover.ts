import { pixels } from './artwork';
import {
  center,
  duration,
  gazeTravel,
  hasSurface,
  poseMesh,
  restPose,
  sample,
  surfaceAnchor,
  type Box,
  type CoveredEye,
  type Point,
} from './rig';
import { rasterize } from './seam';
import { folded } from './crop';
import type { Figure } from './stage';

type Part = Figure['parts'][number];

// For an opaque result all four samples used by bilinear filtering must
// be opaque. Index transparent texels once, including pinholes in a solid.
function opacity(layer: Part) {
  const { data, width: w, height: h } = pixels(layer.map),
    stride = w + 1;
  const n = new Uint32Array((h + 1) * stride);
  for (let y = 0; y < h; y++) {
    let line = 0;
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] !== 255) line++;
      n[(y + 1) * stride + x + 1] = n[y * stride + x + 1] + line;
    }
  }
  return (u: number, v: number, r: number, b: number) => {
    const left = Math.max(0, Math.floor(u * w - 0.5)),
      right = Math.min(w, Math.ceil(r * w - 0.5) + 1);
    const top = Math.max(0, Math.floor(v * h - 0.5)),
      bottom = Math.min(h, Math.ceil(b * h - 0.5) + 1);
    return (
      left < right &&
      top < bottom &&
      n[bottom * stride + right] + n[top * stride + left] ===
        n[bottom * stride + left] + n[top * stride + right]
    );
  };
}

type Vertex = [number, number, number, number];
function clip(poly: Vertex[], axis: 0 | 1, at: number, low: boolean) {
  const inside = (p: Vertex) => (low ? p[axis] >= at : p[axis] <= at);
  const out: Vertex[] = [];
  let prev = poly.at(-1)!;
  for (const p of poly) {
    if (inside(p) !== inside(prev)) {
      const t = (at - prev[axis]) / (p[axis] - prev[axis]);
      out.push(prev.map((v, i) => v + t * (p[i] - v)) as Vertex);
    }
    if (inside(p)) out.push(p);
    prev = p;
  }
  return out;
}

// Clip posed triangles against the whole eye window. Sampling only the
// centre or a reduced preview misses fine cuts, holes and translucent edges.
function opaqueWindow(part: Part) {
  const { uv, triangles } = part.mesh,
    solid = opacity(part);
  return (xy: Float32Array, x: number, y: number, r: number, b: number) => {
    let twiceArea = 0;
    const vertex = (i: number): Vertex => [xy[i], xy[i + 1], uv[i], uv[i + 1]];
    for (let k = 0; k < triangles.length; k += 3) {
      const i = 2 * triangles[k],
        j = 2 * triangles[k + 1],
        m = 2 * triangles[k + 2];
      if (
        Math.max(xy[i], xy[j], xy[m]) <= x ||
        Math.min(xy[i], xy[j], xy[m]) >= r ||
        Math.max(xy[i + 1], xy[j + 1], xy[m + 1]) <= y ||
        Math.min(xy[i + 1], xy[j + 1], xy[m + 1]) >= b
      )
        continue;
      const row = clip(clip([vertex(i), vertex(j), vertex(m)], 0, x, true), 0, r, false);
      const poly = clip(clip(row, 1, y, true), 1, b, false);
      if (poly.length < 3) continue;
      let a = 0,
        u = 1,
        v = 1,
        s = 0,
        t = 0,
        last = poly.at(-1)!;
      for (const p of poly) {
        a += last[0] * p[1] - last[1] * p[0];
        last = p;
        u = Math.min(u, p[2]);
        v = Math.min(v, p[3]);
        s = Math.max(s, p[2]);
        t = Math.max(t, p[3]);
      }
      if (!solid(u, v, s, t)) return false;
      twiceArea += Math.abs(a);
    }
    return Math.abs(twiceArea - 2 * (r - x) * (b - y)) < 1e-5;
  };
}
function setup(figure: Figure, cover: CoveredEye, visible: Box) {
  const {
    parts,
    page,
    structure: { motion },
  } = figure;
  const faces = parts.filter((p) => p.joint.role === 'face'),
    face = faces[0];
  const object = parts.find((p) => p.layer.id === cover.layer);
  if (
    faces.length !== 1 ||
    !object ||
    parts.indexOf(object) <= parts.indexOf(face) ||
    !hasSurface(object.joint.role) ||
    ['face', 'body', 'leg', 'skirt'].includes(object.joint.role)
  )
    throw new Error('请在脸部前面选择真正遮住眼睛的独立图层。');
  const [cx, cy] = cover.center,
    [vx, vy] = center(visible),
    { w, h } = visible;
  const hidden = { x: cx - w / 2, y: cy - h / 2, w, h };
  const head = face.layer;
  const inside = (p: Box) =>
    p.x >= Math.max(0, head.x) &&
    p.y >= Math.max(0, head.y) &&
    p.x + w <= Math.min(page.w, head.x + head.w) &&
    p.y + h <= Math.min(page.h, head.y + head.h);
  const dx = cover.side === 'left' ? cx - vx : vx - cx;
  if (!(w > 0 && h > 0 && inside(visible) && inside(hidden) && dx >= w && Math.abs(cy - vy) <= dx))
    throw new Error('请核对被遮住的眼睛在脸上的位置和左右侧，左右眼范围须分开。');
  const pose = restPose(motion);
  const at = (part: Part) => poseMesh(part.mesh, part.layer, part.joint, pose, motion.leftCorrection);
  function painted(part: Part, x: number, y: number) {
    let seen = false;
    rasterize(
      { mesh: part.mesh, xy: at(part), image: pixels(part.map) },
      { x: x - 0.5, y: y - 0.5, w: 1, h: 1 },
      1,
      1,
      () => {
        seen = true;
      },
      128,
    );
    return seen;
  }
  if (!painted(face, cx, cy)) throw new Error('被遮住的眼睛中心缺少脸部底色，请先检查面部补绘。');
  if (painted(object, vx, vy)) throw new Error('遮挡物也盖住了另一只眼睛，请检查选区和画序。');
  const covered = opaqueWindow(object);
  if (!covered(at(object), hidden.x, hidden.y, hidden.x + w, hidden.y + h))
    throw new Error('原姿态下遮挡物没有完整盖住眼睛，请检查位置、轮廓和透明区域。');
  return { face, object, project: windowAt(face, hidden), covered };
}

export function checkCoverAtRest(figure: Figure, cover: CoveredEye, visible: Box): void {
  setup(figure, cover, visible);
}

type Bounds = [number, number, number, number];
type Frame = { shape: Float32Array; bounds: Bounds };

function windowAt(face: Part, hidden: Box) {
  const x = hidden.x,
    y = hidden.y;
  const anchors = [
    [x, y],
    [x + hidden.w, y],
    [x + hidden.w, y + hidden.h],
    [x, y + hidden.h],
  ].map((p) => surfaceAnchor(face, p as Point));
  if (anchors.some((a) => a.distanceSquared > 0)) throw new Error('被遮住的眼睛范围已离开脸部，请检查选区。');
  return (xy: Float32Array): Bounds => {
    const result: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const { chosen, weights } of anchors) {
      for (let k = 0; k < 2; k++) {
        const v = chosen.reduce((n, t, j) => n + weights[j] * xy[2 * t + k], 0);
        result[k] = Math.min(result[k], v);
        result[k + 2] = Math.max(result[k + 2], v);
      }
    }
    return result;
  };
}

function track(part: Part, figure: Figure, times: number[]) {
  const { motion } = figure.structure;
  const at = (ms: number) =>
    poseMesh(part.mesh, part.layer, part.joint, sample(motion, ms), motion.leftCorrection);
  const keys = times.map(at);
  let index = 0;
  return {
    at,
    times,
    baked(ms: number) {
      while (times[index + 1] <= ms) index++;
      if (ms === times[index]) return keys[index];
      const a = keys[index],
        b = keys[index + 1],
        t = (ms - times[index]) / (times[index + 1] - times[index]);
      return a.map((v, i) => v + t * (b[i] - v));
    },
  };
}

// Between GLB keys the vertices travel linearly. Expand the previous
// window by the furthest possible relative motion during this interval.
// This includes an opaque boundary passing across an eye between keys.
function sweep(a: Frame, b: Frame): Bounds {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (let i = 0; i < a.shape.length; i += 2) {
    const dx = b.shape[i] - a.shape[i],
      dy = b.shape[i + 1] - a.shape[i + 1];
    left = Math.min(left, dx);
    right = Math.max(right, dx);
    top = Math.min(top, dy);
    bottom = Math.max(bottom, dy);
  }
  return [
    Math.min(a.bounds[0], b.bounds[0] - right),
    Math.min(a.bounds[1], b.bounds[1] - bottom),
    Math.max(a.bounds[2], b.bounds[2] - left),
    Math.max(a.bounds[3], b.bounds[3] - top),
  ];
}

export function checkCoveredMotion(figure: Figure, cover: CoveredEye, keys: (part: Part) => number[]) {
  const white = figure.parts.find((p) => p.joint.role === 'white');
  if (
    !white?.lens?.some((p) => p.joint.role === 'iris') ||
    !white.joint.closed ||
    gazeTravel(white.joint) <= 0
  )
    throw new Error('另一只眼睛无法完整眨眼和注视，请检查眼白、虹膜和闭眼线。');
  const { face, object, project, covered } = setup(figure, cover, white.layer);
  const head = track(face, figure, keys(face)),
    front = track(object, figure, keys(object));
  const times = new Set([...head.times, ...front.times, 1460, 2200]);
  for (let t = 0; t <= duration; t += 1000 / 120) times.add(Math.round(t));
  let previous: Frame | undefined;
  for (const ms of [...times].sort((a, b) => a - b)) {
    const current = { shape: front.baked(ms), bounds: project(head.baked(ms)) };
    const posed = front.at(ms);
    if (
      folded(object.mesh, posed) ||
      folded(object.mesh, current.shape) ||
      !covered(posed, ...project(head.at(ms))) ||
      (previous && !covered(previous.shape, ...sweep(previous, current)))
    )
      throw new Error('遮挡物在 ' + ms + ' ms 附近可能露出眼睛，请检查跟随、支点和轮廓。');
    previous = current;
  }
}
