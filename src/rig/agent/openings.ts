import { canvas, pixels } from '../artwork';
import { revise, type Active } from '../project';
import { paintEdit } from '../redraw';
import { poseMesh, restPose, type Layer } from '../rig';
import { rasterize } from '../seam';
import { enclosedGaps } from './underlap';

type Bounds = [number, number, number, number];
export type Opening = { layer: string; bounds: Bounds; ms: number; detail: number; pixels: number };
export type Cutout = { layer: string; bounds: Bounds; texels: Uint32Array };

// The outside stays transparent. An enclosed space can be either missing
// artwork or an intentional hole. Only show choices; never fill all of them.
export function openingsOnLayer(
  layer: Layer,
  original: ImageData,
  source: ImageData,
  occupied: Uint8Array,
): Cutout[] {
  const current = pixels(layer.texture);
  const { width: w, height: h } = current;
  const mask = enclosedGaps(current);
  const queue = new Uint32Array(w * h);
  const choices: Cutout[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start]) continue;
    let end = 0,
      left = w,
      right = 0,
      top = h,
      bottom = 0,
      interior = false,
      safe = true;
    function visit(p: number) {
      if (!mask[p]) return;
      mask[p] = 0;
      queue[end++] = p;
    }
    visit(start);
    for (let j = 0; j < end; j++) {
      const p = queue[j],
        x = p % w,
        y = Math.floor(p / w);
      const doc = (layer.y + y) * source.width + layer.x + x;
      // No existing ink, intentional erasures, or another layer's paint.
      if (original.data[4 * p + 3] || occupied[doc] || source.data[4 * doc + 3] !== 255) safe = false;
      const around = [p - 1, p + 1, p - w, p + w];
      if (!interior && around.every((q) => !current.data[4 * q + 3])) interior = true;
      around.forEach(visit);
      left = Math.min(x, left);
      right = Math.max(x + 1, right);
      top = Math.min(y, top);
      bottom = Math.max(y + 1, bottom);
    }
    if (safe && interior)
      choices.push({
        layer: layer.id,
        bounds: [layer.x + left, layer.y + top, right - left, bottom - top],
        texels: queue.slice(0, end),
      });
  }
  return choices;
}

export function inspectOpenings(work: Active, original: HTMLCanvasElement, only?: string) {
  const { page, figure } = work;
  const { w, h } = page;
  if (work.doc.kind !== 'psd' || w !== original.width || h !== original.height) return [];
  const candidates = figure.parts.flatMap(({ joint, layer }) => {
    if (only && layer.id !== only) return [];
    if (joint.role !== 'stationary' || (joint.width ?? 1) !== 1) return [];
    const base = work.original.page.layers.find((l) => l.id === layer.id);
    if (
      !base ||
      layer.x !== base.x ||
      layer.y !== base.y ||
      layer.w !== base.w ||
      layer.h !== base.h ||
      !Number.isInteger(layer.x) ||
      !Number.isInteger(layer.y) ||
      layer.x < 0 ||
      layer.y < 0 ||
      layer.x + layer.w > w ||
      layer.y + layer.h > h ||
      [base.texture, layer.texture].some((c) => c.width !== layer.w || c.height !== layer.h)
    )
      return [];
    return [{ layer, base }];
  });
  if (!candidates.length) return [];
  const occupied = new Uint8Array(w * h);
  const m = figure.structure.motion;
  for (const { layer, mesh, joint, map } of figure.parts) {
    const xy = poseMesh(mesh, layer, joint, restPose(m), m.leftCorrection);
    rasterize(
      { mesh, xy, image: pixels(map) },
      { x: 0, y: 0, w, h },
      w,
      h,
      (i) => {
        occupied[i] = 1;
      },
      1,
    );
  }
  const raw = pixels(original);
  // Two rows in the existing contact sheet. Smaller openings can be
  // reviewed after a larger patch has been resolved.
  return candidates
    .flatMap(({ layer, base }) => openingsOnLayer(layer, pixels(base.texture), raw, occupied))
    .sort((a, b) => b.texels.length - a.texels.length)
    .slice(0, 4);
}

export async function recoverOpenings(
  work: Active,
  original: HTMLCanvasElement,
  layer: Layer,
  cuts: Cutout[],
) {
  const raw = pixels(original),
    image = pixels(layer.texture);
  for (const cut of cuts) {
    if (cut.layer !== layer.id) throw new Error('请只选择同一层的空缺。');
    for (const p of cut.texels) {
      const doc = (layer.y + Math.floor(p / image.width)) * raw.width + layer.x + (p % image.width);
      image.data.set(raw.data.subarray(4 * doc, 4 * doc + 4), 4 * p);
    }
  }
  const texture = canvas(image.width, image.height);
  texture.getContext('2d')!.putImageData(image, 0, 0);
  const binding = work.figure.structure.bindings.get(layer.id)!;
  return revise(work, [await paintEdit({ ...layer, texture }, layer, binding)]);
}
