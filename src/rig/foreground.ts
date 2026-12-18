type Pixels = { width: number; height: number; data: Uint8ClampedArray };
type Guide = Uint8ClampedArray | { regions: Uint8Array };

// Paint on a flat matte often includes a few levels of colour noise.
// Only a consistent perimeter can identify the background.
export const tolerance = 8;

// Fit a gently varying sheet from the original pixels outside the guide.
// Verify the fit on the perimeter and separately across the interior. A
// split backdrop or a guide that cuts through the figure cannot supply it.
function paperPlane({ width, height, data }: Pixels, outside: number[], present: (p: number) => boolean) {
  const n = outside.length;
  let x = 0,
    y = 0;
  for (const p of outside) {
    x += p % width;
    y += Math.floor(p / width);
  }
  x /= n;
  y /= n;
  let xx = 0,
    xy = 0,
    yy = 0;
  const offset = [0, 0, 0],
    dx = [0, 0, 0],
    dy = [0, 0, 0];
  for (const p of outside) {
    const u = (p % width) - x,
      v = Math.floor(p / width) - y;
    xx += u * u;
    xy += u * v;
    yy += v * v;
    for (let c = 0; c < 3; c++) {
      const value = data[4 * p + c];
      offset[c] += value;
      dx[c] += value * u;
      dy[c] += value * v;
    }
  }
  const det = xx * yy - xy * xy;
  if (det <= 0) return;
  for (let c = 0; c < 3; c++) {
    offset[c] /= n;
    const u = dx[c],
      v = dy[c];
    dx[c] = (u * yy - v * xy) / det;
    dy[c] = (v * xx - u * xy) / det;
  }
  const paper = (p: number, c: number) =>
    Math.min(255, Math.max(0, offset[c] + dx[c] * ((p % width) - x) + dy[c] * (Math.floor(p / width) - y)));
  const agrees = (p: number) =>
    offset.every((_, c) => Math.abs(data[4 * p + c] - paper(p, c)) <= tolerance / 2);
  if (outside.filter(agrees).length < n * 0.9) return;
  let samples = 0,
    matched = 0;
  const stepX = Math.ceil(width / 64),
    stepY = Math.ceil(height / 64);
  for (let v = stepY; v < height - 1; v += stepY)
    for (let u = stepX; u < width - 1; u += stepX) {
      const p = v * width + u;
      if (present(p)) continue;
      samples++;
      if (agrees(p)) matched++;
    }
  if (samples && matched >= samples * 0.9) return paper;
}

export function subjectPixels(source: Pixels, guide?: Guide): Uint8ClampedArray<ArrayBuffer> | null {
  return extractSubject(source, guide)?.ink ?? null;
}

function estimatePaper({ width, height, data }: Pixels, guide?: Guide) {
  const count = width * height;
  if (width < 3 || height < 3) return null;

  const edge: number[] = [];
  for (let x = 0; x < width; x++) edge.push(x, count - width + x);
  for (let y = 1; y < height - 1; y++) edge.push(y * width, (y + 1) * width - 1);
  const coverage =
    guide && ('regions' in guide ? guide.regions.length === count : guide.length === data.length)
      ? guide
      : undefined;
  const present = (p: number) =>
    !!coverage && ('regions' in coverage ? coverage.regions[p] !== 0 : coverage[4 * p + 3] >= 128);
  const outside = coverage ? edge.filter((p) => !present(p)) : [];
  const reference = outside.length > edge.length / 2 ? outside : edge;
  const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1];
  const matte = [0, 1, 2].map((c) => median(reference.map((p) => data[p * 4 + c])));
  // A region guide gives us samples of the paper, even for a portrait
  // that reaches the bottom edge. Measure small variations on the paper
  // itself. Reject split backgrounds instead of expanding the colour key.
  const noise = matte.map((value, c) => {
    if (reference === edge) return 0;
    const spread = median(reference.map((p) => Math.abs(data[p * 4 + c] - value)));
    return spread <= tolerance ? 2 * spread : 0;
  });
  let plane: ReturnType<typeof paperPlane>;
  const background = (p: number, c: number) => (plane ? plane(p, c) : matte[c]);
  const contrast = (i: number, rgba = data) =>
    Math.max(
      0,
      Math.abs(rgba[i] - background(i >> 2, 0)) - noise[0],
      Math.abs(rgba[i + 1] - background(i >> 2, 1)) - noise[1],
      Math.abs(rgba[i + 2] - background(i >> 2, 2)) - noise[2],
    );
  const plain = (p: number) => contrast(p * 4) <= tolerance / 2;
  const seeds = edge.filter(plain).length;
  if (seeds < edge.length * 0.9) {
    // A cropped portrait or an outstretched arm can cover a whole stretch
    // of the perimeter. Require the same matte across the picture and
    // exclude only strokes that continue into the drawing from the edge.
    const diagonal = (plain(0) && plain(count - 1)) || (plain(width - 1) && plain(count - width));
    const depth = Math.ceil(Math.min(width, height) / 64);
    const cropped = edge.filter((p) => {
      const step = p < width ? width : p >= count - width ? -width : p % width ? -1 : 1;
      for (let k = 0; k <= depth; k++) if (contrast((p + k * step) * 4) < 3 * tolerance) return false;
      return true;
    }).length;
    if (!diagonal || seeds <= edge.length / 2 || seeds < (edge.length - cropped) * 0.9) {
      if (outside.length <= edge.length / 2) return null;
      plane = paperPlane({ width, height, data }, outside, present);
      if (!plane) return null;
      noise.fill(0);
    }
  }
  return { edge, coverage, present, matte, plane, background, contrast };
}

// For visual review, measure colour distance in units of the same paper
// tolerance as extraction. Unlike the fill, do not discount colour noise.
export function paperDistance(source: Pixels, regions: Uint8Array) {
  for (let i = 3; i < source.data.length; i += 4) if (source.data[i] !== 255) return;
  const model = estimatePaper(source, { regions });
  if (!model) return;
  const { background } = model;
  return (p: number, data = source.data, at = p) =>
    Math.max(
      Math.abs(data[4 * at] - background(p, 0)),
      Math.abs(data[4 * at + 1] - background(p, 1)),
      Math.abs(data[4 * at + 2] - background(p, 2)),
    ) / tolerance;
}

export function extractSubject({ width, height, data }: Pixels, guide?: Guide) {
  const count = width * height;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    data.length !== count * 4
  )
    return null;
  let least = 255,
    most = 0,
    visible = 0;
  for (let i = 3; i < data.length; i += 4) {
    least = Math.min(least, data[i]);
    most = Math.max(most, data[i]);
    if (data[i] >= 16) visible++;
  }
  if (visible < count / 200) return null;
  if (least < 255) return least < most ? { ink: new Uint8ClampedArray(data), strong: () => true } : null;
  const model = estimatePaper({ width, height, data }, guide);
  if (!model) return null;
  const { edge, coverage, present, matte, plane, background, contrast } = model;

  // Four-connected fill preserves enclosed light fabric and eye highlights,
  // including shapes that have only a one-pixel outline at the corners.
  const result = new Uint8ClampedArray(data);
  const queue = new Uint32Array(count);
  const nearMatte = new Uint8Array(count);
  const adjacent = (p: number, fn: (q: number) => void) => {
    if (p % width) fn(p - 1);
    if (p % width !== width - 1) fn(p + 1);
    if (p >= width) fn(p - width);
    if (p < count - width) fn(p + width);
  };
  let end = 0;
  const visit = (p: number) => {
    const i = p * 4;
    if (nearMatte[p]) return;
    const d = contrast(i);
    // A second antialiased pixel can follow a very faint first sample.
    // The faint sample extends the colour correction but stops the fill.
    if (d <= tolerance * 4) nearMatte[p] = 1;
    if (d > tolerance) return;
    result[i] = result[i + 1] = result[i + 2] = result[i + 3] = 0;
    queue[end++] = p;
  };
  for (const p of edge) visit(p);
  for (let next = 0; next < end; next++) adjacent(queue[next], visit);
  // A narrow frame or a nearly empty sheet gives no reliable silhouette.
  if (end < count / 16) return null;

  // A guide can distinguish trapped background between strands or limbs
  // from painted highlights. Use its colours only with a matching silhouette.
  if (coverage) {
    const colourGuide = 'regions' in coverage ? undefined : coverage;
    let overlap = 0,
      union = 0;
    for (let i = 3; i < data.length; i += 4) {
      const filled = present(i >> 2);
      if (result[i] || filled) union++;
      if (result[i] && filled) overlap++;
    }
    if (plane && overlap <= union * 0.7) return null;
    if (overlap > union * 0.7) {
      const seen = new Uint8Array(count);
      const alignmentRadius = Math.min(5, Math.ceil(Math.min(width, height) / 320));
      const supportsPaint = (p: number, radius: number, guide: Uint8ClampedArray) => {
        const x = p % width,
          y = Math.floor(p / width);
        for (let v = Math.max(0, y - radius); v <= Math.min(height - 1, y + radius); v++) {
          for (let u = Math.max(0, x - radius); u <= Math.min(width - 1, x + radius); u++) {
            const i = (v * width + u) * 4;
            if (guide[i + 3] >= 128 && contrast(i, guide) < 48) return true;
          }
        }
        return false;
      };
      const collect = (p: number) => {
        if (seen[p] || !result[p * 4 + 3] || contrast(p * 4) > tolerance * 3) return;
        seen[p] = 1;
        queue[end++] = p;
      };
      for (let p = 0; p < count; p++) {
        end = 0;
        collect(p);
        if (!end) continue;
        let core = 0,
          clear = 0;
        for (let k = 0; k < end; k++) {
          const q = queue[k];
          if (contrast(q * 4) <= tolerance / 2) core++;
          if (colourGuide ? colourGuide[q * 4 + 3] < 32 : !present(q)) clear++;
          adjacent(q, collect);
        }
        // For an opaque guide, allow only small gaps. The guide often
        // fills those gaps with adjoining hair or fabric.
        if (core < Math.max(3, end / 6)) continue;
        // Flat selection colours are not paint. Only open a component
        // when both its original pigment and its label indicate paper.
        if (clear < end / 2 && (!colourGuide || end < 10 || end > overlap / 200)) continue;
        // In a clear opening a wider search can cross the outline and
        // mistake nearby skin or fabric for paint inside the opening.
        const radius = clear >= end * 0.95 ? Math.min(2, alignmentRadius) : alignmentRadius;
        if (colourGuide && queue.subarray(0, end).some((q) => supportsPaint(q, radius, colourGuide)))
          continue;
        for (let k = 0; k < end; k++) {
          const q = queue[k];
          if (contrast(q * 4) <= tolerance) result.fill(0, q * 4, q * 4 + 4);
          nearMatte[q] = 1;
        }
      }
    }
  }

  let ink = 0;
  for (let p = 0; p < count; p++) {
    const i = p * 4;
    if (!result[i + 3]) continue;
    const d = contrast(i);
    if (d <= tolerance) continue;
    if (d >= tolerance * 3) ink++;
    const x = p % width,
      y = Math.floor(p / width);
    if (
      !(
        nearMatte[p - width] ||
        nearMatte[p + width] ||
        (x && nearMatte[p - 1]) ||
        (x + 1 < width && nearMatte[p + 1])
      )
    )
      continue;

    // Estimate coverage only when the edge colour lies between the matte
    // and a stronger nearby stroke. Undo the matte before blending elsewhere.
    const paper = plane ? matte.map((_, c) => background(p, c)) : matte;
    let alpha = 1;
    for (let row = Math.max(0, y - 2); row <= Math.min(height - 1, y + 2); row++) {
      for (let col = Math.max(0, x - 2); col <= Math.min(width - 1, x + 2); col++) {
        const j = (row * width + col) * 4;
        const strength = contrast(j);
        if (strength * alpha <= d) continue;
        const ratio = d / strength;
        if (paper.every((bg, c) => Math.abs(data[i + c] - bg - ratio * (data[j + c] - bg)) <= tolerance))
          alpha = ratio;
      }
    }
    if (alpha === 1) continue;
    // Keep the recovered RGB in gamut on tinted backgrounds.
    for (let c = 0; c < 3; c++) {
      const delta = data[i + c] - paper[c];
      if (delta) alpha = Math.max(alpha, delta / (delta > 0 ? 255 - paper[c] : -paper[c]));
    }
    for (let c = 0; c < 3; c++) result[i + c] = paper[c] + (data[i + c] - paper[c]) / alpha;
    result[i + 3] = alpha * 255;
  }
  return ink >= count / 200
    ? {
        ink: result,
        strong: (p: number) => contrast(4 * p) >= 3 * tolerance,
        paper: { background, contrast, tolerance },
      }
    : null;
}
