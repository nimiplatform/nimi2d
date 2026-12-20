import { canvas, pixels } from '../artwork';
import { extendInk } from '../occlusion';
import { revise, type Active } from '../project';
import { paintEdit } from '../redraw';
import { hasSurface, poseMesh, restPose, supportsSide, type Layer } from '../rig';
import { rasterize } from '../seam';
import type { Figure } from '../stage';
import { inspectExposure, type Exposure } from './exposure';

type Part = Figure['parts'][number];
class NoTrail extends Error {}
export type TrailSite = Pick<Exposure, 'base' | 'ms' | 'bounds' | 'restBounds'> & {
  cover: string;
  origins: Uint32Array;
  writable: Uint32Array;
  figure: Figure;
  readonly requiresOutline: boolean;
};

// Only the original pixel grid can identify both sides of the same
// contour. A rescaled, tinted or replaced surface needs an authored cut.
function aligned(work: Active, part: Part) {
  const { layer: l, joint, map } = part;
  const raw = work.original.page.layers.find((p) => p.id === l.id);
  return (
    !!raw &&
    hasSurface(joint.role) &&
    !l.paintBase &&
    (joint.width ?? 1) === 1 &&
    l.texture === map &&
    Number.isInteger(l.x) &&
    Number.isInteger(l.y) &&
    l.x >= 0 &&
    l.y >= 0 &&
    l.x + l.w <= work.page.w &&
    l.y + l.h <= work.page.h &&
    l.x === raw.x &&
    l.y === raw.y &&
    [l, raw].every((p) => p.w === l.w && p.h === l.h && p.texture.width === l.w && p.texture.height === l.h)
  );
}

export function canRepairTrail(work: Active, layerId: string) {
  if (!work.doc.generated || work.doc.kind !== 'psd') return false;
  const p = work.figure.parts.find((p) => p.layer.id === layerId);
  return !!p && aligned(work, p);
}

export function inspectTrails(work: Active, layerId?: string) {
  const sites: TrailSite[] = [];
  const revealed = inspectExposure(work, (area, origins, writable) => {
    const { base, covers, ms, bounds, restBounds } = area;
    if ((layerId && base !== layerId) || writable.length === origins.length || !canRepairTrail(work, base))
      return;
    const layer = work.figure.parts.find((p) => p.layer.id === base)!.layer;
    const current = pixels(layer.texture).data;
    const initial = pixels(work.original.page.layers.find((p) => p.id === base)!.texture).data;
    const changed = writable.filter((p) => {
      const i = offset(layer, p % work.page.w, Math.floor(p / work.page.w));
      return (
        i >= 0 &&
        initial[4 * i + 3] === 255 &&
        current[4 * i + 3] === 255 &&
        [0, 1, 2].some((c) => current[4 * i + c] !== initial[4 * i + c])
      );
    });
    // Eyelid and mouth layers use their own aperture and ink ownership.
    const surfaceOnly = covers.every((id) => {
      const part = work.figure.parts.find((p) => p.layer.id === id);
      return part && hasSurface(part.joint.role);
    });
    for (const cover of covers) {
      const top = work.figure.parts.find((p) => p.layer.id === cover);
      if (!top || !aligned(work, top)) continue;
      const alpha = pixels(top.map).data;
      const painted = changed.some(
        (p) => alpha[4 * offset(top.layer, p % work.page.w, Math.floor(p / work.page.w)) + 3] === 255,
      );
      if (!painted && !surfaceOnly) continue;
      const site = { base, cover, ms, bounds, restBounds, origins, writable, figure: work.figure };
      const available = (carry: boolean) => {
        try {
          trailPaint(work, site, carry);
          return true;
        } catch (error) {
          if (error instanceof NoTrail) return false;
          throw error;
        }
      };
      const fill = painted && available(false);
      const move = available(true);
      if (fill) (area.repairedUnder ??= []).push(cover);
      if (move) (area.outlineTo ??= []).push(cover);
      if (fill || move) sites.push({ ...site, requiresOutline: !fill });
    }
  });
  return { sites, revealed };
}

export function trailSites(work: Active, layerId: string) {
  return inspectTrails(work, layerId).sites;
}
const adjacent = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const offset = (l: Layer, x: number, y: number) =>
  x < l.x || y < l.y || x >= l.x + l.w || y >= l.y + l.h ? -1 : (y - l.y) * l.w + x - l.x;
const light = (data: Uint8ClampedArray, i: number) => data[4 * i] + 2 * data[4 * i + 1] + data[4 * i + 2];

function connected(stroke: ReadonlyMap<number, unknown>, j: number, w: number) {
  return [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1].some(
    d => Math.abs(((j + d) % w) - (j % w)) <= 1 && stroke.has(j + d),
  );
}

export function trailPaint(work: Active, site: Omit<TrailSite, 'requiresOutline'>, carryOutline: boolean) {
  if (site.figure !== work.figure) throw new Error('画面已改变，请重新查看残影。');
  const {
    parts,
    structure: { motion },
  } = work.figure;
  const under = parts.findIndex((p) => p.layer.id === site.base);
  const lower = parts[under],
    upper = parts.find((p) => p.layer.id === site.cover)!;
  const base = lower.layer,
    front = upper.layer;
  const pose = restPose(motion);
  const at = (p: Part) => poseMesh(p.mesh, p.layer, p.joint, pose, motion.leftCorrection);
  for (const part of [lower, upper]) {
    const map = at(part),
      { x, y, w, h } = part.layer;
    if (map.some((v, k) => v !== Math.fround(k % 2 ? y + part.mesh.uv[k] * h : x + part.mesh.uv[k] * w)))
      throw new NoTrail('请在未移动、未缩放的原画图层上修补残影。');
  }
  const ink = pixels(base.texture),
    top = pixels(front.texture);
  const original = (l: Layer) => pixels(work.original.page.layers.find((p) => p.id === l.id)!.texture).data;
  const saved = original(base),
    other = original(front);
  const { width: w, height: h, data } = ink;
  const flags = new Uint8Array(w * h);
  const blocked = 1,
    untouched = 2,
    repaired = 3;
  // Exclude every other owner, even a translucent stroke under the hand.
  for (const p of parts.slice(under + 1)) {
    if (p === upper) continue;
    rasterize(
      { image: pixels(p.map), mesh: p.mesh, xy: at(p) },
      base,
      w,
      h,
      (i) => {
        flags[i] = blocked;
      },
      1,
    );
  }
  const coords = (p: number) => [p % work.page.w, Math.floor(p / work.page.w)];
  const originalPaint = (i: number) => [0, 1, 2, 3].every((k) => data[4 * i + k] === saved[4 * i + k]);
  const valid = (i: number) => i >= 0 && !flags[i] && data[4 * i + 3] === 255 && saved[4 * i + 3] === 255;
  // Texture padding can lie outside the actual foreground triangles.
  // Only move strokes that the existing mesh can draw at their original position.
  const drawable = new Uint8Array(front.w * front.h);
  rasterize(
    { image: top, mesh: upper.mesh, xy: at(upper) },
    front,
    front.w,
    front.h,
    (i, j) => {
      if (i === j) drawable[i] = 1;
    },
    0,
  );
  const opaque = (u: number, v: number) => {
    const i = offset(front, u, v);
    return !!drawable[i] && top.data[4 * i + 3] === 255;
  };
  const distance = new Int16Array(w * h).fill(-1),
    queue = new Uint32Array(w * h);
  let end = 0;
  // Only take colour from the existing repair on this very reveal. A
  // provider mask never expands, and its original return is never reread.
  for (const p of site.writable) {
    const [x, y] = coords(p),
      i = offset(base, x, y);
    if (!valid(i)) continue;
    flags[i] = blocked;
    if (originalPaint(i) || !opaque(x, y)) continue;
    distance[i] = 0;
    queue[end++] = i;
  }
  if (!end) {
    // Before any underpainting, the cut may have extended a dark contour
    // under its neighbour. Only an explicit two-layer move can preserve
    // that original stroke. Never treat a newly drawn layer as a donor.
    if (!carryOutline) throw new NoTrail('此处没有补色，可以试试「让轮廓跟随前景」。');
    const layers = work.original.page.layers;
    const first = layers.findIndex((l) => l.id === base.id);
    if (!work.doc.generated || work.doc.kind !== 'psd' || first < 0 ||
        layers.findIndex((l) => l.id === front.id) <= first)
      throw new NoTrail('请选择原始分层中已有的下层和前景。');
    const frontInk = new Uint32Array(top.data.buffer);
    const surface = new Uint32Array(other.buffer);
    const pigment = new Uint32Array(data.buffer);
    const prior = new Uint32Array(saved.buffer);
    const copies = new Map<number, { target: number; donor: number; edge: number }>();
    const unalteredBank = (u: number, v: number) => {
      const t = offset(front, u, v), i = offset(base, u, v);
      return valid(i) && originalPaint(i) && (t < 0 || (!top.data[4 * t + 3] && !other[4 * t + 3]));
    };
    const difference = (r: number, s: number) =>
      Math.max(...[0, 1, 2].map(c => Math.abs(saved[4 * r + c] - saved[4 * s + c])));
    const exposed = new Set(site.origins);
    for (const p of site.origins) {
      const [x, y] = coords(p), i = offset(base, x, y), a = offset(front, x, y);
      if (!valid(i) || !originalPaint(i) || !opaque(x, y) || frontInk[a] !== surface[a]) continue;
      for (const [dx, dy] of adjacent) {
        const u = x + dx, v = y + dy, j = offset(base, u, v), target = offset(front, u, v);
        if (!unalteredBank(u, v) || prior[j] !== prior[i]) continue;
        // A centre sample on an outside triangle does not prove the
        // full texel is covered in a multisampled neutral render.
        if (![-1, 0, 1].every(row => [-1, 0, 1].every(col => drawable[offset(front, u + col, v + row)])))
          continue;
        // Compare the change across the original two-texel sampling
        // band with the next two texels on that same exposed surface.
        if (![1, 2, 3, 4].every(k => unalteredBank(u + dx * k, v + dy * k))) continue;
        const step = j - i, donor = j + 2 * step;
        if (light(saved, j) >= light(saved, donor) || light(saved, j) > light(saved, j + step)) continue;
        const variation = difference(donor, donor + step) + difference(donor + step, donor + 2 * step);
        if (variation >= difference(j, donor)) continue;
        copies.set(j, { target, donor, edge: i });
      }
    }
    let moved = false;
    for (const [j, { target, donor, edge }] of copies) {
      if (!connected(copies, j, w)) continue;
      frontInk[target] = prior[j];
      pigment[j] = pigment[edge] = prior[donor];
      // The cut's second copied texel can remain visible behind the
      // moved stroke. Only follow the identical copy on this same reveal.
      const deep = 2 * edge - j;
      const x = base.x + deep % w, y = base.y + Math.floor(deep / w);
      const t = offset(front, x, y);
      if (Math.abs(deep % w - edge % w) <= 1 && valid(deep) && originalPaint(deep) &&
        prior[deep] === prior[j] && opaque(x, y) && frontInk[t] === surface[t] && exposed.has(y * work.page.w + x))
        pigment[deep] = prior[donor];
      moved = true;
    }
    if (!moved) throw new NoTrail('没有能随前景移动的独立轮廓线。');
    return [{ layer: base, image: ink }, { layer: front, image: top }];
  }
  const transfer = new Map<number, number>();
  for (const p of site.origins) {
    const [x, y] = coords(p),
      i = offset(base, x, y);
    if (!valid(i) || !opaque(x, y)) continue;
    const inside = [-1, 0, 1].every((v) => [-1, 0, 1].every((u) => opaque(x + u, y + v)));
    if (!originalPaint(i)) {
      // The artist may already have applied just the inner repair.
      // Its colours are immutable, but can still lead us to the edge.
      if (inside) flags[i] = repaired;
      continue;
    }
    if (!inside && !carryOutline) continue;
    if (!inside) {
      // A dark ridge can belong to either surface. An assistant's
      // proposal to move it always needs the author's review.
      for (const [dx, dy] of adjacent) {
        const u = x + dx,
          v = y + dy,
          a = offset(front, u, v),
          j = offset(base, u, v),
          k = offset(base, u + dx, v + dy);
        if (
          !drawable[a] ||
          top.data[4 * a + 3] ||
          other[4 * a + 3] ||
          !valid(j) ||
          !valid(k) ||
          !originalPaint(j) ||
          opaque(u + dx, v + dy)
        )
          continue;
        if (light(data, j) >= light(data, k) || light(data, j) >= light(top.data, offset(front, x, y)))
          continue;
        transfer.set(j, a);
      }
    }
    flags[i] = untouched;
  }
  for (const j of transfer.keys()) {
    // A lone dark fabric dot next to the edge is not an outline.
    if (connected(transfer, j, w)) flags[j] = untouched;
  }
  // Reach an already repaired rim from this very patch before
  // expanding onto untouched pixels. A detached edit is never a donor.
  function spread(target: typeof untouched | typeof repaired) {
    for (let n = 0; n < end; n++) {
      const i = queue[n];
      for (const j of [i - 1, i + 1, i - w, i + w]) {
        if (flags[j] !== target || distance[j] >= 0 || Math.abs((i % w) - (j % w)) > 1) continue;
        queue[end++] = j;
        distance[j] = target === repaired ? 0 : distance[i] + 1;
        if (target === untouched) data.copyWithin(4 * j, 4 * i, 4 * i + 4);
      }
    }
  }
  const seeds = end;
  spread(repaired);
  const start = end;
  spread(untouched);
  const band = queue.subarray(start, end);
  if (carryOutline) {
    // The replacement and the visible cloth can be very different colours.
    // Where the moving stroke left a seam, feather into unedited pigment
    // on the same layer. Never sample through the stroke or a third layer.
    for (const i of band) {
      const x = base.x + (i % w),
        y = base.y + Math.floor(i / w);
      for (const [dx, dy] of adjacent) {
        const u = x + dx,
          v = y + dy;
        const j = offset(base, u, v);
        const a = offset(front, u, v);
        if (!valid(j) || !originalPaint(j) || top.data[4 * a + 3] || other[4 * a + 3]) continue;
        distance[j] = 0;
      }
    }
  }
  extendInk(ink, distance, band);
  if (!band.some((i) => !originalPaint(i))) {
    if (start > seeds && !carryOutline)
      throw new NoTrail('下层已有补色。仍有残影时，可试试「让轮廓跟随前景」。');
    throw new NoTrail('该位置没有相连的残边可补。');
  }
  const changes = [{ layer: base, image: ink }];
  if (carryOutline) {
    let count = 0;
    for (const [j, a] of transfer) {
      if (distance[j] < 0 || originalPaint(j)) continue;
      top.data.set(saved.subarray(4 * j, 4 * j + 4), 4 * a);
      count++;
    }
    if (!count) throw new NoTrail('没有能随前景移动的独立轮廓线。可只修补下层。');
    changes.push({ layer: front, image: top });
  }
  return changes;
}

export async function repairTrail(work: Active, site: TrailSite, mode: 'fill' | 'move' | 'proposeMove') {
  const changes = trailPaint(work, site, mode !== 'fill');
  const edits = await Promise.all(
    changes.map(async ({ layer, image }) => {
      const texture = canvas(image.width, image.height);
      texture.getContext('2d')!.putImageData(image, 0, 0);
      const edit = await paintEdit(
        { ...layer, texture },
        layer,
        work.figure.structure.bindings.get(layer.id)!,
      );
      if (layer.id === site.cover) {
        if (supportsSide(edit.settings.role)) edit.keepGrid = true;
        if (mode === 'proposeMove') edit.outlineFrom = site.base;
      }
      return edit;
    }),
  );
  const next = await revise(work, edits);
  const issue = next.figure.issues.find((msg) => !work.figure.issues.includes(msg));
  if (issue) throw new Error(issue);
  return next;
}
