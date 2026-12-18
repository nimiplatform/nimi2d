import { tolerance } from '../foreground';

type Source = Pick<ImageData, 'width' | 'height' | 'data'>;
type Pockets = { pixels: Uint8Array; registered: boolean };

export type InkGap = {
  bounds: [number, number, number, number];
  pixels: number;
  enclosedPixels: number;
  regions: number[];
  supportedPixels: number;
};

// Exterior-connected cuts and fully enclosed holes need separate counts.
function spaces(solid: Uint8Array, w: number, queue: Uint32Array) {
  const n = solid.length;
  const outside = new Uint8Array(n);
  let end = 0;
  function visit(p: number) {
    if (solid[p] || outside[p]) return;
    outside[p] = 1;
    queue[end++] = p;
  }
  for (let x = 0; x < w; x++) {
    visit(x);
    visit(n - w + x);
  }
  for (let p = 0; p < n; p += w) {
    visit(p);
    visit(p + w - 1);
  }
  for (let i = 0; i < end; i++) {
    const p = queue[i];
    if (p >= w) visit(p - w);
    if (p + w < n) visit(p + w);
    if (p % w) visit(p - 1);
    if (p % w !== w - 1) visit(p + 1);
  }
  return outside;
}

// Estimate the relative frequency of each source colour on solid interiors
// and on open backdrop. Exclude the very slits and holes being examined.
function strokes(src: Source, solid: Uint8Array, outside: Uint8Array, span: number) {
  const { width: w, data } = src;
  const n = solid.length;
  const distance = new Uint16Array(n).fill(span + 1);
  const edge = (p: number, q: number) => {
    distance[p] = solid[p] !== solid[q] ? 1 : Math.min(distance[p], distance[q] + 1);
  };
  for (let p = 0; p < n; p++) {
    if (p >= w) edge(p, p - w);
    if (p % w) edge(p, p - 1);
  }
  for (let p = n - 1; p >= 0; p--) {
    if (p + w < n) edge(p, p + w);
    if (p % w !== w - 1) edge(p, p + 1);
  }

  const levels = Math.ceil(256 / tolerance);
  const paint = new Uint32Array(levels ** 3);
  const backdrop = new Uint32Array(paint.length);
  const cell = (p: number) => {
    const i = p * 4;
    return (
      Math.floor(data[i] / tolerance) +
      levels * (Math.floor(data[i + 1] / tolerance) + levels * Math.floor(data[i + 2] / tolerance))
    );
  };
  let inside = 0,
    open = 0;
  for (let p = 0; p < n; p++) {
    if (data[p * 4 + 3] !== 255) continue;
    if (solid[p] && distance[p] > 1) {
      paint[cell(p)]++;
      inside++;
    } else if (outside[p] && distance[p] > span) {
      backdrop[cell(p)]++;
      open++;
    }
  }
  if (!inside || !open) return;
  const evidence = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    if (solid[p] || data[p * 4 + 3] !== 255 || distance[p] > span) continue;
    const k = cell(p);
    evidence[p] = Number(paint[k] * open > backdrop[k] * inside);
  }
  return { evidence, cell, backdrop, open, span };
}

// Input is the registered region map (at most sixteen labels). The mask
// indexes areas from one. Owners report agreement within this map only.
// Two sides on one garment may bound a real opening. Preview before use.
export function inkGaps(source: Source, labels: Uint8Array, ink: Uint8ClampedArray, pockets?: Pockets) {
  const { width: w, height: h } = source;
  const n = w * h;
  const mask = new Uint8Array(n),
    owners = new Uint8Array(n);
  const areas: InkGap[] = [];
  const solid = new Uint8Array(n);
  for (let p = 0; p < n; p++) solid[p] = Number(!!labels[p] && ink[4 * p + 3] >= 128);
  const queue = new Uint32Array(n);
  const outside = spaces(solid, w, queue);
  const span = Math.ceil(Math.min(w, h) / 64);
  const colours = strokes(source, solid, outside, span);
  if (!colours) return { areas, mask, owners };
  if (pockets) enclosedInk(source, labels, ink, colours, outside, queue, pockets);
  const { evidence } = colours;

  // Vote along each cross-section. Two solid banks must bound the run.
  // An outline open to the exterior is just as important as an internal hole.
  const sides = new Uint16Array(n);
  const votes = new Int8Array(n);
  const crossings = new Uint8Array(n);
  const line = (start: number, stride: number, length: number, step: number) => {
    let left = -1;
    for (let i = 0; i < length; i++) {
      const p = start + i * stride;
      if (!solid[p]) continue;
      const size = i - left - 1;
      if (left >= 0 && size > 0 && size * step <= span) {
        const q = start + left * stride;
        const banks = (1 << (labels[p] - 1)) | (1 << (labels[q] - 1));
        let hits = 0;
        for (let j = q + stride; j < p; j += stride) hits += evidence[j];
        const vote = hits * 2 > size ? 1 : -1;
        for (let j = q + stride; j < p; j += stride) {
          crossings[j]++;
          votes[j] += vote;
          sides[j] |= banks;
        }
      }
      left = i;
    }
  };
  for (let y = 0; y < h; y++) {
    line(y * w, 1, w, 1);
    line(y * w, w + 1, Math.min(h - y, w), Math.SQRT2);
    line(y * w + w - 1, w - 1, Math.min(h - y, w), Math.SQRT2);
  }
  for (let x = 0; x < w; x++) {
    line(x, w, h, 1);
    if (x > 0) line(x, w + 1, Math.min(w - x, h), Math.SQRT2);
    if (x < w - 1) line(x, w - 1, Math.min(x + 1, h), Math.SQRT2);
  }

  // Limit review to three coherent marks, each covering more than one
  // square of the search width. This keeps small antialias specks out.
  const top: Uint32Array[] = [];
  for (let p = 0; p < n; p++) {
    if (!evidence[p] || votes[p] <= 0) continue;
    let end = 1;
    queue[0] = p;
    evidence[p] = 0;
    for (let j = 0; j < end; j++) {
      const q = queue[j],
        x = q % w,
        y = Math.floor(q / w);
      for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 1); v++)
        for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 1); u++) {
          const t = v * w + u;
          if (!evidence[t] || votes[t] <= 0) continue;
          evidence[t] = 0;
          queue[end++] = t;
        }
    }
    if (end <= span * span || (top.length === 3 && end <= top[2].length)) continue;
    top.push(queue.slice(0, end));
    top.sort((a, b) => b.length - a.length);
    if (top.length > 3) top.pop();
  }
  for (const group of top) {
    let left = w,
      topY = h,
      right = 0,
      bottom = 0,
      banks = 0,
      enclosedPixels = 0,
      supportedPixels = 0;
    for (const p of group) {
      const x = p % w,
        y = Math.floor(p / w);
      left = Math.min(left, x);
      topY = Math.min(topY, y);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, y + 1);
      banks |= sides[p];
      mask[p] = areas.length + 1;
      if (!outside[p]) enclosedPixels++;
      // At least two directions agree and none mention a second owner.
      // Preserve all existing labels and partially transparent edges.
      const bits = sides[p];
      if (crossings[p] > 1 && bits && !(bits & (bits - 1)) && !labels[p] && !ink[4 * p + 3]) {
        owners[p] = 32 - Math.clz32(bits);
        supportedPixels++;
      }
    }
    const regions: number[] = [];
    for (let bit = 0; bit < 16; bit++) if (banks & (1 << bit)) regions.push(bit + 1);
    areas.push({
      bounds: [left, topY, right - left, bottom - topY],
      pixels: group.length,
      enclosedPixels,
      regions,
      supportedPixels,
    });
  }
  return { areas, mask, owners };
}

// A whole detail can be painted in the map's background colour. Offer
// enclosed ink only if its surroundings agree and the original colours
// favour paint over backdrop. A real opening can still look like paint.
function enclosedInk(
  source: Source,
  labels: Uint8Array,
  ink: Uint8ClampedArray,
  { evidence, cell, backdrop, open, span }: NonNullable<ReturnType<typeof strokes>>,
  outside: Uint8Array,
  queue: Uint32Array,
  { pixels: result, registered }: Pockets,
) {
  const w = source.width;
  const marks = new Map<number, { bins: Map<number, number>; size: number }>();
  const mixed: { owner: number; points: Uint32Array }[] = [];
  for (let p = 0; p < labels.length; p++) {
    if (labels[p] || outside[p]) continue;
    let end = 1,
      owner = 0,
      hits = 0;
    queue[0] = p;
    outside[p] = 2;
    for (let i = 0; i < end; i++) {
      const k = queue[i];
      hits += evidence[k];
      if (source.data[k * 4 + 3] !== 255) owner = -1;
      // Enclosed components never touch the frame.
      for (const q of [k - w, k - 1, k + 1, k + w]) {
        if (labels[q]) {
          owner = owner && owner !== labels[q] ? -1 : labels[q];
        } else if (!outside[q]) {
          queue[end++] = q;
          outside[q] = 2;
        }
      }
    }
    if (owner <= 0 || !hits) continue;
    if (hits * 2 <= end) {
      if (registered && end <= span * span) mixed.push({ owner, points: queue.slice(0, end) });
      continue;
    }
    if (registered) {
      const local = marks.get(owner) ?? { bins: new Map<number, number>(), size: 0 };
      marks.set(owner, local);
      local.size += end;
      for (let i = 0; i < end; i++) {
        const k = cell(queue[i]);
        local.bins.set(k, (local.bins.get(k) ?? 0) + 1);
      }
    }
    for (let i = 0; i < end; i++) {
      const q = queue[i];
      if (ink[q * 4 + 3] === 0) result[q] = owner;
    }
  }
  // Line art may use one ink for the scenery and for fine marks such
  // as pupils. Compare ambiguous, enclosed details against independent
  // marks in the same region. Proposals never vote for one another.
  for (const { owner, points } of mixed) {
    const local = marks.get(owner);
    if (!local) continue;
    let hits = 0;
    for (const p of points) {
      const k = cell(p);
      if ((local.bins.get(k) ?? 0) * open > backdrop[k] * local.size) hits++;
    }
    if (hits * 2 > points.length) for (const p of points) if (ink[p * 4 + 3] === 0) result[p] = owner;
  }
  for (let p = 0; p < outside.length; p++) if (outside[p] === 2) outside[p] = 0;
}

// A false hole in an opaque scene also creates a translucent outline.
// Include that outline only if the selected repair closes it completely
// inside its own region. Never touch an exterior or another layer.
function includeFringe(source: Source, labels: Uint8Array, ink: Uint8ClampedArray, pixels: Uint8Array) {
  const n = labels.length,
    w = source.width;
  const seen = new Uint8Array(n),
    queue = new Uint32Array(n);
  for (let p = 0; p < n; p++) {
    const owner = labels[p];
    if (!owner || ink[p * 4 + 3] === 255 || seen[p]) continue;
    queue[0] = p;
    seen[p] = 1;
    let end = 1,
      enclosed = true,
      adjacent = false;
    for (let i = 0; i < end; i++) {
      const k = queue[i];
      if (source.data[k * 4 + 3] !== 255 || k < w || k >= n - w || k % w === 0 || k % w === w - 1) {
        enclosed = false;
        continue;
      }
      for (const q of [k - w, k - 1, k + 1, k + w]) {
        if (pixels[q] === owner) adjacent = true;
        else if (labels[q] !== owner) enclosed = false;
        else if (ink[q * 4 + 3] !== 255 && !seen[q]) {
          queue[end++] = q;
          seen[q] = 1;
        }
      }
    }
    if (enclosed && adjacent) for (let i = 0; i < end; i++) pixels[queue[i]] = owner;
  }
}

export function inkOptions(source: Source, labels: Uint8Array, ink: Uint8ClampedArray, registered = false) {
  const pixels = new Uint8Array(labels.length);
  const { areas, owners, mask } = inkGaps(source, labels, ink, { pixels, registered });
  const w = source.width;
  const byRegion = new Map<
    number,
    { region: number; count: number; left: number; top: number; right: number; bottom: number }
  >();
  for (let p = 0; p < pixels.length; p++) {
    // A stroke running to the edge of a part may have only one crossing
    // near its tip. Offer its continuous run when all banks name the
    // same part and the stroke also has an independently supported core.
    const gap = areas[mask[p] - 1];
    if (gap?.supportedPixels && gap.regions.length === 1 && !labels[p] && !ink[4 * p + 3])
      pixels[p] = gap.regions[0];
    pixels[p] ||= owners[p];
  }
  if (registered) includeFringe(source, labels, ink, pixels);
  for (let p = 0; p < pixels.length; p++) {
    const region = pixels[p];
    if (!region) continue;
    const x = p % w,
      y = Math.floor(p / w);
    const option = byRegion.get(region);
    if (!option) byRegion.set(region, { region, count: 1, left: x, top: y, right: x + 1, bottom: y + 1 });
    else {
      option.count++;
      option.left = Math.min(option.left, x);
      option.top = Math.min(option.top, y);
      option.right = Math.max(option.right, x + 1);
      option.bottom = Math.max(option.bottom, y + 1);
    }
  }
  // Only offer what fits in the visual comparison. Isolated edge noise
  // cannot trigger an edit of a full layer.
  const options = [...byRegion.values()]
    .filter((s) => s.count > Math.ceil(Math.min(w, source.height) / 64))
    .sort((a, b) => b.count - a.count)
    .slice(0, 3);
  return { pixels, options, areas };
}

export function restoreInk(
  source: Source,
  labels: Uint8Array,
  ink: Uint8ClampedArray,
  review: ReturnType<typeof inkOptions>,
  selected: number[],
) {
  const ids = new Set(selected);
  if (
    ids.size !== selected.length ||
    selected.some((id) => !review.options.some((item) => item.region === id))
  )
    throw new Error('只能补回对照图中已列出的部件。');
  for (let p = 0; p < labels.length; p++) {
    const id = review.pixels[p],
      i = p * 4;
    if (!ids.has(id) || (labels[p] && labels[p] !== id) || source.data[i + 3] !== 255) continue;
    labels[p] = id;
    ink.set(source.data.subarray(i, i + 4), i);
  }
}
