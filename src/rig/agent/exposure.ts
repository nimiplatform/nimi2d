import { pixels } from '../artwork';
import type { Active } from '../project';
import { restPose, poseMesh, sample, blinkHoldStart, type Pose } from '../rig';
import { rasterize } from '../seam';
import { hiddenPixels } from './hidden-paint';
import { restIndex } from './matte';

type Bounds = [number, number, number, number];
export type Exposure = {
  base: string;
  covers: string[];
  ms: number;
  bounds: Bounds;
  restBounds: Bounds;
  // Area estimates in artwork pixels. Both writable and rest bounds use neutral coordinates.
  pixels: number;
  writablePixels: number;
  writableBounds?: Bounds;
  repairedUnder?: string[];
  outlineTo?: string[];
};

type Region = Omit<Exposure, 'writablePixels'> & { origins: Uint32Array };

function extent(points: Uint32Array, stride: number): Bounds {
  let x = Infinity,
    y = Infinity,
    right = 0,
    bottom = 0;
  for (const i of points) {
    const a = i % stride,
      b = Math.floor(i / stride);
    x = Math.min(x, a);
    y = Math.min(y, b);
    right = Math.max(right, a + 1);
    bottom = Math.max(bottom, b + 1);
  }
  return [x, y, right - x, bottom - y];
}

// Compare in the artwork frame. The same exposed patch can cross a large
// distance on screen, while two distinct places may share the same cover.
function sameSite(a: Region, b: Region) {
  if (a.base !== b.base || a.ms === b.ms) return false;
  const [x, y, w, h] = a.restBounds,
    [u, v, r, s] = b.restBounds;
  const width = Math.min(x + w, u + r) - Math.max(x, u);
  const height = Math.min(y + h, v + s) - Math.max(y, v);
  return width > 0 && height > 0 && width * height > Math.min(w * h, r * s) / 2;
}

// These are places to look, including deliberate reveals and existing repairs.
// Never infer missing paint or permission to edit from the colour or history.
export function inspectExposure(
  work: Active,
  inspect?: (site: Exposure, origins: Uint32Array, writable: Uint32Array) => void,
): Exposure[] {
  const {
    page,
    parts,
    structure: { motion },
  } = work.figure;
  if (parts.length < 2) return [];
  const scale = Math.min(1, 1024 / Math.sqrt(page.w * page.h));
  const w = Math.ceil(page.w * scale),
    h = Math.ceil(page.h * scale),
    n = w * h;
  const area = { x: 0, y: 0, w, h };
  const images = parts.map((part) => pixels(part.map));
  const project = (k: number, pose: Pose) => {
    const { mesh, layer, joint } = parts[k];
    const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    if (scale === 1) return xy;
    for (let j = 0; j < xy.length; j += 2) {
      xy[j] *= w / page.w;
      xy[j + 1] *= h / page.h;
    }
    return xy;
  };
  const rest = parts.map((_, k) => project(k, restPose(motion)));
  const owners = new Uint8Array(n),
    front = new Uint8Array(n);
  for (const [k, { mesh }] of parts.entries()) {
    const image = images[k];
    rasterize(
      { mesh, image, xy: rest[k] },
      area,
      w,
      h,
      (i, p) => {
        owners[i] = image.data[4 * p + 3] === 255 ? k + 1 : 0;
      },
      1,
    );
  }

  const board = (p: number) =>
    Math.floor((((p % w) + 0.5) * page.w) / w) +
    page.w * Math.floor(((Math.floor(p / w) + 0.5) * page.h) / h);
  const origin = new Int32Array(n),
    queue = new Uint32Array(n),
    visited = new Uint8Array(n);
  const best: Region[] = [];
  const limit = 6;
  for (const ms of [1460, blinkHoldStart(motion) + 30, 2200]) {
    const pose = sample(motion, ms);
    front.fill(0);
    visited.fill(0);
    for (const [k, { mesh }] of parts.entries()) {
      const xy = project(k, pose);
      for (let j = 0; j < mesh.triangles.length; j += 3) {
        const triangles = mesh.triangles.slice(j, j + 3);
        const inRest = restIndex(xy, rest[k], triangles, w, h);
        rasterize(
          { mesh: { ...mesh, triangles }, image: images[k], xy },
          area,
          w,
          h,
          (i) => {
            const p = inRest(i);
            origin[i] = p;
            front[i] = owners[p] > k + 1 ? k + 1 : 0;
          },
          128,
        );
      }
    }
    for (let start = 0; start < n; start++) {
      const id = front[start];
      if (!id || visited[start]) continue;
      let end = 1,
        interior = false;
      const covers = new Set<string>();
      queue[0] = start;
      visited[start] = 1;
      for (let j = 0; j < end; j++) {
        const i = queue[j];
        covers.add(parts[owners[origin[i]] - 1].layer.id);
        interior ||= i % w < w - 1 && front[i + 1] === id && front[i + w] === id && front[i + w + 1] === id;
        for (const q of [i - 1, i + 1, i - w, i + w]) {
          if (visited[q] || front[q] !== id || Math.abs((q % w) - (i % w)) > 1) continue;
          queue[end++] = q;
          visited[q] = 1;
        }
      }
      if (!interior || end < 6) continue;
      const count = Math.round((end * page.w * page.h) / n);
      if (best.length === limit && count <= best[limit - 1].pixels) continue;
      const points = queue.subarray(0, end),
        origins = points.map((i) => board(origin[i]));
      const region: Region = {
        base: parts[id - 1].layer.id,
        covers: [...covers],
        ms,
        pixels: count,
        origins,
        bounds: extent(points.map(board), page.w),
        restBounds: extent(origins, page.w),
      };
      const duplicate = best.findIndex((a) => sameSite(a, region));
      if (duplicate >= 0) {
        if (best[duplicate].pixels >= count) continue;
        best.splice(duplicate, 1);
      }
      best.push(region);
      best.sort((a, b) => b.pixels - a.pixels);
      if (best.length > limit) best.pop();
    }
  }

  // Count only the projected samples inside the very mask used by the
  // writing tool. The bounds locate the selection, not a filled rectangle.
  return best.map(({ origins, ...region }) => {
    const mask = hiddenPixels(work, region.base, region.covers);
    const allowed = origins.filter((i) => !!mask[i]);
    const site: Exposure = {
      ...region,
      writablePixels: Math.round((allowed.length * page.w * page.h) / n),
      ...(allowed.length ? { writableBounds: extent(allowed, page.w) } : {}),
    };
    inspect?.(site, origins, allowed);
    return site;
  });
}
