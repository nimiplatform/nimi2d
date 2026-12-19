import { canvas, pixels } from '../artwork';
import type { Box, Layer, Point } from '../rig';
import { jawColumn, jawDepth, mouthSupport } from '../jaw';
import { eyelidOffsets } from '../seam';
import { exterior } from './exterior';

type Piece = Omit<Layer, 'id'>;
export const minFeature = { w: 6, h: 3 } as const;
const missingEye = '无法分清睫缘、虹膜和眼白，请框住一只完整的睁眼，避开眉毛。';
const missingMouth = '无法找到完整唇线，请框住左右嘴角，避开鼻子和下巴。';

// The next decision needs the failed measurement, not a guess about which
// of the eye and iris boxes to shrink. These refer to the document grid.
export class EyeSelectionIssue extends Error {
  constructor(
    message: string,
    readonly target: 'eye' | 'iris' = 'eye',
    readonly maxWidth?: number,
  ) {
    super(message);
  }
}

const luminance = (data: Uint8ClampedArray, i: number) => (data[i] + 2 * data[i + 1] + data[i + 2]) >> 2;

function pigment(source: HTMLCanvasElement, box: Box, region: 'eye' | 'aperture' | 'mouth') {
  const eye = region !== 'mouth';
  const x = Math.floor(box.x),
    y = Math.floor(box.y),
    w = Math.ceil(box.x + box.w) - x,
    h = Math.ceil(box.y + box.h) - y;
  const message = eye ? missingEye : missingMouth;
  if (
    ![x, y, w, h].every(Number.isSafeInteger) ||
    x < 0 ||
    y < 0 ||
    x + w > source.width ||
    y + h > source.height
  )
    throw new Error(message);
  // The horizontal trace needs both corners. Its already clipped aperture
  // is a mask for iris sampling, not a second window for tracing a lash.
  if (w < minFeature.w || h < minFeature.h || (region !== 'aperture' && w < h)) {
    if (!eye) throw new Error(message);
    const size = `眼孔实际宽 ${w}、高 ${h} 像素。需要至少 ${minFeature.w} × ${minFeature.h} 像素`;
    if (region === 'aperture') throw new EyeSelectionIssue('分离睫缘后，' + size + '。', 'iris');
    throw new EyeSelectionIssue(
      size + '，宽度不能小于高度。请保留两侧眼角。',
    );
  }
  const { data } = source.getContext('2d')!.getImageData(x, y, w, h);
  const luma = new Uint8Array(w * h);
  const bins = new Uint32Array(256);
  let n = 0;
  for (let i = 0; i < luma.length; i++) {
    const p = i * 4;
    if (data[p + 3] < 128) {
      luma[i] = 255;
      continue;
    }
    luma[i] = luminance(data, p);
    bins[luma[i]]++;
    n++;
  }
  function level(q: number) {
    let sum = 0;
    for (let i = 0; i < bins.length; i++) if ((sum += bins[i]) >= n * q) return i;
    return 255;
  }
  const high = level(0.8);
  let low = level(0.05);
  // A single drawn lip line can cover less than 5% of a padded box.
  // The same continuous-seam check below still has to span half its width.
  if (!eye && high - low < 24) low = level(Math.min(0.05, 0.5 / h));
  const range = high - low;
  if (!n || range < 24) {
    if (!eye) throw new Error(message);
    if (region === 'aperture') throw new EyeSelectionIssue('分离睫缘后，眼孔缺少明暗对比。请核对瞳色和眼白。', 'iris');
    throw new EyeSelectionIssue('眼孔缺少明暗对比。请检查是否能同时看见睫缘和眼白。');
  }
  const at = (u: number, v: number) => luma[v * w + u];
  return { x, y, w, h, data, luma, at, low, range, shade: low + 0.57 * range };
}

function trace(w: number, h: number, penalty: (x: number, y: number) => number, message: string) {
  const cost = new Float32Array(w * h),
    last = new Int8Array(w * h);
  for (let u = 0; u < w; u++) {
    for (let v = 0; v < h; v++) {
      const i = v * w + u;
      let score = u ? cost[i - 1] : 0;
      if (u)
        for (const delta of [-1, 1]) {
          const alt = cost[i - 1 + delta * w] + 0.09;
          if (alt < score) {
            score = alt;
            last[i] = delta;
          }
        }
      cost[i] = score + penalty(u, v);
    }
  }
  const path: number[] = new Array(w);
  let row = 0;
  for (let i = 1; i < h; i++) if (cost[(i + 1) * w - 1] < cost[(row + 1) * w - 1]) row = i;
  if (!Number.isFinite(cost[(row + 1) * w - 1])) throw new Error(message);
  for (let i = w - 1; i >= 0; i--) {
    path[i] = row;
    row += last[row * w + i];
  }
  return path;
}

function read(source: HTMLCanvasElement, box: Box, eye: boolean, corners = false) {
  const c = pigment(source, box, eye ? 'eye' : 'mouth');
  const { w, h, data, at, low, range } = c;
  const message = eye ? missingEye : missingMouth;
  // Trace one continuous line of dark ink across the crop. A pupil, wrinkle
  // or earring alone cannot supply a coherent lid or lip seam.
  const path = trace(
    w,
    h,
    (u, v) => (at(u, v) - low) / range + 1.25 * ((v + 0.5) / h - (eye ? 0.36 : 0.5)) ** 2,
    message,
  );
  const ink = low + 0.46 * range;
  const strokes: { start: number; length: number }[] = [];
  let marks = 0,
    upper = 0,
    lower = 0,
    supported = 0;
  for (let u = 0; u < w; u++) {
    const v = path[u],
      mark = at(u, v);
    if (mark > ink) continue;
    const last = strokes.at(-1);
    if (last && last.start + last.length === u) last.length++;
    else strokes.push({ start: u, length: 1 });
    marks++;
    // The seam can run through the middle of a thick lash. Treat it as
    // touching the top only when the entire strip there is visible ink.
    // A gap, transparent samples or a bare crease cannot supply an iris.
    let above = eye,
      below = false;
    for (let q = 0; q < v && above; ++q)
      above = data[4 * (q * w + u) + 3] === 255 && at(u, q) <= ink;
    for (let q = 0; q < h; q++)
      if (data[4 * (q * w + u) + 3] >= 128 && at(u, q) > mark + 0.23 * range) {
        if (q < v) above = true;
        if (q > v) below = true;
      }
    if (above) upper++;
    if (below) lower++;
    if (above && below) supported++;
  }
  // With an explicit two-stroke lip selection, use the two principal
  // strokes. Dots and isolated marks must not accumulate as a solid line.
  strokes.sort((a, b) => b.length - a.length);
  const [primary, other] = strokes;
  const span = primary?.length ?? 0;
  const paired = span + (other?.length ?? 0);
  if ((corners ? paired : span) < w * 0.5 || supported < 0.25 * w) {
    if (!eye) {
      const hint = !corners && paired >= w * 0.5 && supported >= 0.25 * w
        ? '若是同一张嘴的两段闭唇线，请按两侧嘴角一起选取。'
        : '请核对嘴角和上下边界。';
      throw new Error(`无法找到完整唇线。选区宽 ${w} 像素，暗线 ${strokes.length} 段覆盖 ${marks} 列，最长连续 ${span} 列。${hint}`);
    }
    const detail =
      span < w * 0.5
        ? `连续的上睫缘只有 ${span} 列。`
        : `连续的上睫缘有 ${span} 列。上缘可辨 ${upper} 列，下方有亮色 ${lower} 列，两项同时成立 ${supported} 列。`;
    throw new EyeSelectionIssue(
      `眼框为 ${w} × ${h} 像素。${detail}请核对眼角、上睫缘和眼白的范围。单改虹膜框无效。`,
    );
  }
  let start = primary.start, end = start + span - 1;
  if (corners) {
    if (other) {
      start = Math.min(start, other.start);
      end = Math.max(end, other.start + other.length - 1);
    }
    for (let u = start; u <= end; u++) {
      if (data[4 * (path[u] * w + u) + 3] < 128)
        throw new Error('无法找到完整唇线。两侧之间有透明区域，不能连成一个开口。');
    }
    return { ...c, path, start, end };
  }
  // A short catchlight can break the line at a corner. Pick up adjacent
  // ink without following a detached hair or wrinkle into the crop.
  const reach = Math.max(1, Math.round(h / 4));
  for (let a = start - 1; a >= 0 && start - a <= reach; a--) if (at(a, path[a]) <= ink) start = a;
  for (let a = end + 1; a < w && a - end <= reach; a++) if (at(a, path[a]) <= ink) end = a;
  return { ...c, path, start, end };
}
type Region = ReturnType<typeof read>;

// Keep each use site in original artwork pixels, including tiny glints.
// A full-size transparent iris layer would have no room for the gaze warp.
function surface(c: ReturnType<typeof pigment>, name: string, pad = 0) {
  const w = c.w,
    h = c.h + 2 * pad;
  const data = new Uint8ClampedArray(w * h * 4);
  let x0 = w,
    x1 = -1,
    y0 = h,
    y1 = -1;
  function put(x: number, y: number, from: number, opacity = 1) {
    if (!c.data[4 * from + 3] || opacity <= 0) return;
    y += pad;
    if (y < 0 || y >= h) return;
    x0 = Math.min(x, x0);
    x1 = Math.max(x, x1);
    y0 = Math.min(y, y0);
    y1 = Math.max(y, y1);
    data.set(c.data.subarray(4 * from, 4 * from + 4), 4 * (y * w + x));
    data[4 * (y * w + x) + 3] *= opacity;
  }
  function finish(): Piece {
    if (x0 > x1) throw new Error(name.startsWith('eye') ? missingEye : missingMouth);
    const texture = canvas(x1 - x0 + 1, y1 - y0 + 1);
    const ctx = texture.getContext('2d')!;
    const image = ctx.createImageData(texture.width, texture.height);
    for (let y = y0; y <= y1; y++)
      image.data.set(data.subarray((y * w + x0) * 4, (y * w + x1 + 1) * 4), 4 * (y - y0) * texture.width);
    ctx.putImageData(image, 0, 0);
    return { name, x: c.x + x0, y: c.y + y0 - pad, w: texture.width, h: texture.height, texture };
  }
  return { put, finish };
}

function markGlint(
  source: HTMLCanvasElement,
  c: ReturnType<typeof pigment>,
  irisMask: Uint8Array,
  left: number,
  right: number,
  path?: number[],
  inner?: number[],
) {
  const { w, h, low, range } = c;
  // A real glint is a local peak surrounded by darker pigment on both
  // axes. Preserve its exact colour and position, or omit the layer.
  let glint = -1,
    contrast = 0,
    best = 0;
  const radius = Math.max(1, Math.round((right - left + 1) * 0.25));
  // The crop can start on the reflection. Let intact pigment just
  // beyond the selection confirm it, without ever painting that pigment.
  const x0 = Math.max(0, c.x + left - radius),
    y0 = Math.max(0, c.y - radius);
  const rim = source
    .getContext('2d')!
    .getImageData(
      x0,
      y0,
      Math.min(source.width, c.x + right + 1 + radius) - x0,
      Math.min(source.height, c.y + h + radius) - y0,
    );
  const directions = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ];
  for (let x = left; x <= right; x++)
    for (let y = (path?.[x] ?? -1) + 1; y < (inner?.[x] ?? h); y++) {
      const i = y * w + x;
      if (!irisMask[i] || c.data[4 * i + 3] !== 255 || c.luma[i] < low + range * 0.28) continue;
      let local = 0;
      for (const [dx, dy] of directions) {
        let min = 255;
        for (let d = 1; d <= radius; d++) {
          const u = x + d * dx,
            v = y + d * dy;
          const col = c.x + u - x0,
            row = c.y + v - y0;
          if (col < 0 || col >= rim.width || row < 0 || row >= rim.height) break;
          const j = 4 * (row * rim.width + col);
          if (rim.data[j + 3] !== 255) break;
          const luma = luminance(rim.data, j);
          if ((u < left || u > right || v < 0 || v >= h) && luma >= c.shade) break;
          min = Math.min(min, luma);
        }
        local = Math.max(local, min);
      }
      const delta = c.luma[i] - local;
      const prominence = delta / (c.luma[i] - low);
      const score = delta * prominence;
      if (
        delta > range * 0.18 &&
        prominence > 0.4 &&
        (delta > range * 0.5 || local < low + range * 0.4) &&
        score > best
      ) {
        best = score;
        glint = i;
        contrast = delta;
      }
    }
  // Grow just the connected highlight, never an unrelated bright island
  // from an outer corner of the eye.
  if (glint >= 0) {
    const queue = [glint];
    irisMask[glint] = 2;
    for (const i of queue) {
      for (const j of [i - 1, i + 1, i - w, i + w]) {
        if (
          irisMask[j] !== 1 ||
          c.data[4 * j + 3] !== 255 ||
          Math.abs((j % w) - (glint % w)) > radius ||
          Math.abs(Math.floor(j / w) - Math.floor(glint / w)) > radius ||
          c.luma[j] < c.luma[glint] - contrast * 0.42
        )
          continue;
        irisMask[j] = 2;
        queue.push(j);
      }
    }
  }
  return glint;
}

// An iris hint partitions pigment already visible inside the eye. A lid can
// hide the top of an iris, so clip to the aperture before evaluating ink.
export function irisLayers(source: HTMLCanvasElement, aperture: Piece, hint: Box, side: 'L' | 'R'): Piece[] {
  const { x, y, w, h, texture } = aperture;
  if (
    ![x, y, w, h, hint.x, hint.y, hint.w, hint.h].every(Number.isInteger) ||
    texture.width !== w ||
    texture.height !== h
  )
    throw new Error(missingEye);
  const { data: original } = pixels(texture);
  const c = pigment(source, aperture, 'aperture');
  const maxWidth = Math.floor(w * 0.65);
  if (hint.w < 2 || hint.h < 2 || hint.w > maxWidth)
    throw new EyeSelectionIssue(
      '虹膜框实际宽 ' +
        hint.w +
        '、高 ' +
        hint.h +
        ' 像素。当前眼孔允许的虹膜宽度为 2 至 ' +
        maxWidth +
        ' 像素，高度至少 2 像素。',
      'iris',
      hint.w > maxWidth && maxWidth >= 2 && hint.h >= 2 ? maxWidth : undefined,
    );
  const active = (i: number) => original[4 * i + 3] >= 128 && c.data[4 * i + 3] >= 128;
  const x0 = hint.x - x,
    y0 = hint.y - y;
  const cx = x0 + Math.floor(hint.w / 2),
    cy = y0 + Math.floor(hint.h / 2);
  if (cx < 0 || cx >= w || cy < 0 || cy >= h || !active(cy * w + cx))
    throw new EyeSelectionIssue('虹膜框中心落在可见眼孔之外。请对准瞳孔。', 'iris');
  const left = Math.max(0, x0),
    right = Math.min(w, x0 + hint.w) - 1;
  const { shade } = c;
  const mask = new Uint8Array(w * h);
  let dark = -1,
    bright = -1,
    span = 0,
    rows = 0;
  for (let v = Math.max(0, y0); v < Math.min(h, y0 + hint.h); v++) {
    let first = right + 1,
      last = left - 1;
    for (let u = left; u <= right; u++) {
      const i = v * w + u;
      if (!active(i) || c.luma[i] >= shade) continue;
      first = Math.min(first, u);
      last = u;
      if (dark < 0 || c.luma[i] < c.luma[dark]) dark = i;
    }
    // A bright island between dark edges is still part of this iris.
    // A box on the sclera or a single stroke cannot supply a pupil.
    if (last <= first) continue;
    span = Math.max(span, last - first + 1);
    rows++;
    for (let u = first; u <= last; u++) if (active(v * w + u)) mask[v * w + u] = 1;
  }
  if (dark < 0 || span < hint.w * 0.5 || rows < Math.max(2, hint.h * 0.5))
    throw new EyeSelectionIssue(
      '虹膜框内有瞳孔笔触的行数为 ' + rows + '，最大跨度 ' + span + ' 像素。请确认睫缘下方的真实开口。',
      'iris',
    );
  if (!mask[cy * w + cx])
    throw new EyeSelectionIssue('框中有瞳孔笔触，但中心不在笔触上。请核对中心位置和反光。', 'iris');
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] && active(i) && c.luma[i] > shade && (bright < 0 || c.luma[i] > c.luma[bright])) bright = i;
  }
  if (bright < 0 || c.luma[bright] - c.luma[dark] < c.range * 0.65) throw new Error(missingEye);
  // A reflection can reach the upper lid and open to the white at its
  // side. Require pigment below it in the same column, and the same local
  // prominence as an unassisted extraction. Do not absorb the whole flank.
  const supported = mask.slice();
  for (let u = left; u <= right; u++) {
    let pigmentBelow = false;
    for (let v = Math.min(h, y0 + hint.h) - 1; v >= Math.max(0, y0); v--) {
      const i = v * w + u;
      if (mask[i]) pigmentBelow = true;
      else if (!active(i)) pigmentBelow = false;
      else if (pigmentBelow) supported[i] = 1;
    }
  }
  const glint = markGlint(source, c, supported, left, right);
  if (glint >= 0) for (let i = 0; i < mask.length; i++) if (supported[i] === 2) mask[i] = 2;
  const prefix = 'eye_' + side + '_';
  const white = surface(c, prefix + 'sclera'),
    iris = surface(c, prefix + 'iris'),
    light = surface(c, prefix + 'highlight');
  for (let i = 0; i < mask.length; i++) {
    if (!original[i * 4 + 3]) continue;
    const u = i % w,
      v = Math.floor(i / w);
    white.put(u, v, mask[i] ? bright : i);
    if (mask[i]) iris.put(u, v, mask[i] === 2 ? dark : i);
    if (mask[i] === 2) light.put(u, v, i);
  }
  const result = [white.finish(), iris.finish()];
  if (glint >= 0) result.push(light.finish());
  return result;
}

// Keep the binding frame and both corners, including a corner cropped by
// the selection. Fold only the upper side of the lash onto that path.
// Ink below the seam can be the pupil even when both are black.
function foldLash(c: Region, edge: Int32Array, closed: Piece) {
  const { data, w, path, shade, low } = c;
  const image = pixels(closed.texture);
  const curve = eyelidOffsets(image);
  const profile = new Float64Array(c.h);
  for (let u = 0; u < closed.w; u++) {
    let row = 0;
    while (row < closed.h && !image.data[4 * (row * closed.w + u) + 3]) row++;
    if (row === closed.h) continue;
    const x = closed.x - c.x + u;
    const top = path[x];
    const lid = Math.max(0, Math.min(closed.h - 1, (curve[u] + 0.5) * closed.h - 0.5));
    let first = edge[x];
    // Include the antialiased edge that was too faint to trace.
    const border = 4 * ((first - 1) * w + x);
    if (
      first &&
      c.at(x, first) < shade &&
      c.at(x, first - 1) >= shade &&
      data[border + 3] &&
      luminance(data, border) < shade
    ) first--;
    let ink = 0,
      center = top,
      contrast = 1;
    for (let y = top; y >= first; y--) {
      const i = 4 * (y * w + x);
      // Pigment past a lighter edge cannot thicken the core again.
      if (y !== top) contrast = Math.min(contrast, (shade - luminance(data, i)) / (shade - low));
      const alpha = data[i + 3] * contrast;
      const next = (center * ink + y * alpha) / (ink + alpha);
      // Keep the centre intact where the stroke reaches the frame.
      if (y < top && (lid + next - top < 0 || lid + next - y > closed.h - 1)) {
        first = y + 1;
        break;
      }
      center = next;
      ink += alpha;
      profile[y] = alpha;
    }
    // Reverse and translate the colour profile in premultiplied space.
    const offset = Math.floor(lid + center),
      fraction = lid + center - offset;
    for (row = 0; row < closed.h; row++) {
      const y = offset - row;
      const a = y >= first && y <= top ? profile[y] * (1 - fraction) : 0;
      const b = y >= first - 1 && y < top ? profile[y + 1] * fraction : 0;
      const to = 4 * (row * closed.w + u);
      if (!a && !b) {
        image.data.fill(0, to, to + 4);
        continue;
      }
      image.data[to + 3] = a + b;
      const from = 4 * (y * w + x);
      for (let k = 0; k < 3; k++) {
        const before = a ? a * data[from + k] : 0;
        const after = b ? b * data[from + 4 * w + k] : 0;
        image.data[to + k] = (before + after) / (a + b);
      }
    }
  }
  closed.texture.getContext('2d')!.putImageData(image, 0, 0);
}

// The symmetric eye opening can clip a pupil looking towards a corner.
// Follow its connected lower edge inside the requested box. Leave a
// detached stroke or a contour cut by the bottom of the box alone.
function followIrisRim(
  c: Region,
  left: number,
  right: number,
  depth: number[],
  inner: number[],
  white: ReturnType<typeof surface>,
) {
  const { w, h, start, end, path, shade, at, data } = c;
  const ink = c.low + 0.46 * c.range;
  const seen = new Uint8Array(w * h);
  const queue: number[] = [];
  const top = new Int32Array(w).fill(h),
    bottom = new Int32Array(w).fill(-1);
  const visit = (x: number, y: number, prevX = x, prevY = y) => {
    if (x < 0 || x >= w || x < start - 1 || x > end + 1 || y <= path[x] || y >= h) return;
    const i = y * w + x;
    if (seen[i] || data[4 * i + 3] !== 255 || at(x, y) > shade) return;
    // A diagonal needs both a dark stroke and a shaded connecting texel.
    // Otherwise it can jump a bright gap onto separate makeup.
    if (x !== prevX && y !== prevY &&
        (at(x, y) >= ink || Math.min(at(x, prevY), at(prevX, y)) >= (shade + c.low + c.range) / 2)) return;
    seen[i] = 1;
    top[x] = Math.min(top[x], y);
    bottom[x] = Math.max(bottom[x], y);
    queue.push(i);
  };
  for (let x = left; x <= right; x++)
    for (let y = path[x] + 1; y <= Math.min(inner[x], path[x] + depth[x]); y++) visit(x, y);
  for (const i of queue) {
    const x = i % w, y = Math.floor(i / w);
    for (let u = x - 1; u <= x + 1; u++)
      for (let v = y - 1; v <= y + 1; v++) visit(u, v, x, y);
  }
  for (let x = Math.max(0, start - 1); x <= Math.min(w - 1, end + 1); x++) {
    const y = bottom[x];
    if (y < 0 || y === h - 1) continue;
    if (x < start || x > end) {
      // A vertical stroke can end one column beyond the upper lash.
      if (top[x] < y) for (let v = top[x]; v <= y; v++) white.put(x, v, v * w + x);
      continue;
    }
    if (y < inner[x]) continue;
    // Leave a weak line separated by a ridge of lighter skin in place.
    if (y > 1 && at(x, y) >= ink && at(x, y - 1) > Math.max(at(x, y - 2), shade)) continue;
    const soft = y + 2 < h && at(x, y) < at(x, y + 1) && at(x, y + 1) < at(x, y + 2);
    inner[x] = soft ? y + 1 : y;
  }
}

export function eyeLayers(source: HTMLCanvasElement, box: Box, side: 'L' | 'R', hint?: Box): Piece[] {
  const c = read(source, box, true);
  const { w, h, path, start, end, low, shade, range, at } = c;
  const prefix = 'eye_' + side + '_';
  const white = surface(c, prefix + 'sclera'),
    iris = surface(c, prefix + 'iris'),
    light = surface(c, prefix + 'highlight');
  const lash = surface(c, prefix + 'lash'),
    closed = surface(c, prefix + 'closed');

  // The strongly pigmented region extending *below* the continuous upper
  // rim locates the iris, even in an off-centre gaze. Bridge small glints.
  const depth = path.map((top, x) => {
    let last = top;
    for (let y = top + 1; y < h && y - last <= Math.ceil(h * 0.2); y++)
      if (at(x, y) < shade) last = y;
      else if (y >= h * 0.72) break;
    return last - top;
  });
  const support = depth.map((d, i) => ((depth[i - 1] ?? 0) + 2 * d + (depth[i + 1] ?? 0)) / 4);
  let left: number, right: number, peak: number;
  if (hint) {
    // On a narrow opening the automatic peak can spread along the entire
    // lash. Use the indicated span and require pigment extending below the
    // surrounding rim inside the selection. A solid lash alone cannot pass.
    left = Math.max(start + 1, hint.x - c.x);
    right = Math.min(end - 1, hint.x + hint.w - c.x - 1);
    if (hint.x < c.x || hint.x + hint.w > c.x + w || right <= left)
      throw new EyeSelectionIssue('虹膜框超出眼孔或窄于两列像素。请在两侧眼角之间框选。', 'iris');
    const flanks = depth
      .slice(start, left)
      .concat(depth.slice(right + 1, end + 1))
      .sort((a, b) => a - b);
    const rim = flanks[flanks.length >> 1];
    let visible = 0;
    peak = 0;
    for (let x = left; x <= right; x++) {
      const top = c.y + path[x];
      const first = Math.max(top + rim + 1, hint.y);
      const last = Math.min(top + depth[x], hint.y + hint.h - 1);
      if (last >= first) visible++;
      peak = Math.max(peak, support[x]);
    }
    if (visible * 2 < right - left + 1)
      throw new EyeSelectionIssue(
        '虹膜横跨 ' +
          (right - left + 1) +
          ' 列，其中 ' +
          visible +
          ' 列能看见睫缘下方的瞳孔。请同时核对整眼框和睫缘。',
        'iris',
      );
  } else {
    const inset = Math.max(1, Math.round((end - start) * 0.16));
    let mid = start + inset;
    for (let x = mid + 1; x <= end - inset; x++) if (support[x] > support[mid]) mid = x;
    peak = support[mid];
    if (peak < Math.max(1.5, 0.24 * h)) throw new Error(missingEye);
    left = right = mid;
    while (left > start + 1 && support[left - 1] >= peak * 0.5) left--;
    while (right < end - 1 && support[right + 1] >= peak * 0.5) right++;
    if (right - left < 1 || right - left > (end - start) * 0.65) throw new Error(missingEye);
  }

  // The selected eye box includes both corners and the bottom rim.
  // Preserve the entire aperture below the lid, including flank whites.
  const inner = path.map((v, x) => {
    const t = (x - start) / (end - start);
    const corners = path[start] * (1 - t) + path[end] * t;
    const arch = Math.sin(Math.PI * t);
    return Math.min(h - 1, Math.round(Math.max(v + peak * arch, corners + (h - 1 - corners) * arch)));
  });
  followIrisRim(c, left, right, depth, inner, white);
  const irisMask = new Uint8Array(w * h);
  let bright = -1,
    dark = -1;
  for (let x = start; x <= end; x++) {
    const top = path[x];
    for (let y = top + 1; y <= inner[x]; y++) {
      const i = y * w + x;
      if (x >= left && x <= right && y - top <= Math.max(1, depth[x])) {
        irisMask[i] = 1;
        if (dark < 0 || c.luma[i] < c.luma[dark]) dark = i;
      } else if (c.data[i * 4 + 3] >= 128 && at(x, y) > shade && (bright < 0 || at(x, y) > c.luma[bright]))
        bright = i;
    }
  }
  if (bright < 0 || dark < 0 || c.luma[bright] - c.luma[dark] < range * 0.65) throw new Error(missingEye);

  const glint = hint ? -1 : markGlint(source, c, irisMask, left, right, path, inner);
  const thickness = Math.max(1, Math.round(h * 0.12));
  const edge = new Int32Array(w);
  for (let x = start; x <= end; x++) {
    const top = path[x],
      t = (x - start) / (end - start);
    // Retain a tilted corner which can extend below the centre of the
    // aperture. Match the sampled white in this eye, not a skin palette.
    for (let y = inner[x] + 1; y < h; y++) {
      const i = 4 * (y * w + x);
      if (c.data[i + 3] < 128) continue;
      const diff = Math.max(...[0, 1, 2].map((k) => Math.abs(c.data[i + k] - c.data[bright * 4 + k])));
      if (diff < 0.2 * (c.luma[bright] - low)) inner[x] = y;
    }
    let first = top;
    while (first > 0 && top - first <= thickness && at(x, first - 1) < shade) first--;
    for (let y = first; y <= top; y++) if (at(x, y) < shade) lash.put(x, y, y * w + x);
    for (let y = top + 1; y <= inner[x]; y++) {
      const i = y * w + x;
      if (irisMask[i]) {
        // Blink and gaze use the filled sclera as an alpha clip.
        white.put(x, y, bright);
        const spot = irisMask[i] === 2;
        iris.put(x, y, spot ? dark : i);
        if (spot) light.put(x, y, i);
      } else if (at(x, y) <= shade && y - top <= thickness) lash.put(x, y, i);
      else white.put(x, y, i);
    }
    // A solid band continuing out of the sample may include a joined
    // brow or a vertical outline. Limit its weight and taper the tips.
    const cropped = !first || at(x, first - 1) < shade;
    const reach = Math.min(thickness - 1, x - start, end - x);
    edge[x] = cropped ? Math.max(first, top - reach) : first;
    // This mask sets the same attachment frame even for a finer lash.
    const lid = path[start] * (1 - t) + path[end] * t + 0.16 * h * Math.sin(Math.PI * t);
    for (let y = Math.floor(lid) - thickness; y <= Math.ceil(lid) + thickness; y++) {
      const coverage = Math.min(1, (thickness + 1) / 2 - Math.abs(y - lid));
      closed.put(x, y, top * w + x, coverage);
    }
  }
  const aperture = white.finish();
  const blink = closed.finish();
  foldLash(c, edge, blink);
  if (hint) return [...irisLayers(source, aperture, hint, side), lash.finish(), blink];
  const layers = [aperture, iris.finish()];
  if (layers[1].w >= layers[0].w) throw new Error(missingEye);
  if (glint >= 0) layers.push(light.finish());
  return [...layers, lash.finish(), blink];
}

// At a tilted corner the inferred opening can stop partway across a
// white band. Follow that band to its own dark lower rim. Do not follow
// wrinkles below the iris, or look outside the selected aperture.
export function completeSclera(
  source: HTMLCanvasElement,
  eye: Piece[],
  faceSamples: Uint8ClampedArray[],
): Piece[] {
  const [white, iris] = eye;
  const { x, y, w, h } = white;
  if (!faceSamples.length) return eye;
  const patch = pixels(white.texture);
  const pupil = pixels(iris.texture);
  const ref = source.getContext('2d')!.getImageData(x, y, w, h).data;
  const light = (i: number) => (ref[4 * i] + 2 * ref[4 * i + 1] + ref[4 * i + 2]) / 4;
  const onIris = (i: number) => {
    const u = x + (i % w) - iris.x,
      v = y + Math.floor(i / w) - iris.y;
    return u >= 0 && u < iris.w && v >= 0 && v < iris.h && pupil.data[4 * (v * iris.w + u) + 3] > 0;
  };
  const whites: number[] = [],
    shadows: number[] = [];
  const last = new Int32Array(w).fill(-1);
  for (let i = 0; i < w * h; i++) {
    if (patch.data[4 * i + 3] !== 255) continue;
    last[i % w] = i;
    (onIris(i) ? shadows : whites).push(light(i));
  }
  if (!whites.length || !shadows.length) return eye;
  const median = (a: number[]) => a.sort((a, b) => a - b)[a.length >> 1];
  const bright = median(whites),
    dark = median(shadows);
  if (bright <= dark) return eye;
  const middle = (bright + dark) / 2;
  const rim = new Int32Array(w).fill(-1);
  const end = Math.min(h - 1, iris.y + iris.h - y) * w;
  for (let u = 0; u < w; u++) {
    const edge = last[u];
    if (
      edge < w ||
      edge < (iris.y - y) * w ||
      onIris(edge) ||
      light(edge) < bright ||
      light(edge - w) < middle
    )
      continue;
    let i = edge + w;
    while (i < end && light(i) >= middle) i += w;
    if (i === edge + w) continue;
    while (i < end && light(i + w) <= light(i)) i += w;
    if (i >= end) continue;
    // Claim only untouched opaque ink, never an author's new colour or
    // an antialiased edge. The full eye still passes the ownership check.
    let clear = true;
    for (let j = edge + w; j <= i; j += w) {
      if (
        patch.data[4 * j + 3] ||
        ref[4 * j + 3] !== 255 ||
        !faceSamples.every((s) => [0, 1, 2, 3].every((k) => s[4 * j + k] === ref[4 * j + k]))
      )
        clear = false;
    }
    if (clear) rim[u] = i;
  }
  let changed = false;
  for (let u = 0; u < w; u++) {
    if (rim[u] < 0) continue;
    const adjacent = (j: number) =>
      rim[j] >= 0 && Math.abs(Math.floor(rim[j] / w) - Math.floor(rim[u] / w)) <= 1;
    if (!adjacent(u - 1) && !adjacent(u + 1)) continue;
    for (let i = last[u] + w; i <= rim[u]; i += w) patch.data.set(ref.subarray(4 * i, 4 * i + 4), 4 * i);
    changed = true;
  }
  if (!changed) return eye;
  const texture = canvas(w, h);
  texture.getContext('2d')!.putImageData(patch, 0, 0);
  return [{ ...white, texture }, ...eye.slice(1)];
}

// The resting lid is a real stroke in the supplied portrait. Keep a narrow
// rim of its own surrounding colour for filtering against the filled skin.
export function restingLid(
  source: HTMLCanvasElement,
  box: Box,
  side: 'L' | 'R',
  atFringe?: (px: number, py: number) => boolean,
): Piece {
  const line = read(source, box, false);
  const { w, h, start, end, path, at, shade: limit } = line;
  const lid = surface(line, 'eye_' + side + '_closed');
  for (let x = start; x <= end; x++) {
    let top = path[x],
      bottom = path[x];
    while (top && at(x, top - 1) < limit) top--;
    while (bottom + 1 < h && at(x, bottom + 1) < limit) bottom++;
    for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++)
      for (let v = Math.max(0, top - 1); v <= Math.min(h - 1, bottom + 1); v++) {
        // A light filtering pixel can end at the silhouette. Never trim the
        // traced stroke or any adjacent dark paint to make a selection fit.
        const stroke = (u === x && v >= top && v <= bottom) || at(u, v) < limit;
        if (!stroke && atFringe?.(line.x + u, line.y + v)) continue;
        lid.put(u, v, v * w + u);
      }
  }
  return lid.finish();
}

export function openedEyeLayers(
  source: HTMLCanvasElement,
  opened: HTMLCanvasElement,
  lid: Piece,
  box: Box,
  side: 'L' | 'R',
  hint?: Box,
): Piece[] {
  const parts = eyeLayers(opened, box, side, hint);
  const [white, iris] = parts;
  const overlap = Math.min(white.x + white.w, lid.x + lid.w) - Math.max(white.x, lid.x);
  if (
    overlap * 2 < Math.max(white.w, lid.w) ||
    lid.y + lid.h / 2 < box.y ||
    lid.y + lid.h / 2 > box.y + box.h
  )
    throw new Error('新的眼孔与原闭眼线错位，请核对内外眼角。');
  // A closed line can have enough contrast to resemble a thin pupil.
  // Require new dark pigment with both width and depth inside the iris.
  const prior = source.getContext('2d')!.getImageData(iris.x, iris.y, iris.w, iris.h).data;
  const next = opened.getContext('2d')!.getImageData(iris.x, iris.y, iris.w, iris.h).data;
  const coverage = pixels(iris.texture).data;
  const darker = (p: number) => {
    const i = p * 4;
    const shade = (a: Uint8ClampedArray) => a[i] + 2 * a[i + 1] + a[i + 2];
    return coverage[i + 3] && shade(prior) - shade(next) >= 4 * 24;
  };
  for (let y = 1; y < iris.h; y++)
    for (let x = 1; x < iris.w; x++) {
      const i = y * iris.w + x;
      if (darker(i) && darker(i - 1) && darker(i - iris.w) && darker(i - iris.w - 1))
        return [...parts.slice(0, -1), lid];
    }
  throw new Error('没有看到区别于原闭眼线的新瞳孔，请检查补绘结果。');
}

function smileEdge(c: Region, x: number, limit: number) {
  const seam = c.path[x];
  const step = limit < seam ? -1 : 1;
  let peak = 0,
    colourSpread = 0;
  for (let y = seam + step; y !== limit + step; y += step) {
    const i = (y * c.w + x) * 4;
    if (c.data[i + 3] < 128) break;
    // Look for an enclosed light band in every colour channel. A red
    // lower lip can be bright in luma without being part of the smile.
    const light = Math.min(c.data[i], c.data[i + 1], c.data[i + 2]);
    if (light > peak) {
      peak = light;
      colourSpread = Math.max(c.data[i], c.data[i + 1], c.data[i + 2]) - light;
    }
    if (peak - Math.max(c.at(x, seam), c.at(x, y)) > Math.max(colourSpread, c.range / 2)) return y - step;
  }
  return seam;
}

const missingGap = '无法找到上牙下方的口腔暗线，请核对嘴角与牙齿范围。原画没有露齿时请省略口腔标记。';
export class MouthGapIssue extends Error {
  constructor(readonly alternative?: Point) {
    super(missingGap);
  }
}
const missingSupport =
  '无法找到下唇移动所需的完整脸部区域。请检查脸部边界、缺失笔触和遮挡，移动口腔标记无法补齐分区。';

function lipColumns(c: Region) {
  return Array.from({ length: c.end - c.start + 1 }, (_, i) => {
    const x = c.start + i,
      seam = c.path[x];
    const arc = Math.sin((Math.PI * i) / (c.end - c.start));
    const radius = Math.round(arc * c.h * 0.4);
    const top = Math.max(0, seam - radius),
      bottom = Math.min(c.h - 1, seam + radius);
    return { x, seam, arc, top, bottom, mid: (top + bottom) / 2 };
  });
}

// A dark upper outline can be as continuous as the inside of a smile.
// Guide the whole seam below the upper teeth, keeping both corners fixed.
function smilePath(c: Region, point: Point, gap: number) {
  const { start, end, h, at, low, range } = c;
  const x = point[0] - c.x,
    y = point[1] - c.y;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x <= start || x >= end || y <= 0 || y >= h - 1)
    throw new Error(missingGap);
  const bounds = lipColumns(c);
  // The normalized marker may round onto the adjacent row. Require a
  // dark gap with a light band above it, not skin or a bright lower lip.
  const dark = (u: number, v: number) => at(u, v) < low + 0.46 * range;
  const pale = (u: number, v: number, base: number) => {
    const i = 4 * (v * c.w + u);
    const r = c.data[i], g = c.data[i + 1], b = c.data[i + 2];
    const min = Math.min(r, g, b);
    return min - base > Math.max(Math.max(r, g, b) - min, range * 0.23);
  };
  const enamel = (u: number, mark: number) => {
    let upper = 255, edge = -1, below = false;
    for (let v = bounds[u - start].top; v < mark; v++) {
      if (pale(u, v, Math.max(upper, at(u, mark)))) {
        // A second bright band separated by shadow is the lower row.
        if (below) return -1;
        edge = v;
      } else if (edge >= 0 && dark(u, v)) below = true;
      upper = Math.min(upper, at(u, v));
    }
    return edge;
  };
  const supported = (u: number, v: number) =>
    dark(u, v) && enamel(u, v) >= 0 && (enamel(u - 1, v) >= 0 || enamel(u + 1, v) >= 0);
  const mark = [y, y - 1, y + 1].find((v) => dark(x, v));
  if (mark === undefined || !supported(x, mark)) {
    // Offer the closest observed dark edge for visual inspection. An
    // invalid mark never moves itself or changes the author's artwork.
    let alternative: Point | undefined, distance = Infinity;
    for (const { x: u, top, bottom } of bounds.slice(1, -1)) {
      let shadow = 255, lit = false;
      for (let v = top; v <= bottom; v++) {
        if (lit && dark(u, v)) {
          const delta = Math.hypot(u - x, v - y);
          if (delta < distance && supported(u, v)) {
            alternative = [u + c.x, v + c.y];
            distance = delta;
          }
          break;
        }
        lit ||= pale(u, v, shadow);
        shadow = Math.min(shadow, at(u, v));
      }
    }
    throw new MouthGapIssue(alternative);
  }
  // The first dark trace may follow either lip. Look past its taper for
  // both edges of the bright band. A highlight running out of the crop
  // has no lower boundary. A second band should move with the jaw.
  const bands = bounds.map(({ x: u, top, bottom }, i) => {
    let rim = 255, first = -1, edge = -1, peak = -1, lower = h;
    let ended = false;
    for (let v = Math.max(0, top - gap); v < h; v++) {
      if (pale(u, v, Math.max(rim, at(x, mark)))) {
        if (ended) {
          lower = v;
          break;
        }
        if (first < 0) first = v;
        edge = v;
        peak = Math.max(peak, at(u, v));
      } else if (edge >= 0) ended = true;
      rim = Math.min(rim, at(u, v));
    }
    const limit = Math.min(c.path[start] + i, c.path[end] + end - u);
    if (!ended || first > bottom || edge >= limit || peak <= at(u, edge + 1)) edge = -1;
    return { first, edge, lower };
  });

  // Track the row on both sides of the marked gap. A shadow between
  // teeth may interrupt it. Only bridge overlapping bands within the
  // opening depth, with the same one-row slope as the exported seam.
  for (const step of [-1, 1]) {
    let last = x - start;
    for (let i = last + step; i >= 0 && i < bands.length; i += step) {
      const a = bands[last], b = bands[i];
      if (b.edge < 0) continue;
      const span = Math.abs(i - last);
      const apart = Math.max(a.first, b.first) > Math.min(a.edge, b.edge) + 1;
      if (span > gap || Math.abs(a.edge - b.edge) > span || (span > 1 && apart)) b.edge = -1;
      else last = i;
    }
  }

  // Widen the search just enough to reach the underside of a tooth and
  // still meet the anchored corners without a step larger than one row.
  const reach = bands.map(({ edge }) => edge + 1);
  for (let i = 1; i < reach.length; i++) reach[i] = Math.max(reach[i], reach[i - 1] - 1);
  for (let i = reach.length - 2; i >= 0; i--) reach[i] = Math.max(reach[i], reach[i + 1] - 1);
  for (const [i, column] of bounds.entries()) column.bottom = Math.max(column.bottom, reach[i]);
  const anchor = bounds[x - start];
  const offset = (mark - anchor.mid) / anchor.arc;
  const path = trace(
    bounds.length,
    h,
    (i, v) => {
      const { x: u, top, bottom, mid, arc } = bounds[i];
      if (v < top || v > bottom || (u === x && v !== mark) || c.data[4 * (v * c.w + u) + 3] !== 255)
        return Infinity;
      // Penalise crossing either painted row in texels. Scaling that
      // penalty by the opening width favours a darker outer contour.
      const { edge, lower } = bands[i];
      const crossing = Math.max(0, edge + 1 - v) + Math.max(0, v + 1 - lower);
      return crossing + (at(u, v) - low) / range + Math.abs(v - Math.max(edge, mid + offset * arc)) / gap;
    },
    missingGap,
  );
  return { path, bounds };
}

const missingBand = '无法找到连成一片的露齿区域，请点在可见牙齿内部，避开唇部反光。';

// A closed smile can show one continuous strip of teeth without any
// cavity below it. Only the marked strip supplies the new opening edge.
function teethPath(c: Region, point: Point) {
  const { start, end, w, h, data, low, range } = c;
  const x = point[0] - c.x, y = point[1] - c.y;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x <= start || x >= end || y <= 0 || y >= h - 1)
    throw new Error(missingBand);
  const seed = y * w + x;
  // The weakest channel discounts red lipstick. A bright but strongly
  // coloured stroke should not connect the marked teeth to surrounding skin.
  const light = (p: number) => {
    const r = data[4 * p], g = data[4 * p + 1], b = data[4 * p + 2];
    return 2 * Math.min(r, g, b) - Math.max(r, g, b);
  };
  const shade = Math.min(low, c.at(x, c.path[x]));
  if (light(seed) - shade <= range * 0.23) throw new Error(missingBand);
  const halfway = (light(seed) + shade) / 2;
  const bounds = lipColumns(c);
  const upper = bounds.map(() => h), lower = bounds.map(() => 0);
  const seen = new Uint8Array(w * h);
  const queue = new Uint32Array(w * h);
  queue[0] = seed;
  seen[seed] = 1;
  let count = 1;
  for (let i = 0; i < count; i++) {
    const u = queue[i] % w, v = Math.floor(queue[i] / w);
    if (!v || v === h - 1 || data[4 * queue[i] + 3] !== 255) throw new Error(missingBand);
    upper[u - start] = Math.min(upper[u - start], v);
    lower[u - start] = Math.max(lower[u - start], v + 1);
    for (let j = Math.max(u - 1, start); j <= Math.min(u + 1, end); j++)
      for (let p = (v - 1) * w + j; p <= (v + 1) * w + j; p += w) {
        if (seen[p] || light(p) < halfway) continue;
        seen[p] = 1;
        queue[count++] = p;
      }
  }
  // Require depth as well as width, next to an observed lip contour.
  // An isolated glint or skin leaking to the crop cannot define a jaw.
  let supported = 0;
  for (const [i, { seam }] of bounds.entries()) {
    const depth = lower[i] - upper[i];
    const gap = Math.max(upper[i] - 1 - seam, seam - lower[i]);
    if (depth >= 2 && gap >= 0 && 2 * gap <= depth) supported++;
  }
  if (supported < bounds.length / 4) throw new Error(missingBand);
  // Follow the underside, never cross the painted teeth. Connect to
  // the unchanged corners with the same slope limit as the jaw mesh.
  const path = trace(bounds.length, h, (i, v) => {
    const { x: u, top, seam } = bounds[i];
    if (v < top || v < lower[i] || data[4 * (v * w + u) + 3] !== 255) return Infinity;
    if ((u === start || u === end) && v !== seam) return Infinity;
    return Math.abs(v - (lower[i] || seam));
  }, missingBand);
  for (const [i, column] of bounds.entries()) column.bottom = Math.max(column.bottom, path[i]);
  return { path, bounds };
}

type Jaw = {
  point?: Point;
  teethBand?: Point;
  face: Layer;
  recover?: (area: Box, missing: Point[]) => Layer;
};

// A pen line on bare skin can supply a perfectly good seam, but has no
// lower lip to carry. Look for thickness distinct from both the seam and
// the skin below, on both sides of the centre. Keep ambiguous smiles out.
function closedLip(c: Region, bounds: ReturnType<typeof lipColumns>, ends: number[], skin: ImageData) {
  const contrast = c.range * 0.15;
  let left = 0,
    right = 0;
  for (const [i, { x, seam, top, bottom }] of bounds.entries()) {
    if (smileEdge(c, x, bottom) !== seam || smileEdge(c, x, top) !== seam) return false;
    if (seam - top < 2 || bottom - seam < 2) continue;
    const mark = c.at(x, seam);
    // A wide dark opening may have a sharp edge on just one side.
    const rim = (d: number) => Math.max(c.at(x, seam + d), c.at(x, seam + 2 * d)) > mark + contrast;
    if (!rim(-1) || !rim(1)) continue;
    const shadeAt = (row: number) => luminance(skin.data, 4 * (i + row * skin.width));
    const below = Math.min(shadeAt(bottom + 1), shadeAt(ends[i] - c.y - 1));
    let band = 0;
    for (let v = seam + 1; v <= bottom; v++) {
      const shade = c.at(x, v);
      band = shade > mark + contrast && shade < below - contrast ? band + 1 : 0;
      if (band < 2) continue;
      if (2 * i < bounds.length) left++;
      else right++;
      break;
    }
  }
  // As in read(), require at least a quarter of the width, split across both sides.
  return Math.min(left, right) >= bounds.length / 8;
}

function jawLayers(c: Region, source: HTMLCanvasElement, jaw: Jaw, gap: number): Piece[] | undefined {
  if (jaw.point && jaw.teethBand) throw new Error('口腔暗线与连续露齿只需指定一处。');
  const marked = jaw.point || jaw.teethBand;
  const { path, bounds } = jaw.teethBand
    ? teethPath(c, jaw.teethBand)
    : jaw.point
      ? smilePath(c, jaw.point, gap)
      : { path: c.path.slice(c.start, c.end + 1), bounds: lipColumns(c) };
  // Keep the dark seam beneath visible teeth. On closed lips carry it
  // with the lower lip, so filtering sees ink along the opening edge.
  const offset = jaw.point ? 1 : 0;
  const x = c.x + c.start,
    w = path.length,
    y = c.y + Math.min(...path) + offset;
  // Keep the original upper outline as well as the moving edge. The two
  // may be separated by just one or two pixels of visible enamel.
  const starts = bounds.map(({ top }) => c.y + top);
  let face = jaw.face;
  if (
    !marked &&
    (w < 6 ||
      ![face.x, face.y].every(Number.isInteger) ||
      face.texture.width !== face.w ||
      face.texture.height !== face.h)
  )
    return;
  let support = mouthSupport(face);
  // On a turned face the usual strip can extend past the chin. Stop at
  // the outside contour only after the lip, cavity and full travel with
  // its non-folding taper fit. Interior gaps still need verified ink.
  let depth: Uint8Array | undefined;
  const ends = bounds.map(({ bottom }, i) => {
    const { reach, taper } = jawColumn(i, w, gap);
    const top = c.y + path[i] + offset;
    const lip = c.y + bottom + 1;
    const ideal = Math.max(top + gap, lip + reach + taper);
    if (!marked) return ideal;
    const minimum = Math.max(lip, top + gap, top + reach + taper);
    const u = x + i - face.x;
    const { data, width, height } = support.base;
    for (let row = minimum; row < ideal; row++) {
      const v = row - face.y;
      if (u < 0 || u >= width || v < 0 || v >= height) return row;
      const p = v * width + u;
      if (!data[4 * p + 3] && (depth ??= exterior(data, width))[p] === 0) return row;
    }
    return ideal;
  });
  const end = Math.max(...ends);
  const skin = source.getContext('2d')!.getImageData(x, c.y, w, end - c.y);
  if (!marked && !closedLip(c, bounds, ends, skin)) return;
  if (marked && jaw.recover) {
    const missing: Point[] = [];
    for (const [i, start] of starts.entries())
      for (let row = start; row < ends[i]; row++) if (!support.owns(x + i, row)) missing.push([x + i, row]);
    if (missing.length) {
      face = jaw.recover({ x: c.x, y: c.y, w: c.w, h: end - c.y }, missing);
      support = mouthSupport(face);
    }
  }
  const { owns, base } = support;
  // A continuous tooth band has no dark seam on its underside. Use the
  // original lip contour for the cavity, never a tooth or a lip highlight.
  const pigmentPath = jaw.teethBand ? c.path.slice(c.start, c.end + 1) : path;
  const samples = pigmentPath.map((v, i) => v * c.w + c.start + i).sort((a, b) => c.luma[a] - c.luma[b]);
  const pigment = 4 * samples[Math.floor(samples.length / 5)];
  const cavity = c.data.subarray(pigment, pigment + 4);
  function piece(name: string, h: number) {
    const texture = canvas(w, h),
      ctx = texture.getContext('2d')!;
    const layer: Piece = { x, y, w, h, texture, name, jaw: true };
    const image = ctx.createImageData(w, h);
    return {
      data: image.data,
      finish() {
        ctx.putImageData(image, 0, 0);
        return layer;
      },
    };
  }
  const lower = piece('mouth_closed', end - y);
  const inside = piece('mouth_open', c.y + Math.max(...path) + offset + gap - y);
  for (const [i, v] of path.entries()) {
    const top = c.y + v + offset;
    for (let row = starts[i]; row < ends[i]; row++) {
      // An opaque face can still be underpainting. Do not move it in
      // place of a lip or tooth owned by a separate foreground layer.
      const from = 4 * (x + i - face.x + (row - face.y) * base.width);
      const at = 4 * (i + (row - c.y) * w);
      if (!owns(x + i, row) || [0, 1, 2, 3].some((k) => base.data[from + k] !== skin.data[at + k])) {
        if (!marked) return;
        throw new Error(missingSupport);
      }
      if (row < top) continue;
      const to = 4 * (i + (row - y) * w);
      lower.data.set(base.data.subarray(from, from + 4), to);
      if (row < top + gap) {
        const edge = 4 * (pigmentPath[i] * c.w + c.start + i);
        const mix = Math.sin((Math.PI * (row - top + 0.5)) / gap);
        for (let k = 0; k < 3; k++) inside.data[to + k] = c.data[edge + k] * (1 - mix) + cavity[k] * mix;
        inside.data[to + 3] = 255;
      }
    }
  }
  return [lower.finish(), inside.finish()];
}

export function mouthLayers(source: HTMLCanvasElement, box: Box, jaw?: Jaw, corners = false): Piece[] {
  const c = read(source, box, false, corners);
  const { w, path, start, end, at, range, low, data } = c;
  const gap = jawDepth(end - start + 1);
  if (jaw) {
    const pieces = jawLayers(c, source, jaw, gap);
    if (pieces) return pieces;
  }
  const line = path
    .map((y, x) => y * w + x)
    .slice(start, end + 1)
    .sort((a, b) => c.luma[a] - c.luma[b]);
  const pigment = line[Math.floor(line.length / 5)];
  const lips = surface(c, 'mouth_closed'),
    open = surface(c, 'mouth_open', 2 * gap);
  const lining: number[] = [];
  const openings = [];
  const columns = lipColumns(c).map((column) => ({ ...column, edge: smileEdge(c, column.x, column.bottom) }));
  // Only a continuous horizontal band moves up. A narrow highlight
  // between the lip and the chin must stay with that lip.
  for (let i = 0; i < columns.length; ) {
    const first = i;
    let depth = 0;
    while (i < columns.length && columns[i].edge > columns[i].seam) {
      depth = Math.max(depth, columns[i].edge - columns[i].seam);
      i++;
    }
    if (i - first < 2 * depth) for (let j = first; j < i; j++) columns[j].edge = columns[j].seam;
    i++;
  }
  for (const { x, seam, arc, top: first, bottom, edge: split } of columns) {
    // Existing enamel already occupies part of the aperture. Preserve
    // its thickness without pushing a notch into the lower lip.
    const aperture = Math.round(2 * gap * arc);
    const height = Math.max(0, aperture - (split - seam));
    const lift = Math.min(height, Math.round(aperture / 3));
    for (let y = first; y <= bottom; y++) {
      lips.put(x, y, w * y + x);
      open.put(x, y + (y > split ? height - lift : -lift), w * y + x);
      if (y > split && at(x, y) > low + 0.15 * range && data[4 * (w * y + x) + 3] >= 128)
        lining.push(w * y + x);
    }
    const top = split - lift + 1;
    for (let y = top; y < top + height; y++) open.put(x, y, pigment);
    if (height > 2) openings.push({ x, top, height, arc });
  }
  const opened = open.finish();
  if (lining.length) {
    // Keep both rim strokes. Reflected colour from the lower lip fades
    // towards the corners and into the shadow beneath the upper lip.
    lining.sort((a, b) => c.luma[a] - c.luma[b]);
    const tint = lining[Math.floor(lining.length / 3)];
    const context = opened.texture.getContext('2d')!;
    const image = context.getImageData(0, 0, opened.w, opened.h);
    for (const { x, top, height, arc } of openings) {
      for (let row = 1; row < height - 1; row++) {
        const t = row / (height - 1);
        const light = arc * Math.sin(Math.PI * t) * (0.15 + 0.5 * t);
        const offset = ((top + row + c.y - opened.y) * opened.w + c.x + x - opened.x) * 4;
        for (let k = 0; k < 3; k++)
          image.data[offset + k] = data[4 * pigment + k] * (1 - light) + data[4 * tint + k] * light;
      }
    }
    context.putImageData(image, 0, 0);
  }
  return [lips.finish(), opened];
}
