import { center, neutral, upperBodyShift, type Pose, type Box, type Mesh } from './rig';

export type SeamLayer = {
  part: 'face' | 'body' | 'collar';
  xy: Float32Array;
  mesh: Mesh;
  image: Pick<ImageData, 'data' | 'width' | 'height'>;
};

export type Raster = Pick<SeamLayer, 'mesh' | 'image' | 'xy'>;
export function rasterize(
  { mesh: { triangles, uv }, image, xy }: Raster,
  region: Box,
  width: number,
  height: number,
  paint: (target: number, source: number) => void,
  minAlpha = 100,
) {
  const { x: left, y: top } = region;
  const w = width,
    h = height,
    sx = w / region.w,
    sy = h / region.h;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = 2 * triangles[i],
      b = 2 * triangles[i + 1],
      c = 2 * triangles[i + 2];
    const ax = (xy[a] - left) * sx,
      ay = (xy[a + 1] - top) * sy;
    const bx = (xy[b] - left) * sx,
      by = (xy[b + 1] - top) * sy;
    const cx = (xy[c] - left) * sx,
      cy = (xy[c + 1] - top) * sy;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-6) continue;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const x1 = Math.min(w, Math.ceil(Math.max(ax, bx, cx)));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const y1 = Math.min(h, Math.ceil(Math.max(ay, by, cy)));
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) {
        const r = ((x + 0.5 - ax) * (cy - ay) - (y + 0.5 - ay) * (cx - ax)) / area;
        const s = ((bx - ax) * (y + 0.5 - ay) - (by - ay) * (x + 0.5 - ax)) / area;
        if (r < 0 || s < 0 || r + s > 1) continue;
        const u = (1 - r - s) * uv[a] + r * uv[b] + s * uv[c];
        const v = (1 - r - s) * uv[a + 1] + r * uv[b + 1] + s * uv[c + 1];
        const row = Math.min(image.height - 1, Math.floor(v * image.height));
        const col = Math.min(image.width - 1, Math.floor(u * image.width));
        const sample = row * image.width + col;
        if (image.data[sample * 4 + 3] >= minAlpha) paint(y * w + x, sample);
      }
  }
}

// A projecting chin can look down onto the scenery beside a sloping shoulder.
// Require a hole inside the strip or a gap running across both sides.
function confirmedOpening(
  gaps: { start: number; rows: number }[],
  face: Uint8Array,
  torso: Uint8Array,
  w: number,
) {
  if (!gaps.length) return 0;
  const seen = new Uint8Array(face.length);
  // Measure the largest proven gap even when the same strip includes a
  // longer run off the silhouette. Visit each connected opening once.
  for (const { start, rows } of gaps.sort((a, b) => b.rows - a.rows)) {
    if (seen[start]) continue;
    const queue = [start];
    seen[start] = 1;
    let left = false,
      right = false,
      clipped = false;
    const add = (p: number) => {
      if (seen[p] || face[p] || torso[p]) return;
      seen[p] = 1;
      queue.push(p);
    };
    for (const p of queue) {
      if (p % w === 0) left = true;
      else add(p - 1);
      if (p % w === w - 1) right = true;
      else add(p + 1);
      if (p < w) clipped = true;
      else add(p - w);
      if (p >= face.length - w) clipped = true;
      else add(p + w);
    }
    const enclosed = !left && !right;
    if (!clipped && (enclosed || (left && right))) return rows;
  }
  return 0;
}

// Check the actual deformed contact strip. Keep hair and decorative shadows
// out of this raster; they can conceal a hole in the neck in a full render.
export function neckGap(head: Box, layers: SeamLayer[], pose: Pose = neutral) {
  const [dx, dy] = upperBodyShift(head, pose);
  const w = Math.min(96, Math.max(6, Math.ceil(head.w * 0.15)));
  const h = Math.min(256, Math.max(12, Math.ceil(head.h * 0.54)));
  const left = center(head)[0] + dx - 0.075 * head.w;
  const top = head.y + dy + 0.68 * head.h;
  const face = new Uint8Array(w * h),
    torso = new Uint8Array(w * h);
  for (const layer of layers) {
    const dst = layer.part === 'face' ? face : torso;
    rasterize(layer, { x: left, y: top, w: head.w * 0.15, h: head.h * 0.54 }, w, h, (index) => {
      dst[index] = 1;
    });
  }
  let widest = 0;
  const gaps: { start: number; rows: number }[] = [];
  for (let x = 0; x < w; x++) {
    let chin = h - 1;
    while (chin >= 0 && !face[chin * w + x]) chin--;
    if (chin < 0) continue;
    let next = chin + 1;
    while (next < h && !torso[next * w + x]) next++;
    const rows = next - chin - 1;
    widest = Math.max(widest, rows);
    if (rows > 1 && next < h) gaps.push({ start: (chin + 1) * w + x, rows });
  }
  // Decisions use the same sampled strip at every resolution. Show its
  // height in artwork pixels, with room to see both sides of the joint.
  const bounds: [number, number, number, number] = [head.x, head.y + 0.68 * head.h, head.w, head.h * 0.54];
  const confirmed = confirmedOpening(gaps, face, torso, w);
  const rows = confirmed || widest;
  return { rows, pixels: (rows * bounds[3]) / h, bounds, confirmed: confirmed > 0 };
}

type Surface = { layer: Box; image: SeamLayer['image'] };

const rows = 32;
const shoulderRows = Math.ceil(rows * 0.68);
export const sleeveSeamRows = Object.freeze(Array.from({ length: rows }, (_, i) => (i + 0.5) / rows));

// Measure overlap on the original painted surfaces, excluding hair and skin
// on the moving arm. Pin only the inner seam. The cuff and outer edge remain
// free, including when the author changes the width and topology.
export function sleeveWeights(
  sleeve: Surface,
  torso: Surface[],
  mesh: Mesh,
  side: number,
  held = false,
): Float32Array {
  const { layer: l, image } = sleeve;
  const seam: { v: number; inner: number; width: number }[] = [];
  const opaque = (s: Surface, x: number, y: number) => {
    const u = Math.floor(((x - s.layer.x) * s.image.width) / s.layer.w);
    const v = Math.floor(((y - s.layer.y) * s.image.height) / s.layer.h);
    return (
      u >= 0 &&
      v >= 0 &&
      u < s.image.width &&
      v < s.image.height &&
      s.image.data[(v * s.image.width + u) * 4 + 3] >= 128
    );
  };
  const direction = (u: number) => (side > 0 ? u : 1 - u);
  // A drape centred over the arm can cover the entire sleeve without
  // joining it to the torso. Only the inboard surfaces support the seam.
  const inboard = l.x + l.w * direction(0);
  const supports = torso.filter((s) => (center(s.layer)[0] - inboard) * side < 0);
  // A raised arm can put the armpit below the cuff. Trace the same
  // inboard edge to the tip only if it narrows onto the shirt. A hanging
  // cuff or an arm passing in front of the torso must still swing.
  let shoulder: { base: Surface; inner: number; outer: number } | undefined;
  const taper: typeof seam = [];
  for (const [row, v] of sleeveSeamRows.entries()) {
    const y = l.y + l.h * v;
    const at = (pixel: number) => l.x + l.w * direction((pixel + 0.5) / image.width);
    let inner = -1,
      outer = -1,
      contact = -1;
    for (let j = 0; j < image.width; j++) {
      const x = at(j);
      if (!opaque(sleeve, x, y)) continue;
      if (inner < 0) inner = j;
      outer = j;
      if (row < shoulderRows && contact < 0 && supports.some((s) => opaque(s, x, y))) contact = j;
    }
    if (row < shoulderRows) {
      if (contact < 0 || contact > (inner + outer) / 2) continue;
      seam.push({ v, inner, width: outer - inner + 1 });
      if (row === shoulderRows - 1) {
        if (held) break;
        const base = supports.find((s) => opaque(s, at(inner), y) && !opaque(s, at(outer), y));
        if (!base) break;
        shoulder = { base, inner, outer };
      }
      continue;
    }
    if (!shoulder || inner < (taper.at(-1)?.inner ?? shoulder.inner) || !opaque(shoulder.base, at(inner), y))
      break;
    // Keep the falloff wide enough to bind the triangles around a tip
    // that narrows to less than a single mesh cell.
    taper.push({ v, inner, width: shoulder.outer - shoulder.inner + 1 });
    if (
      row === rows - 1 &&
      inner > shoulder.inner &&
      outer < shoulder.outer &&
      opaque(shoulder.base, at(Math.floor((inner + outer) / 2)), y)
    )
      seam.push(...taper);
  }
  const weight = new Float32Array(mesh.uv.length / 2);
  const fade = (x: number) => (x <= 0 ? 1 : x >= 1 ? 0 : 1 - x * x * (3 - 2 * x));
  for (let i = 0; i < weight.length; i++) {
    const u = direction(mesh.uv[2 * i]) * image.width - 0.5,
      v = mesh.uv[2 * i + 1];
    for (const contact of seam) {
      // A slanted sleeve's bounds may span several times the painted width.
      // Fade within its inner half so the outer edge follows the arm.
      const dv = Math.abs(contact.v - v);
      const across = (u - contact.inner) / contact.width;
      weight[i] = Math.max(weight[i], fade((dv - 0.035) / 0.23) * fade(2 * across));
    }
  }
  return weight;
}

// Center of the author's closed stroke, measured in layer coordinates
// relative to its midpoint. The two sides of the face need not match.
export function eyelidOffsets({ width, height, data }: SeamLayer['image']) {
  const samples = new Float32Array(width);
  // A crease may share the closed-eye layer. Follow one continuous band
  // from the middle out, leaving the full artwork intact for rendering.
  const middle = Math.floor(width / 2);
  for (const direction of [-1, 1]) {
    let previous: number | undefined;
    for (let x = middle; x >= 0 && x < width; x += direction) {
      let sum = 0,
        weight = 0,
        best = 0,
        center = 0;
      for (let y = 0; y <= height; y++) {
        const alpha = y === height ? 0 : data[(y * width + x) * 4 + 3];
        if (alpha) {
          sum += alpha * (y + 0.5);
          weight += alpha;
        } else if (weight) {
          const candidate = sum / weight;
          const distance = previous === undefined ? 0 : Math.abs(candidate - previous);
          const score = weight / (1 + distance);
          if (score > best) {
            best = score;
            center = candidate;
          }
          weight = sum = 0;
        }
      }
      if (best) {
        samples[x] = center / height - 0.5;
        previous = center;
      }
    }
  }
  return samples;
}

// Delaunay completes the convex hull. Long faces across concave, transparent
// areas can invert at a moving joint even when the fabric itself stays pinned.
// Derive the drawable index buffer from the artwork without changing saved UVs.
export function paintedTriangles(mesh: Mesh, { width, height, data }: SeamLayer['image']) {
  const indices: number[] = [];
  const { triangles: t, uv } = mesh;
  for (let i = 0; i < t.length; i += 3) {
    const a = t[i] * 2,
      b = t[i + 1] * 2,
      c = t[i + 2] * 2;
    const x = uv[a] * width,
      y = uv[a + 1] * height;
    const dx = uv[b] * width - x,
      dy = uv[b + 1] * height - y;
    const ex = uv[c] * width - x,
      ey = uv[c + 1] * height - y;
    const area = dx * ey - dy * ex;
    if (Math.abs(area) < 0.01) continue;
    const minX = Math.floor(x + Math.min(0, dx, ex)),
      maxX = Math.min(width, Math.ceil(x + Math.max(0, dx, ex)));
    const minY = Math.floor(y + Math.min(0, dy, ey)),
      maxY = Math.min(height, Math.ceil(y + Math.max(0, dy, ey)));
    let visible = false;
    for (let row = minY; row < maxY && !visible; row++)
      for (let col = minX; col < maxX; col++) {
        if (!data[(row * width + col) * 4 + 3]) continue;
        const u = ((col + 0.5 - x) * ey - (row + 0.5 - y) * ex) / area;
        const v = (dx * (row + 0.5 - y) - dy * (col + 0.5 - x)) / area;
        if (u >= -1e-6 && v >= -1e-6 && u + v <= 1.000001) {
          visible = true;
          break;
        }
      }
    if (visible) indices.push(t[i], t[i + 1], t[i + 2]);
  }
  return indices;
}
