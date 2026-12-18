import { canvas, pixels } from '../artwork';
import { paperDistance } from '../foreground';
import { restPose, poseMesh, sample, blinkHoldStart, type Pose } from '../rig';
import { rasterize } from '../seam';
import type { Figure } from '../stage';

type Bounds = [number, number, number, number];
export type MatteRisk = {
  kind: 'enclosed' | 'uncovered';
  layers: string[];
  ms: number;
  bounds: Bounds;
  restBounds: Bounds;
  magnitude: number; // Approximate visible area in artwork pixels.
};

// Sample the same painted points on a moving triangle and its neutral
// mesh. The actual binding can move them away from the texture rectangle.
export function restIndex(xy: Float32Array, rest: Float32Array, indices: number[], w: number, h: number) {
  const [a, b, c] = indices.map((i) => 2 * i);
  const ux = xy[b] - xy[a],
    uy = xy[b + 1] - xy[a + 1];
  const vx = xy[c] - xy[a],
    vy = xy[c + 1] - xy[a + 1];
  const det = ux * vy - uy * vx;
  return (i: number) => {
    const x = (i % w) + 0.5 - xy[a],
      y = Math.floor(i / w) + 0.5 - xy[a + 1];
    const u = (x * vy - y * vx) / det,
      v = (y * ux - x * uy) / det;
    const col = Math.floor((1 - u - v) * rest[a] + u * rest[b] + v * rest[c]);
    const row = Math.floor((1 - u - v) * rest[a + 1] + u * rest[b + 1] + v * rest[c + 1]);
    return col >= 0 && col < w && row >= 0 && row < h ? row * w + col : -1;
  };
}

// Review only. Background-coloured fabric or glass can be intentional.
// Never cut pixels, infer a replacement or reject a take from this signal.
export function inspectMatte(figure: Figure, source: HTMLCanvasElement): MatteRisk[] {
  const {
    page,
    parts,
    structure: { motion },
  } = figure;
  if (
    !parts.length ||
    !source.width ||
    !source.height ||
    Math.abs((source.width * page.h) / (source.height * page.w) - 1) > 0.02
  )
    return [];
  const scale = Math.min(1, Math.sqrt((768 * 768) / (page.w * page.h)));
  const w = Math.ceil(page.w * scale),
    h = Math.ceil(page.h * scale),
    n = w * h;
  const area = { x: 0, y: 0, w, h };
  const reference = source.width === w && source.height === h ? source : canvas(w, h);
  if (reference !== source) reference.getContext('2d')!.drawImage(source, 0, 0, w, h);
  const original = pixels(reference);
  const images = parts.map((part) => pixels(part.map));
  const xyAt = (index: number, pose: Pose) => {
    const { mesh, layer, joint } = parts[index];
    const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    for (let i = 0; i < xy.length; i += 2) {
      xy[i] *= w / page.w;
      xy[i + 1] *= h / page.h;
    }
    return xy;
  };
  const rest = parts.map((_, i) => xyAt(i, restPose(motion)));
  const owners = new Uint8Array(n),
    texels = new Uint32Array(n);
  for (const [k, { mesh }] of parts.entries()) {
    rasterize(
      { mesh, image: images[k], xy: rest[k] },
      area,
      w,
      h,
      (i, p) => {
        owners[i] = k + 1;
        texels[i] = p;
      },
      128,
    );
  }
  const distance = paperDistance(original, owners);
  if (!distance) return [];

  const queue = new Uint32Array(n),
    origin = new Int32Array(n);
  const front = new Uint8Array(n),
    mask = new Uint8Array(n);
  const best = new Map<string, MatteRisk>();
  function bounds(count: number, atRest: boolean): Bounds {
    let x = w,
      y = h,
      right = 0,
      bottom = 0;
    for (let j = 0; j < count; j++) {
      const p = atRest ? origin[queue[j]] : queue[j];
      const u = p % w,
        v = Math.floor(p / w);
      x = Math.min(x, u);
      y = Math.min(y, v);
      right = Math.max(right, u + 1);
      bottom = Math.max(bottom, v + 1);
    }
    const left = Math.floor((x * page.w) / w),
      top = Math.floor((y * page.h) / h);
    return [left, top, Math.ceil((right * page.w) / w) - left, Math.ceil((bottom * page.h) / h) - top];
  }

  for (const ms of [0, 1460, blinkHoldStart(motion) + 30, 2200]) {
    if (!ms) {
      front.set(owners);
      for (let i = 0; i < n; i++) origin[i] = i;
    } else {
      front.fill(0);
      const pose = sample(motion, ms);
      for (const [k, { mesh }] of parts.entries()) {
        const xy = xyAt(k, pose);
        for (let t = 0; t < mesh.triangles.length; t += 3) {
          const triangles = mesh.triangles.slice(t, t + 3);
          const atRest = restIndex(xy, rest[k], triangles, w, h);
          rasterize(
            { mesh: { ...mesh, triangles }, image: images[k], xy },
            area,
            w,
            h,
            (i, p) => {
              front[i] = k + 1;
              texels[i] = p;
              origin[i] = atRest(i);
            },
            128,
          );
        }
      }
    }
    // An enclosed patch must also be present in the original. Newly
    // uncovered paint must have an identifiable occluder at rest.
    mask.fill(0);
    for (let i = 0; i < n; i++) {
      const id = front[i],
        p = origin[i];
      if (!id || !owners[p] || (ms && owners[p] <= id)) continue;
      const data = images[id - 1].data,
        k = texels[i];
      if (data[4 * k + 3] !== 255 || distance(p, data, k) > 3 || (!ms && distance(p) > 3)) continue;
      mask[i] = 1;
    }
    for (let start = 0; start < n; start++) {
      if (mask[start] !== 1) continue;
      const id = front[start];
      const covers = new Set<string>();
      let end = 1,
        exposed = false,
        interior = false,
        same = 0;
      queue[0] = start;
      mask[start] = 2;
      for (let j = 0; j < end; j++) {
        const i = queue[j],
          p = origin[i];
        if (ms) covers.add(parts[owners[p] - 1].layer.id);
        if (distance(p) < 1) same++;
        let surrounded = true;
        for (const q of [i - 1, i + 1, i - w, i + w]) {
          if (!front[q] || Math.abs((q % w) - (i % w)) > 1) {
            exposed = true;
            surrounded = false;
          } else if (!mask[q] || front[q] !== id) {
            surrounded = false;
          } else if (mask[q] === 1) {
            queue[end++] = q;
            mask[q] = 2;
          }
        }
        interior ||= surrounded;
      }
      // Ignore narrow antialiasing. At rest look for enclosed paper;
      // after movement look for new paper along the exposed silhouette.
      if (!interior || end < 6) continue;
      if (ms ? !exposed || same >= end / 2 : exposed || same < Math.max(3, end / 6)) continue;
      const kind = ms ? 'uncovered' : 'enclosed';
      const key = kind + id;
      const magnitude = Math.round((end * page.w * page.h) / n);
      if ((best.get(key)?.magnitude ?? 0) >= magnitude) continue;
      best.set(key, {
        kind,
        ms,
        magnitude,
        layers: [parts[id - 1].layer.id, ...covers],
        bounds: bounds(end, false),
        restBounds: bounds(end, true),
      });
    }
  }
  return [...best.values()].sort((a, b) => b.magnitude - a.magnitude).slice(0, 3);
}
