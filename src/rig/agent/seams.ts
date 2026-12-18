import { pixels } from '../artwork';
import { poseMesh, sample, blinkHoldStart, type Mesh } from '../rig';
import { rasterize } from '../seam';
import type { Figure } from '../stage';

export type SeamRisk = {
  kind: 'gap' | 'slip' | 'fold';
  layers: string[];
  ms: number;
  bounds: [number, number, number, number];
  // Opening or separation in artwork pixels, or exposed folded area in px².
  magnitude: number;
};

type Face = { part: number; mesh: Mesh; a: number; b: number; c: number };
type Frame = { xy: Float32Array[]; front: Uint32Array; area: Float64Array; overlap?: Map<number, number> };
export type Overlap = { layers: [string, string]; restPx: number; at1460Px: number };
type Point = [number, number];

// Follow a painted sample on its own triangle, including the effect of
// skinning, clothing and any rigid follow chain.
function project(i: number, { part, a, b, c }: Face, width: number, rest: Frame, now: Frame): Point {
  const xy = rest.xy[part],
    moved = now.xy[part];
  const dx = (i % width) + 0.5 - xy[a],
    dy = Math.floor(i / width) + 0.5 - xy[a + 1];
  const area = rest.area[rest.front[i]];
  const u = (dx * (xy[c + 1] - xy[a + 1]) - dy * (xy[c] - xy[a])) / area;
  const v = (dy * (xy[b] - xy[a]) - dx * (xy[b + 1] - xy[a + 1])) / area;
  const axis = (k: number) => (1 - u - v) * moved[a + k] + u * moved[b + k] + v * moved[c + k];
  return [axis(0), axis(1)];
}

// Keep distinct places to inspect. A single slipping cuff, for instance,
// can appear in several contacts and can expose both paint and gaps.
function samePlace(a: SeamRisk, b: SeamRisk) {
  if (a.layers.length === b.layers.length && a.layers.every((id) => b.layers.includes(id))) return true;
  if (a.kind !== b.kind) return false;
  const [x, y, w, h] = a.bounds,
    [u, v, r, s] = b.bounds;
  const width = Math.min(x + w, u + r) - Math.max(x, u);
  const height = Math.min(y + h, v + s) - Math.max(y, v);
  return width > 0 && height > 0 && width * height > Math.min(w * h, r * s) / 2;
}

// These are places to inspect, not automatic failures. A lifted arm can
// deliberately uncover the background or cross another painted surface.
export function inspectSeams(figure: Figure, overlaps?: Overlap[]): SeamRisk[] {
  const {
    page,
    parts,
    structure: { motion },
  } = figure;
  // The moving-edge detector starts from intact neighbours. A break
  // already present at rest must also be shown on the comparison sheet.
  const structural: SeamRisk[] = [];
  if (figure.neck) {
    const { ms, layers, gap } = figure.neck;
    structural.push({
      kind: 'gap',
      layers,
      ms,
      magnitude: Math.round(gap.pixels * 10) / 10,
      bounds: gap.bounds,
    });
  }
  const moving = parts.map(({ joint }) => !!joint.follow || joint.role === 'arm' || joint.role === 'sleeve');
  if (!moving.some(Boolean)) return structural;
  const scale = Math.min(1, 512 / Math.max(page.w, page.h));
  const w = Math.ceil(page.w * scale),
    h = Math.ceil(page.h * scale);
  const plane = { x: 0, y: 0, w, h };
  const images = parts.map((p) => pixels(p.map));
  const faces: Face[] = [];
  for (const [part, { mesh }] of parts.entries()) {
    for (let i = 0; i < mesh.triangles.length; i += 3) {
      const triangles = mesh.triangles.slice(i, i + 3);
      const [a, b, c] = triangles.map((i) => 2 * i);
      faces.push({ part, mesh: { ...mesh, triangles }, a, b, c });
    }
  }
  function frame(ms: number): Frame {
    const pose = sample(motion, ms);
    const xy = parts.map(({ layer, mesh, joint }) => {
      const points = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
      for (let i = 0; i < points.length; i++) points[i] *= scale;
      return points;
    });
    const front = new Uint32Array(w * h),
      area = new Float64Array(faces.length + 1);
    const overlap = overlaps && (ms === 0 || ms === 1460) ? new Map<number, number>() : undefined;
    for (const [n, { part, mesh, a, b, c }] of faces.entries()) {
      const p = xy[part];
      area[n + 1] = (p[b] - p[a]) * (p[c + 1] - p[a + 1]) - (p[c] - p[a]) * (p[b + 1] - p[a + 1]);
      rasterize(
        { mesh, image: images[part], xy: p },
        plane,
        w,
        h,
        (i) => {
          // Count contact with the surface immediately underneath. A gap
          // beside the wrist says nothing about where the cuff meets it.
          if (overlap && front[i]) {
            const below = faces[front[i] - 1].part;
            if (below !== part && (moving[below] || moving[part])) {
              const pair = below * parts.length + part;
              overlap.set(pair, (overlap.get(pair) ?? 0) + 1);
            }
          }
          front[i] = n + 1;
        },
        128,
      );
    }
    return { xy, front, area, overlap };
  }

  const rest = frame(0);
  const best = new Map<string, { risk: SeamRisk; score: number }>();
  for (const ms of [1460, blinkHoldStart(motion) + 30, 2200]) {
    const now = frame(ms);
    if (overlaps && rest.overlap && now.overlap) {
      for (const [pair, n] of rest.overlap) {
        const a = parts[Math.floor(pair / parts.length)],
          b = parts[pair % parts.length];
        overlaps.push({
          layers: [a.layer.id, b.layer.id],
          restPx: Math.round(n / (scale * scale)),
          at1460Px: Math.round((now.overlap.get(pair) ?? 0) / (scale * scale)),
        });
      }
    }
    const hits = new Map<
      string,
      {
        layers: number[];
        kind: SeamRisk['kind'];
        n: number;
        sum: number;
        x: number;
        y: number;
        right: number;
        bottom: number;
      }
    >();
    function mark(
      kind: SeamRisk['kind'],
      a: number,
      b: number,
      x: number,
      y: number,
      u: number,
      v: number,
      amount: number,
    ) {
      const key = kind + ':' + Math.min(a, b) + ':' + Math.max(a, b);
      const hit = hits.get(key) ?? {
        kind,
        layers: a === b ? [a] : [a, b],
        n: 0,
        sum: 0,
        x: w,
        y: h,
        right: 0,
        bottom: 0,
      };
      hit.n++;
      hit.sum += amount;
      hit.x = Math.min(hit.x, x, u);
      hit.y = Math.min(hit.y, y, v);
      hit.right = Math.max(hit.right, x, u);
      hit.bottom = Math.max(hit.bottom, y, v);
      hits.set(key, hit);
    }
    const owner = (x: number, y: number) => faces[now.front[Math.floor(y) * w + Math.floor(x)] - 1]?.part;
    function edge(i: number, j: number) {
      const a = faces[rest.front[i] - 1],
        b = faces[rest.front[j] - 1];
      if (!b || a.part === b.part || !(moving[a.part] || moving[b.part])) return;
      const [x, y] = project(i, a, w, rest, now);
      const [u, v] = project(j, b, w, rest, now);
      if (Math.min(x, u) < 0 || Math.min(y, v) < 0 || Math.max(x, u) >= w || Math.max(y, v) >= h) return;
      const distance = Math.hypot(u - x, v - y);
      if (distance < 4 || (owner(x, y) !== a.part && owner(u, v) !== b.part)) return;
      // Follow both directions at the boundary. The newly exposed strip
      // can be empty or filled with hidden paint from another surface.
      const steps = Math.min(32, Math.ceil(distance));
      let gap = 0,
        run = 0;
      for (let k = 1; k < steps; k++) {
        if (owner(x + ((u - x) * k) / steps, y + ((v - y) * k) / steps) === undefined) run++;
        else run = 0;
        gap = Math.max(gap, run);
      }
      if (gap >= 2) mark('gap', a.part, b.part, x, y, u, v, (gap * distance) / steps);
      else mark('slip', a.part, b.part, x, y, u, v, distance - 1);
    }
    for (let i = 0; i < now.front.length; i++) {
      const id = now.front[i];
      if (id && now.area[id] * rest.area[id] < 0) {
        const layer = faces[id - 1].part,
          x = i % w,
          y = Math.floor(i / w);
        if (moving[layer]) mark('fold', layer, layer, x, y, x + 1, y + 1, 1);
      }
      if (!rest.front[i]) continue;
      if (i % w < w - 1) edge(i, i + 1);
      if (i + w < now.front.length) edge(i, i + w);
    }
    for (const [key, hit] of hits) {
      const { kind, n, sum } = hit;
      if (n < 6) continue;
      const magnitude = kind === 'fold' ? n / (scale * scale) : sum / (n * scale);
      const score = kind === 'fold' ? n : sum;
      if (score <= (best.get(key)?.score ?? 0)) continue;
      const x = Math.max(0, Math.floor((hit.x - 1) / scale));
      const y = Math.max(0, Math.floor((hit.y - 1) / scale));
      const right = Math.min(page.w, Math.ceil((hit.right + 1) / scale));
      const bottom = Math.min(page.h, Math.ceil((hit.bottom + 1) / scale));
      const risk: SeamRisk = {
        kind,
        ms,
        layers: hit.layers.map((i) => parts[i].layer.id),
        magnitude: Math.round(magnitude * 10) / 10,
        bounds: [x, y, right - x, bottom - y],
      };
      best.set(key, { risk, score });
    }
  }
  const ranked = [...best.values()].sort((a, b) => b.score - a.score);
  const selected: typeof ranked = [];
  const first = (kind: SeamRisk['kind']) => ranked.find((entry) => entry.risk.kind === kind);
  for (const entry of [first('fold'), first('gap'), ...ranked]) {
    if (entry && !selected.some((chosen) => samePlace(chosen.risk, entry.risk))) selected.push(entry);
    if (selected.length + structural.length === 5) break;
  }
  return [...structural, ...selected.sort((a, b) => b.score - a.score).map(({ risk }) => risk)];
}
