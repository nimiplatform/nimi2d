import { canvas, pixels } from '../artwork';
import { covered } from '../occlusion';
import type { Active } from '../project';
import { makeRedraw } from '../redraw';
import { restPose, poseMesh, type Redraw } from '../rig';
import { rasterize } from '../seam';

// One document pixel can contain several texels, including transparent
// hairlines that a single sample at its centre would miss.
function opaque(image: ImageData, texel: number, rx: number, ry: number) {
  const { width, height, data } = image;
  const x = texel % width;
  const y = Math.floor(texel / width);
  for (let v = Math.max(0, y - ry); v <= Math.min(height - 1, y + ry); v++)
    for (let u = Math.max(0, x - rx); u <= Math.min(width - 1, x + rx); u++)
      if (data[(v * width + u) * 4 + 3] !== 255) return false;
  return true;
}

// Both the exported mask and the local write use the same neutral surfaces.
// The model's response never determines which layer or pixels are writable.
function selection(work: Active, base: string, covers: string[]) {
  const { parts, page, structure } = work.figure;
  const { w, h } = page;
  const index = parts.findIndex((p) => p.layer.id === base);
  const binding = structure.bindings.get(base);
  const selected = new Set(covers);
  const above = parts.slice(index + 1);
  if (
    index < 0 ||
    !binding ||
    !covers.length ||
    selected.size !== covers.length ||
    covers.some((id) => !above.some((p) => p.layer.id === id))
  )
    throw new Error('请选择底层和实际遮挡它的前景图层。');

  const region = { x: 0, y: 0, w, h };
  const owner = new Uint8Array(w * h);
  const front = new Uint8ClampedArray(w * h * 4);
  const surface = (p: (typeof parts)[number], image = pixels(p.map)) => ({
    mesh: p.mesh,
    xy: poseMesh(p.mesh, p.layer, p.joint, restPose(structure.motion), structure.motion.leftCorrection),
    image,
  });
  for (const [i, part] of above.entries()) {
    const id = selected.has(part.layer.id) ? i + 1 : 0;
    const p = surface(part);
    const ink = p.image.data;
    const rx = Math.ceil(p.image.width / part.layer.w);
    const ry = Math.ceil(p.image.height / part.layer.h);
    rasterize(
      p,
      region,
      w,
      h,
      (pixel, texel) => {
        // Even a translucent stroke in front supersedes a selected layer.
        owner[pixel] = id && opaque(p.image, texel, rx, ry) ? id : 0;
        if (owner[pixel]) front.set(ink.subarray(4 * texel, 4 * texel + 4), 4 * pixel);
      },
      1,
    );
  }

  const part = parts[index];
  const { layer } = part;
  const raw = pixels(layer.texture);
  const target = surface(part, raw);
  // SVG ink can have several source texels per document pixel. Conversely,
  // one enlarged texel may straddle an exposed edge. Exclude it as a whole.
  const sx = Math.max(1, Math.ceil(raw.width / layer.w));
  const sy = Math.max(1, Math.ceil(raw.height / layer.h));
  const stride = w * sx;
  const scan = (visit: (pixel: number, texel: number) => void) =>
    rasterize(
      target,
      region,
      stride,
      h * sy,
      (i, texel) => {
        visit(Math.floor(i / (stride * sy)) * w + Math.floor((i % stride) / sx), texel);
      },
      0,
    );
  const blocked = new Uint8Array(raw.width * raw.height);
  const enlarged = layer.w * (binding.width ?? 1) > raw.width || layer.h > raw.height;
  scan((pixel, texel) => {
    if (raw.data[4 * texel + 3] !== 255) blocked[texel] = 1;
    if (covered(pixel, w, owner, front)) return;
    blocked[texel] = 1;
    if (enlarged) {
      // Bilinear filtering draws from adjacent texels even at the exposed
      // side of an enlarged layer. Reserve the whole sampling footprint.
      const x = texel % raw.width;
      for (const j of [texel - raw.width, texel, texel + raw.width]) {
        if (j < 0 || j >= blocked.length) continue;
        if (x) blocked[j - 1] = 1;
        blocked[j] = 1;
        if (x + 1 < raw.width) blocked[j + 1] = 1;
      }
    }
  });
  const visit = (paint: (pixel: number, texel: number) => boolean | void) => {
    let any = false;
    scan((pixel, texel) => {
      if (blocked[texel]) return;
      any = true;
      // A coarse texel may cover several mask pixels. Only commit its
      // first valid sample; a later overlapping triangle must not undo it.
      if (paint(pixel, texel)) blocked[texel] = 1;
    });
    return any;
  };
  return { layer, binding, raw, front, visit };
}

// Local inspection also needs a negative answer when the apparent opening
// has no safely writable material behind it.
export function hiddenPixels(work: Active, base: string, covers: string[]): Uint8Array {
  const mask = new Uint8Array(work.page.w * work.page.h);
  selection(work, base, covers).visit((i) => {
    mask[i] = 1;
  });
  return mask;
}

const noUnderpainting = '所选图层之间没有可安全补画的实色遮挡区域。';

// Local samples already live on the layer's texture grid. Applying a
// page-space mask directly would shift the stroke on a posed or scaled layer.
export function hiddenSample(work: Active, base: string, covers: string[], sample: ImageData) {
  const { raw, visit } = selection(work, base, covers);
  if (sample.width !== raw.width || sample.height !== raw.height) throw new Error('取样尺寸与原图层不符。');
  visit((_, texel) => {
    const start = 4 * texel;
    raw.data.set(sample.data.subarray(start, start + 3), start);
    return true;
  });
  return raw;
}

export function hiddenMask(work: Active, base: string, covers: string[]): HTMLCanvasElement {
  const { w, h } = work.page;
  const { visit } = selection(work, base, covers);
  const mask = canvas(w, h);
  const context = mask.getContext('2d')!;
  const image = context.createImageData(w, h);
  for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
  const available = visit((pixel) => {
    image.data.fill(255, 4 * pixel, 4 * pixel + 3);
  });
  if (!available) throw new Error(noUnderpainting);
  context.putImageData(image, 0, 0);
  return mask;
}

export async function applyHiddenPaint(
  work: Active,
  base: string,
  covers: string[],
  image: HTMLCanvasElement,
): Promise<Redraw> {
  const { w, h } = work.page;
  if (image.width !== w || image.height !== h) throw new Error('补画画幅与工程不符，未写入候选。');
  let paint: Uint8ClampedArray;
  try {
    paint = pixels(image).data;
  } catch {
    throw new Error('无法读取补画图像，未写入候选。');
  }
  const { layer, binding, raw, front, visit } = selection(work, base, covers);
  let changed = false;
  const available = visit((pixel, texel) => {
    const p = 4 * pixel;
    const t = 4 * texel;
    if (paint[p + 3] !== 255) return;
    if (paint[p] === front[p] && paint[p + 1] === front[p + 1] && paint[p + 2] === front[p + 2]) return;
    if (paint[p] === raw.data[t] && paint[p + 1] === raw.data[t + 1] && paint[p + 2] === raw.data[t + 2])
      return;
    raw.data.set(paint.subarray(p, p + 3), t);
    changed = true;
    return true;
  });
  if (!available) throw new Error(noUnderpainting);
  if (!changed) throw new Error('补画在所选遮挡区域内没有有效变化。');
  const texture = canvas(raw.width, raw.height);
  texture.getContext('2d')!.putImageData(raw, 0, 0);
  return makeRedraw({ ...layer, texture }, layer, binding, true, true);
}
