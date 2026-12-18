import { canvas } from './artwork';
import type { Box } from './rig';

// Independent meshes resample both sides of a seam. Reserve one texel
// for each bilinear footprint, including antialiased and transparent edges.
export function covered(index: number, stride: number, labels: Uint8Array, matte: Uint8ClampedArray) {
  const col = index % stride;
  if (col < 2 || col >= stride - 2 || !labels[index]) return false;
  for (let y = index - 2 * stride; y <= index + 2 * stride; y += stride)
    for (let i = y - 2; i <= y + 2; i++)
      if (labels[i] !== labels[index] || matte[4 * i + 3] !== 255) return false;
  return true;
}

// Extend colour from this layer alone. The first pass follows the distance
// front, mixing adjacent donors instead of stretching one boundary texel
// across a whole row. Coarser passes diffuse low frequencies deeper into
// the hidden area. The return passes resolve the gaps between coarse samples.
export function extendInk(
  { width, data }: Pick<ImageData, 'width' | 'data'>,
  distance: Int16Array,
  hidden: Uint32Array,
) {
  if (!hidden.length) return;
  const max = distance[hidden[hidden.length - 1]];
  function pass(step: number, reverse: boolean) {
    for (let i = 0; i < hidden.length; i++) {
      const j = hidden[reverse ? hidden.length - 1 - i : i];
      if (distance[j] < step) continue;
      let r = 0,
        g = 0,
        b = 0,
        count = 0;
      const x = j % width;
      for (let dy = -1; dy <= 1; dy++) {
        direction: for (let dx = -1; dx <= 1; dx++) {
          if (x + dx * step < 0 || x + dx * step >= width) continue;
          const offset = dy * width + dx;
          const k = j + offset * step;
          if (!(distance[k] >= 0) || (!reverse && step === 1 && distance[k] >= distance[j])) continue;
          // A coarse sample must not jump across transparent space to a
          // disconnected island of the same layer.
          for (let at = j + offset; at !== k; at += offset) if (distance[at] < 0) continue direction;
          // The separable [1, 2, 1] kernel suppresses alternating lines
          // which otherwise survive sampling at even strides.
          const weight = (dx === 0 ? 2 : 1) * (dy === 0 ? 2 : 1);
          count += weight;
          r += weight * data[4 * k];
          g += weight * data[4 * k + 1];
          b += weight * data[4 * k + 2];
        }
      }
      if (!count) continue;
      data[4 * j] = r / count;
      data[4 * j + 1] = g / count;
      data[4 * j + 2] = b / count;
    }
  }
  let step = 1;
  for (; step <= max; step *= 2) pass(step, false);
  for (step /= 2; step >= 1; step /= 2) pass(step, true);
}

// Both an automatic partition and a local recut use the source pixels.
// Only extend under an opaque layer that paints in front of this one.
export function regionTexture(
  w: number,
  matte: Uint8ClampedArray,
  labels: Uint8Array,
  id: number,
  order: number[],
  box: Box,
  pad: number,
) {
  const { x: left, y: top, w: width, h: height } = box;
  const texture = canvas(width, height);
  const context = texture.getContext('2d')!;
  const image = context.createImageData(width, height);
  const distance = new Int16Array(width * height).fill(-1),
    queue = new Uint32Array(width * height);
  let end = 0;
  const index = (p: number) => (top + Math.floor(p / width)) * w + left + (p % width);
  for (let j = 0; j < width * height; j++) {
    const p = index(j);
    if (labels[p] !== id) continue;
    image.data.set(matte.subarray(p * 4, p * 4 + 4), j * 4);
    if (matte[p * 4 + 3] === 255) {
      distance[j] = 0;
      queue[end++] = j;
    }
  }
  const firstHidden = end;
  // Continue pigment only behind a nearer opaque layer. The original
  // alpha and the untouched side of every contour stay fixed.
  for (let k = 0; k < end; k++) {
    const j = queue[k];
    if (distance[j] >= pad) break;
    for (const n of [j - 1, j + 1, j - width, j + width]) {
      if (distance[n] !== -1 || Math.abs((n % width) - (j % width)) > 1) continue;
      const p = index(n);
      if (order[labels[p]] <= order[id] || matte[p * 4 + 3] !== 255) continue;
      image.data.copyWithin(n * 4, j * 4, j * 4 + 4);
      distance[n] = distance[j] + 1;
      queue[end++] = n;
    }
  }
  const hidden = queue.subarray(firstHidden, end).filter((p) => covered(index(p), w, labels, matte));
  extendInk(image, distance, hidden);
  context.putImageData(image, 0, 0);
  return texture;
}
