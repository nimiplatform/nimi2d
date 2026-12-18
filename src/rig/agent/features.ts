import { canvas, pixels } from '../artwork';
import type { Box, Layer } from '../rig';

type Piece = Omit<Layer, 'id'>;
const missingEye = '无法分清睫缘、虹膜和眼白，请框住一只完整的睁眼，避开眉毛。';
const missingMouth = '无法找到完整唇线，请框住左右嘴角，避开鼻子和下巴。';

function pigment(source: HTMLCanvasElement, box: Box, eye: boolean) {
  const x = Math.floor(box.x),
    y = Math.floor(box.y),
    w = Math.ceil(box.x + box.w) - x,
    h = Math.ceil(box.y + box.h) - y;
  const message = eye ? missingEye : missingMouth;
  if (
    ![x, y, w, h].every(Number.isSafeInteger) ||
    w < 6 ||
    h < 3 ||
    x < 0 ||
    y < 0 ||
    x + w > source.width ||
    y + h > source.height ||
    w < h
  )
    throw new Error(message);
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
    luma[i] = (data[p] + 2 * data[p + 1] + data[p + 2]) / 4;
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
  if (!n || range < 24) throw new Error(message);
  const at = (u: number, v: number) => luma[v * w + u];
  return { x, y, w, h, data, luma, at, low, range };
}

function read(source: HTMLCanvasElement, box: Box, eye: boolean) {
  const c = pigment(source, box, eye);
  const { w, h, data, at, low, range } = c;
  const message = eye ? missingEye : missingMouth;
  // Trace one continuous line of dark ink across the crop. A pupil, wrinkle
  // or earring alone cannot supply a coherent lid or lip seam.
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
      cost[i] = score + (at(u, v) - low) / range + 1.25 * ((v + 0.5) / h - (eye ? 0.36 : 0.5)) ** 2;
    }
  }
  const path: number[] = new Array(w);
  let row = 0;
  for (let i = 1; i < h; i++) if (cost[(i + 1) * w - 1] < cost[(row + 1) * w - 1]) row = i;
  for (let i = w - 1; i >= 0; i--) {
    path[i] = row;
    row += last[row * w + i];
  }
  const ink = low + 0.46 * range;
  let start = 0,
    end = -1,
    first = 0,
    supported = 0;
  for (let u = 0; u < w; u++) {
    const v = path[u],
      mark = at(u, v);
    if (mark > ink) {
      first = u + 1;
      continue;
    }
    if (u - first > end - start) {
      start = first;
      end = u;
    }
    let above = eye && v === 0,
      below = false;
    for (let q = 0; q < h; q++)
      if (data[4 * (q * w + u) + 3] >= 128 && at(u, q) > mark + 0.23 * range) {
        if (q < v) above = true;
        if (q > v) below = true;
      }
    if (above && below) supported++;
  }
  if (end - start + 1 < w * 0.5 || supported < 0.25 * w) throw new Error(message);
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
  for (let x = left + 1; x < right; x++)
    for (let y = (path?.[x] ?? -1) + 1; y < (inner?.[x] ?? h); y++) {
      const i = y * w + x;
      if (!irisMask[i] || c.luma[i] < low + range * 0.28) continue;
      let local = 0;
      for (const step of [-1, 1, -w, w]) {
        let min = 255;
        for (let d = 1; d <= radius; d++) {
          const j = i + d * step;
          if (j < 0 || j >= w * h || j % w < left || j % w > right) break;
          min = Math.min(min, c.luma[j]);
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
    texture.height !== h ||
    hint.w < 2 ||
    hint.h < 2 ||
    hint.w > w * 0.65
  )
    throw new Error(missingEye);
  const { data: original } = pixels(texture);
  const c = pigment(source, aperture, true);
  const active = (i: number) => original[4 * i + 3] >= 128 && c.data[4 * i + 3] >= 128;
  const x0 = hint.x - x,
    y0 = hint.y - y;
  const cx = x0 + Math.floor(hint.w / 2),
    cy = y0 + Math.floor(hint.h / 2);
  if (cx < 0 || cx >= w || cy < 0 || cy >= h || !active(cy * w + cx)) throw new Error(missingEye);
  const left = Math.max(0, x0),
    right = Math.min(w, x0 + hint.w) - 1;
  const shade = c.low + 0.57 * c.range;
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
  if (dark < 0 || span < hint.w * 0.5 || rows < Math.max(2, hint.h * 0.5) || !mask[cy * w + cx])
    throw new Error(missingEye);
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
  const glint = markGlint(c, supported, left, right);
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

export function eyeLayers(source: HTMLCanvasElement, box: Box, side: 'L' | 'R', hint?: Box): Piece[] {
  const c = read(source, box, true);
  const { w, h, path, start, end, low, range, at } = c;
  const prefix = 'eye_' + side + '_';
  const white = surface(c, prefix + 'sclera'),
    iris = surface(c, prefix + 'iris'),
    light = surface(c, prefix + 'highlight');
  const lash = surface(c, prefix + 'lash'),
    closed = surface(c, prefix + 'closed');

  // The strongly pigmented region extending *below* the continuous upper
  // rim locates the iris, even in an off-centre gaze. Bridge small glints.
  const shade = low + 0.57 * range;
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
    if (hint.x < c.x || hint.x + hint.w > c.x + w || right <= left) throw new Error(missingEye);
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
    if (visible * 2 < right - left + 1) throw new Error(missingEye);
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

  const glint = hint ? -1 : markGlint(c, irisMask, left, right, path, inner);
  const thickness = Math.max(1, Math.round(h * 0.12));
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
    const lid = path[start] * (1 - t) + path[end] * t + 0.16 * h * Math.sin(Math.PI * t);
    for (let y = Math.floor(lid) - thickness; y <= Math.ceil(lid) + thickness; y++) {
      const coverage = Math.min(1, (thickness + 1) / 2 - Math.abs(y - lid));
      closed.put(x, y, top * w + x, coverage);
    }
  }
  const aperture = white.finish();
  if (hint) return [...irisLayers(source, aperture, hint, side), lash.finish(), closed.finish()];
  const layers = [aperture, iris.finish()];
  if (layers[1].w >= layers[0].w) throw new Error(missingEye);
  if (glint >= 0) layers.push(light.finish());
  return [...layers, lash.finish(), closed.finish()];
}

function smileEdge(c: Region, x: number, bottom: number) {
  const seam = c.path[x];
  let peak = 0,
    colourSpread = 0;
  for (let y = seam + 1; y <= bottom; y++) {
    const i = (y * c.w + x) * 4;
    if (c.data[i + 3] < 128) break;
    // Look for an enclosed light band in every colour channel. A red
    // lower lip can be bright in luma without being part of the smile.
    const light = Math.min(c.data[i], c.data[i + 1], c.data[i + 2]);
    if (light > peak) {
      peak = light;
      colourSpread = Math.max(c.data[i], c.data[i + 1], c.data[i + 2]) - light;
    }
    if (peak - Math.max(c.at(x, seam), c.at(x, y)) > Math.max(colourSpread, c.range / 2)) return y - 1;
  }
  return seam;
}

export function mouthLayers(source: HTMLCanvasElement, box: Box): Piece[] {
  const c = read(source, box, false);
  const { w, h, path, start, end, at, range, low, data } = c;
  const gap = Math.max(1, Math.round((end - start + 1) * 0.11));
  const line = path
    .map((y, x) => y * w + x)
    .slice(start, end + 1)
    .sort((a, b) => c.luma[a] - c.luma[b]);
  const pigment = line[Math.floor(line.length / 5)];
  const lips = surface(c, 'mouth_closed'),
    open = surface(c, 'mouth_open', 2 * gap);
  const lining: number[] = [];
  const openings = [];
  const columns = Array.from({ length: end - start + 1 }, (_, i) => {
    const x = start + i;
    const seam = path[x];
    const arc = Math.sin((Math.PI * (x - start)) / (end - start));
    const radius = Math.round(arc * h * 0.4);
    const bottom = Math.min(h - 1, seam + radius);
    return { x, seam, arc, radius, bottom, edge: smileEdge(c, x, bottom) };
  });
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
  for (const { x, seam, arc, radius, bottom, edge: split } of columns) {
    // Existing enamel already occupies part of the aperture. Preserve
    // its thickness without pushing a notch into the lower lip.
    const aperture = Math.round(2 * gap * arc);
    const height = Math.max(0, aperture - (split - seam));
    const lift = Math.min(height, Math.round(aperture / 3));
    for (let y = Math.max(0, seam - radius); y <= bottom; y++) {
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
