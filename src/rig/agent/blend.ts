// Gradient-domain clone. Call only after hiddenSample constrained the donor.
// Keep the old surface's tone, adding donor detail within the approved pixels.
// A uniform colour offset has no gradient and may intentionally do nothing.
export function blendTexture(before: ImageData, sample: ImageData) {
  const { width: w, height: h, data: old } = before;
  const out = sample.data;
  const points: number[] = [];
  let left = w,
    right = 0,
    top = h,
    bottom = 0;
  for (let p = 0; p < w * h; p++) {
    const i = 4 * p;
    if (
      old[i + 3] === out[i + 3] &&
      old[i] === out[i] &&
      old[i + 1] === out[i + 1] &&
      old[i + 2] === out[i + 2]
    )
      continue;
    if (old[i + 3] !== 255 || out[i + 3] !== 255) {
      out.set(old.subarray(i, i + 4), i);
      continue;
    }
    points.push(p);
    const x = p % w,
      y = Math.floor(p / w);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (!points.length) return sample;
  const stride = right - left + 3;
  const delta = new Float32Array(stride * (bottom - top + 3)).fill(NaN);
  const cells = Uint32Array.from(points, (p) => (Math.floor(p / w) - top + 1) * stride + (p % w) - left + 1);
  // Solve the harmonic correction by symmetric Gauss–Seidel. A missing
  // neighbour takes its boundary value from this texel, never another layer.
  for (let channel = 0; channel < 3; channel++) {
    for (let j = 0; j < points.length; j++) {
      const i = points[j] * 4 + channel;
      delta[cells[j]] = old[i] - out[i];
    }
    // A fixed iteration budget bounds the detail scale on broad strokes.
    for (let pass = 0; pass < 32; pass++) {
      for (let k = 0; k < points.length; k++) {
        const j = pass % 2 ? points.length - k - 1 : k;
        const at = cells[j],
          i = 4 * points[j] + channel;
        const boundary = old[i] - out[i];
        const a = delta[at - 1],
          b = delta[at + 1],
          c = delta[at - stride],
          d = delta[at + stride];
        delta[at] =
          ((Number.isNaN(a) ? boundary : a) +
            (Number.isNaN(b) ? boundary : b) +
            (Number.isNaN(c) ? boundary : c) +
            (Number.isNaN(d) ? boundary : d)) /
          4;
      }
    }
    for (let j = 0; j < points.length; j++) {
      const i = 4 * points[j] + channel;
      out[i] += delta[cells[j]];
    }
  }
  return sample;
}
