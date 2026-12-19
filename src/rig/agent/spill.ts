import type { Box, Point } from '../rig';
import { paperDistance, tolerance } from '../foreground';

export type Spill = { area: Box; keep: Point; remove: Point };
type Enclosure = { bounds: [number, number, number, number]; owner: number };

// A thin feather from the original cut can share the paper's own colour.
// Besides matching the source, it must touch solid material on this sheet.
export function cutFeather(image: ImageData, t: number, source: ImageData, p: number) {
  const { data, width: w } = image;
  if (data[4 * t + 3] >= 128) return false;
  for (let c = 0; c < 3; c++)
    if (Math.abs(data[4 * t + c] - source.data[4 * p + c]) > tolerance) return false;
  for (const row of [t - w, t, t + w])
    for (let q = row - 1; q <= row + 1; q++)
      if (Math.abs((q % w) - (t % w)) <= 1 && data[4 * q + 3] === 255) return true;
  return false;
}

// A matte observation is a downsampled location, never an erase mask.
// Pick the connected paper patch with the most support on the named layer
// in that observation. Follow it across the actual full-resolution cut.
export function enclosedSpills(source: ImageData, owner: Uint8Array, spots: Enclosure[]) {
  const { width: w, height: h } = source;
  const distance = paperDistance(source, owner);
  if (!distance) throw new Error('原画没有能核对的底色。');
  const seen = new Uint8Array(w * h);
  const queue = new Uint32Array(w * h);
  const hits = spots.map(({ owner: id, bounds: [x, y, width, height] }) => ({
    matches: (p: number) =>
      owner[p] === id && p % w >= x && p % w < x + width && p >= y * w && p < (y + height) * w,
    score: 0,
    patch: new Uint32Array(),
  }));
  for (let i = 0; i < seen.length; i++) {
    if (seen[i] || !hits.some(hit => hit.matches(i)) || distance(i) > 1) continue;
    let end = 1, exposed = false;
    queue[0] = i;
    seen[i] = 1;
    for (let j = 0; j < end; j++) {
      const p = queue[j];
      for (const q of [p - 1, p + 1, p - w, p + w]) {
        if (!owner[q] || Math.abs(p % w - q % w) > 1) {
          exposed = true;
        } else if (!seen[q] && distance(q) <= 1) {
          seen[q] = 1;
          queue[end++] = q;
        }
      }
    }
    if (exposed) continue;
    let patch;
    for (const hit of hits) {
      let score = 0;
      for (let j = 0; j < end; j++) if (hit.matches(queue[j])) score++;
      if (score <= hit.score) continue;
      hit.score = score;
      patch ??= queue.slice(0, end);
      hit.patch = patch;
    }
  }
  if (hits.some(hit => !hit.score)) throw new Error('未找到与选区相符的封闭底色。');
  return [...new Set(hits.map(hit => hit.patch))];
}

// Estimate signed coverage along the local paper-to-ink colour line.
// Sharpening can push a boundary sample beyond the paper (negative alpha).
export function fit(data: Uint8ClampedArray, p: number, donor: number, paper: number[]) {
  const i = p * 4,
    j = donor * 4;
  const r = data[j] - paper[0],
    g = data[j + 1] - paper[1],
    b = data[j + 2] - paper[2];
  const u = data[i] - paper[0],
    v = data[i + 1] - paper[1],
    t = data[i + 2] - paper[2];
  const alpha = (r * u + g * v + b * t) / (r * r + g * g + b * b);
  const error = Math.max(Math.abs(u - alpha * r), Math.abs(v - alpha * g), Math.abs(t - alpha * b));
  return { alpha, error };
}

// Flood only from the sampled background through colors explained by
// the chosen pair. Interior highlights and other layers stop the flood.
export function spillMarks(
  source: ImageData,
  owner: Uint8Array,
  target: number,
  { area, keep, remove }: Spill,
) {
  const { width, height, data } = source;
  const { x, y, w, h } = area;
  if (
    ![x, y, w, h, ...keep, ...remove].every(Number.isInteger) ||
    w < 1 ||
    h < 1 ||
    x < 0 ||
    y < 0 ||
    x + w > width ||
    y + h > height ||
    [keep, remove].some(([u, v]) => u < x || u >= x + w || v < y || v >= y + h)
  )
    throw new Error('请在框选范围内分别取前景和背景色。');
  const donor = keep[1] * width + keep[0],
    seed = remove[1] * width + remove[0];
  if (!target || owner[donor] !== target || data[4 * donor + 3] !== 255)
    throw new Error('请在当前图层清晰可见的实色上取前景色。');
  if ((owner[seed] && owner[seed] !== target) || data[4 * seed + 3] !== 255)
    throw new Error('请在角色轮廓外的原画背景上取色，避开其他图层。');
  const paper = [0, 1, 2].map((c) => data[4 * seed + c]);
  const distance = (p: number) => Math.max(...paper.map((v, c) => Math.abs(v - data[4 * p + c])));
  if (distance(donor) <= 4 * tolerance) throw new Error('两处颜色太接近。请重新选一处有明显区别的前景。');

  if (owner[seed]) {
    // A loop of hair can enclose a patch of sky. Require corroboration
    // from clear background within this selection, not a single pinhole.
    const matches = (p: number) => !owner[p] && data[4 * p + 3] === 255 && distance(p) <= tolerance;
    let found = false;
    for (let v = y; v < y + h && !found; v++) {
      for (let u = x; u < x + w; u++) {
        const p = v * width + u;
        if (matches(p) && ((u > x && matches(p - 1)) || (v > y && matches(p - width)))) {
          found = true;
          break;
        }
      }
    }
    if (!found) throw new Error('框内没有相符的背景色。请多框入一些背景，或重新取色。');
  }
  const marks = new Map<number, { alpha: number; donor: number }>();
  const seen = new Uint8Array(w * h),
    queue = new Uint32Array(w * h);
  let end = 0;
  function visit(u: number, v: number) {
    const local = (v - y) * w + u - x;
    if (seen[local]) return;
    seen[local] = 1;
    const p = v * width + u;
    if ((owner[p] && owner[p] !== target) || data[p * 4 + 3] !== 255) return;
    const { alpha, error } = fit(data, p, donor, paper);
    if (alpha > 0.5 || error > tolerance || (alpha < 0 && distance(p) > tolerance)) return;
    if (owner[p] === target) marks.set(p, { alpha: Math.max(0, alpha), donor });
    queue[end++] = p;
  }
  visit(...remove);
  for (let i = 0; i < end; i++) {
    const u = queue[i] % width,
      v = Math.floor(queue[i] / width);
    if (u > x) visit(u - 1, v);
    if (u + 1 < x + w) visit(u + 1, v);
    if (v > y) visit(u, v - 1);
    if (v + 1 < y + h) visit(u, v + 1);
  }
  return { marks, paper: { background: (_p: number, c: number) => paper[c], tolerance } };
}
