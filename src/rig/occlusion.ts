import { canvas, pixels } from './artwork';
import type { Box, Layer } from './rig';

const footprint = 2;

// Independent meshes resample both sides of a seam. Reserve one texel
// for each bilinear footprint, including antialiased and transparent edges.
export function covered(index: number, stride: number, labels: Uint8Array, matte: Uint8ClampedArray) {
  const col = index % stride;
  if (col < footprint || col >= stride - footprint || !labels[index]) return false;
  for (let y = index - footprint * stride; y <= index + footprint * stride; y += stride)
    for (let i = y - footprint; i <= y + footprint; i++)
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
  saved?: Pick<Layer, 'x' | 'y' | 'texture'>,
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
  let backing: typeof image.data | undefined;

  function difference(i: number, j: number) {
    const { data } = image;
    return Math.max(
      Math.abs(data[4 * i] - data[4 * j]),
      Math.abs(data[4 * i + 1] - data[4 * j + 1]),
      Math.abs(data[4 * i + 2] - data[4 * j + 2]),
    );
  }

  // A stroke that follows the cut can belong to the foreground. Its
  // colour would otherwise stretch across all the material behind it.
  // Compare equal spans at the edge and further inside the same layer.
  function seed(edge: number, next: number, owner: number) {
    const step = edge - next;
    const horizontal = Math.abs(step) === 1;
    const column = edge % width;
    const side = horizontal ? width : 1;
    const at = (inward: number, across = 0) => {
      const x = column + (horizontal ? step * inward : across);
      return x < 0 || x >= width ? -1 : edge + step * inward + side * across;
    };
    for (let i = 1; i <= footprint * 2; i++) if (distance[at(i)] !== 0) return;
    const inside = at(footprint);
    const contrast = difference(edge, inside);
    let variation = 0;
    for (let i = footprint; i < footprint * 2; i++) variation += difference(at(i), at(i + 1));
    if (variation >= contrast) return;

    // Require the same contrast along the same cut on both sides.
    // A gradient or a crossing detail offers less evidence of a rim.
    for (const offset of [-footprint, footprint]) {
      let mismatch = contrast;
      for (let i = -footprint; i <= footprint; i++) {
        const p = at(i, offset);
        if (distance[p] !== 0 || distance[at(i + 1, offset)] !== 0 || distance[at(i + footprint, offset)] !== 0)
          continue;
        const front = at(i - 1, offset);
        if (front < 0 || front >= distance.length || labels[index(front)] !== owner) continue;
        mismatch = Math.min(mismatch, Math.max(difference(p, edge), difference(p + footprint * step, inside)));
      }
      variation = Math.max(variation, mismatch);
      if (variation >= contrast) return;
    }

    backing ??= image.data.slice();
    const fraction = 1 - variation / contrast;
    for (let c = 0; c < 3; c++) {
      const a = image.data[4 * edge + c];
      backing[4 * next + c] = a + fraction * (image.data[4 * inside + c] - a);
    }
  }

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
      backing?.copyWithin(n * 4, j * 4, j * 4 + 4);
      if (!saved && pad > footprint && distance[j] === 0) seed(j, n, labels[p]);
      distance[n] = distance[j] + 1;
      queue[end++] = n;
    }
  }
  const hidden = queue.subarray(firstHidden, end).filter((p) => covered(index(p), w, labels, matte));
  if (saved && hidden.length) {
    // PSD trims empty margins. Keep the stored RGB in document coordinates,
    // only where the original owners and opacity still give full cover.
    const prior = pixels(saved.texture);
    for (const i of hidden) {
      const x = left + (i % width) - saved.x;
      const y = top + Math.floor(i / width) - saved.y;
      const offset = 4 * (y * prior.width + x);
      if (x < 0 || x >= prior.width || y < 0 || y >= prior.height || prior.data[offset + 3] !== 255)
        throw new Error('遮挡区域与原稿的范围或透明度不符。');
      image.data.set(prior.data.subarray(offset, offset + 3), 4 * i);
    }
  } else extendInk({ width, data: backing ?? image.data }, distance, hidden);

  // Never change source strokes, bilinear guards or the coverage mask.
  if (backing) {
    const paint = new Uint32Array(backing.buffer);
    const target = new Uint32Array(image.data.buffer);
    for (const i of hidden) target[i] = paint[i];
  }
  context.putImageData(image, 0, 0);
  return texture;
}
