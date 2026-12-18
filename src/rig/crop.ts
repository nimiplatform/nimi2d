import { pixels } from './artwork';
import { center, neutral, poseMesh, type Joint, type Mesh } from './rig';
import { rasterize, type Raster } from './seam';
import type { Figure } from './stage';

type Drawing = Pick<Figure, 'page' | 'parts'>;
type Span = { start: number; end: number };
type Contact = Span & { part: Drawing['parts'][number] };
type Hem = NonNullable<Joint['hem']>;

// A paint layer can disappear behind the hand and return below it.
// Follow connected runs of torso and clothing down every source row,
// but require real body ink at both ends and in the visible final cut.
export function bottomContact({ page, parts }: Drawing) {
  if (parts.some((p) => p.joint.role === 'leg')) return;
  const bodies = parts.filter((p) => p.joint.role === 'body');
  if (!bodies.some(({ layer }) => layer.y + layer.h >= page.h)) return;
  const trunk = bodies.map((p) => p.layer).sort((a, b) => b.w * b.h - a.w * a.h)[0];
  const w = Math.ceil(page.w);
  const [mid, topOfBand] = center(trunk);
  const h = Math.ceil(page.h - topOfBand);
  if (h < 2 || h > Math.ceil(page.h) || mid < 0 || mid >= page.w) return;
  const region = { x: 0, y: page.h - h, w: page.w, h };
  const ink = new Uint8Array(w * h);
  const top = new Uint16Array(w);
  const spans: Contact[] = [];
  const last = (h - 1) * w;
  for (const [i, part] of parts.entries()) {
    const { layer, joint, mesh, map } = part;
    if (layer.y + layer.h <= region.y) continue;
    const body = joint.role === 'body';
    const clothing = body || ['arm', 'sleeve', 'collar'].includes(joint.role);
    const edge = new Uint8Array(w);
    const xy = poseMesh(mesh, layer, joint, neutral, 0);
    rasterize(
      { mesh, xy, image: pixels(map) },
      region,
      w,
      h,
      (q) => {
        if (body) ink[q] = 2;
        else if (clothing && q >= w && !ink[q]) ink[q] = 1;
        if (q < last) return;
        top[q - last] = clothing ? i + 1 : 0;
        edge[q - last] = Number(clothing);
      },
      128,
    );
    for (let x = 0; x < w; ) {
      if (!edge[x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < w && edge[x]) x++;
      spans.push({ part, start, end: x });
    }
  }

  let widest = 0;
  for (let row = 0; row <= last; row += w) {
    let width = 0;
    for (let x = 0; x < w; ) {
      if (!ink[row + x]) {
        x++;
        continue;
      }
      const start = x;
      let linked = row === 0;
      let body = 0;
      while (x < w && ink[row + x]) {
        const up = row + x - w;
        if (ink[up] || (x && ink[up - 1]) || (x + 1 < w && ink[up + 1])) linked = true;
        if (ink[row + x] === 2) body++;
        x++;
      }
      if (linked) width += body;
      else ink.fill(0, row + start, row + x);
    }
    // Two disconnected sleeves at the sides cannot bridge a missing
    // strip of torso. An actual crossing arm can conceal its middle.
    if (!width && !ink[row + Math.floor(mid)]) return;
    widest = Math.max(widest, width);
  }

  const runs: Span[] = [];
  const targets = new Map<string, Hem>();
  let visibleTrunk = 0;
  for (let x = 0; x < w; ) {
    if (!top[x]) {
      x++;
      continue;
    }
    const start = x;
    let support = 0,
      visible = 0;
    const front = new Set<number>();
    while (x < w && top[x]) {
      const i = top[x] - 1;
      if (ink[last + x] === 2) {
        support++;
        if (parts[i].joint.role === 'body') visible++;
        if (parts[i].layer === trunk) visibleTrunk++;
      }
      front.add(i);
      x++;
    }
    if (visible < 2 || support < Math.max(2, widest / 2)) continue;
    runs.push({ start, end: x });
    for (const i of front) {
      const { layer, joint, mesh } = parts[i];
      if (!['arm', 'sleeve'].includes(joint.role) || joint.follow || layer.y + layer.h !== page.h) continue;
      const rows = new Set<number>();
      const origin = poseMesh(mesh, layer, joint, neutral, 0);
      for (let k = 1; k < origin.length; k += 2) rows.add(page.h - origin[k]);
      const [bottom, row, next] = Array.from(rows).sort((a, b) => a - b);
      if (bottom !== 0 || !row) continue;
      targets.set(layer.id, {
        bottom: page.h,
        origin,
        step: Math.max(row, (next ?? row) - row),
        min: -Infinity,
        max: Infinity,
      });
    }
  }
  // One continuous costume can branch before the frame cuts through it.
  // Its visible branches still establish a crop, but they do not define
  // a continuous surface that could bridge the intentional opening.
  if (!runs.length && visibleTrunk < Math.max(2, widest / 2)) return;

  // Keep one texel of contact. Two moving neighbours must share the
  // available slip rather than each consuming the entire overlap.
  for (const a of spans) {
    const hem = targets.get(a.part.layer.id);
    if (!hem) continue;
    let left = -Infinity,
      right = -Infinity;
    for (const b of spans) {
      if (a.part === b.part) continue;
      const share = targets.has(b.part.layer.id) ? 2 : 1;
      if (b.start < a.start && b.end >= a.start && b.end <= a.end)
        left = Math.max(left, (b.end - a.start - 1) / share, 0);
      if (b.end > a.end && b.start <= a.end && b.start >= a.start)
        right = Math.max(right, (a.end - b.start - 1) / share, 0);
    }
    if (left >= 0) hem.max = Math.min(hem.max, left);
    if (right >= 0) hem.min = Math.max(hem.min, -right);
  }
  return { runs, targets };
}

export function bottomCrop(figure: Drawing): string[] {
  return Array.from(bottomContact(figure)?.targets.keys() ?? []);
}

export function brokenCut(page: Drawing['page'], posed: Raster[], runs: Span[]) {
  const edge = { x: 0, y: page.h - 1, w: page.w, h: 1 };
  const filled = new Uint8Array(Math.ceil(page.w));
  for (const part of posed)
    rasterize(
      part,
      edge,
      filled.length,
      1,
      (x) => {
        filled[x] = 1;
      },
      128,
    );
  return runs.some(({ start, end }) => {
    let x = start;
    while (x < end && !filled[x]) x++;
    if (x === end) return true;
    while (x < end && filled[x]) x++;
    while (x < end && !filled[x]) x++;
    return x < end;
  });
}

export function folded(mesh: Mesh, xy: Float32Array) {
  const { triangles, rest } = mesh;
  for (let k = 0; k < triangles.length; k += 3) {
    const a = 2 * triangles[k],
      b = 2 * triangles[k + 1],
      c = 2 * triangles[k + 2];
    const area = (v: ArrayLike<number>) =>
      (v[b] - v[a]) * (v[c + 1] - v[a + 1]) - (v[b + 1] - v[a + 1]) * (v[c] - v[a]);
    if (area(rest) * area(xy) <= 0) return true;
  }
  return false;
}
