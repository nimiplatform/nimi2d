import { extractSubject } from './foreground';

type Source = Pick<ImageData, 'width' | 'height' | 'data'>;
type Guide = Uint8ClampedArray | { regions: Uint8Array };

// A region map can be right even if the original has scenery or paper grain.
// It still has to locate independently observable edges in the painting.
export function mappedSubject(src: Source, guide: Guide) {
  return extractSubject(src, guide) ?? registeredScene(src, guide);
}

// When a flat-matte extraction disagrees with a plate, callers can preview
// this cut separately. Edge registration cannot tell whether omitted paint
// belongs to the subject. Never let that preview replace the default cut.
export function registeredScene(src: Source, guide: Guide, preview = false) {
  const { width, height, data } = src;
  const n = width * height;
  if (width < 3 || height < 3 || data.length !== 4 * n || !Number.isSafeInteger(n)) return null;
  for (let p = 3; p < data.length; p += 4) if (data[p] !== 255) return null;
  const mask = new Uint8Array(n);
  if ('regions' in guide) {
    if (guide.regions.length !== n) return null;
    for (let p = 0; p < n; p++) mask[p] = Number(guide.regions[p] !== 0);
  } else {
    if (guide.length !== 4 * n) return null;
    for (let p = 0; p < n; p++) mask[p] = Number(guide[p * 4 + 3] >= 128);
  }
  const offset = align(src, mask, preview);
  if (!offset) return null;
  const shift = (mask: Uint8Array) => {
    const { dx, dy } = offset,
      w = width,
      h = height;
    if (!dx && !dy) return mask;
    const out = new Uint8Array(w * h);
    for (let y = Math.max(0, dy); y < Math.min(h, h + dy); y++) {
      const row = (y - dy) * w;
      out.set(mask.subarray(row + Math.max(0, -dx), row + w + Math.min(0, -dx)), y * w + Math.max(0, dx));
    }
    return out;
  };
  const ink = unmix(src, shift(mask));
  return {
    ink,
    strong: (p: number) => ink[4 * p + 3] === 255,
    aligned: 'regions' in guide ? shift(guide.regions) : undefined,
  };
}

function gradient(data: Uint8ClampedArray, pixel: number, step: number) {
  const a = pixel * 4,
    b = (pixel - step) * 4;
  const r = data[a] - data[b],
    g = data[a + 1] - data[b + 1],
    b0 = data[a + 2] - data[b + 2];
  return Math.sqrt(r * r + g * g + b0 * b0);
}

// Allow raster rounding in a common translation. Only translate the guide,
// never resample or move the source. The same offset applies to every part.
function align(src: Source, mask: Uint8Array, preview: boolean) {
  const { width: w, height: h, data } = src;
  const r = Math.min(6, Math.ceil(Math.min(w, h) / 384));
  const edgeX: number[] = [],
    edgeY: number[] = [];
  const flank = 2 * r + 1,
    margin = flank + 2 * r + 1;
  for (let y = margin; y < h - margin; y++)
    for (let x = margin; x < w - margin; x++) {
      const p = y * w + x;
      if (mask[p] !== mask[p - 1]) edgeX.push(p);
      if (mask[p] !== mask[p - w]) edgeY.push(p);
    }
  if (!edgeX.length || !edgeY.length) return;
  // Bound the search even for broken, high-frequency maps.
  const sample = (points: number[]) => {
    const step = Math.ceil(points.length / (2 * (w + h)));
    return step === 1 ? points : points.filter((_, i) => i % step === 0);
  };
  const xs = sample(edgeX),
    ys = sample(edgeY);
  function response(points: number[], stride: number, offset: number) {
    let strength = 0;
    for (const q of points) strength += gradient(data, q + offset, stride);
    return strength / points.length;
  }
  const score = (offset: number) => response(xs, 1, offset) + response(ys, w, offset);
  let dx = 0,
    dy = 0,
    best = score(0);
  // The central band reaches another radius past the permissible shift.
  // A peak there is evidence of an offset the registration cannot undo.
  for (let v = -2 * r; v <= 2 * r; v++)
    for (let u = -2 * r; u <= 2 * r; u++) {
      const merit = score(v * w + u);
      if (merit > best) {
        best = merit;
        dx = u;
        dy = v;
      }
    }
  if (Math.max(Math.abs(dx), Math.abs(dy)) > r) return;
  // A nearby stroke is not sufficient. Compare the central band with
  // equally wide flanks. Unrelated edges should win one in three at random.
  let hits = 0;
  let exact = preview;
  for (const [points, stride] of [
    [xs, 1],
    [ys, w],
  ] as const) {
    let wins = 0,
      centered = 0;
    for (const q of points) {
      const at = q + dy * w + dx;
      // Dense hatching can put a stronger edge elsewhere in either flank.
      // Compare the same three locations without searching along the line.
      if (
        exact &&
        gradient(data, at, stride) >
          Math.max(gradient(data, at - flank * stride, stride), gradient(data, at + flank * stride, stride))
      )
        centered++;
      let near = 0,
        far = 0;
      for (let j = -flank - r; j <= flank + r; j++) {
        const value = gradient(data, at + j * stride, stride);
        if (Math.abs(j) <= r) near = Math.max(near, value);
        else far = Math.max(far, value);
      }
      if (near > far) wins++;
    }
    // Require support on both axes above chance by three standard deviations.
    const chance = points.length / 3 + Math.sqrt(2 * points.length);
    if (wins <= chance) return;
    // The broader test still has to beat chance on both axes. Only an
    // explicit review can rely on an exact majority on each axis.
    exact &&= centered > Math.max(chance, points.length / 2);
    hits += wins;
  }
  if (!exact && 2 * hits <= xs.length + ys.length) return;
  return { dx, dy };
}

function unmix({ width: w, height: h, data }: Source, m: Uint8Array) {
  const n = w * h;
  // A one pixel band in the eight-neighbourhood is the only place where
  // foreground and backdrop can mix. The samples in the two interiors are
  // untouched, including white marks on clothing.
  const core = new Uint8Array(n);
  let sum = 0,
    count = 0;
  for (let p = 0; p < n; p++) {
    let edge = false;
    const x = p % w,
      y = Math.floor(p / w);
    for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1) && !edge; v++)
      for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
        if (m[p] !== m[v * w + u]) {
          edge = true;
          break;
        }
      }
    if (!edge) {
      core[p] = 1;
      if (!m[p] && x > 0) {
        for (let c = 0; c < 3; c++) sum += (data[4 * p + c] - data[4 * (p - 1) + c]) ** 2;
        count++;
      }
    }
  }
  const noise = count ? sum / count : 0;
  const out = new Uint8ClampedArray(data),
    s = new Float64Array(8);
  for (let p = 0; p < n; p++) {
    const i = 4 * p;
    if (core[p]) {
      if (!m[p]) out.fill(0, i, i + 4);
      continue;
    }
    const x = p % w,
      y = Math.floor(p / w);
    s.fill(0);
    for (let v = Math.max(0, y - 3); v <= Math.min(h - 1, y + 3); v++)
      for (let u = Math.max(0, x - 3); u <= Math.min(w - 1, x + 3); u++) {
        const q = v * w + u;
        if (!core[q]) continue;
        const k = 4 * m[q];
        s[k]++;
        for (let c = 0; c < 3; c++) s[k + c + 1] += data[4 * q + c];
      }
    let a = m[p];
    if (s[0] && s[4]) {
      let den = noise,
        num = noise * a;
      for (let c = 0; c < 3; c++) {
        const b = s[c + 1] / s[0];
        const diff = s[c + 5] / s[4] - b;
        s[c + 5] = diff;
        num += (data[i + c] - b) * diff;
        den += diff * diff;
      }
      if (den > 0) a = Math.min(1, Math.max(0, num / den));
      if (a !== 0 && a !== 1) for (let c = 0; c < 3; c++) out[i + c] += (1 - a) * s[c + 5];
    }
    out[i + 3] = 255 * a;
    if (!out[i + 3]) out.fill(0, i, i + 3);
  }
  return out;
}
