import { canvas, pixels, svgLayerBounds } from '../artwork';
import { revise, type Active } from '../project';
import { paintEdit, strokeFrame } from '../redraw';
import { poseMesh, restPose, type Layer } from '../rig';
import { rasterize } from '../seam';
import { hiddenSample } from './hidden-paint';
import { blendTexture } from './blend';

export class PatchIssue extends Error {}

type Brush = {
  mode: 'erase' | 'over' | 'behind' | 'restore';
  color?: string;
  sampleOffset?: { x: number; y: number };
  covers?: string[];
  preserveTone?: boolean;
};

// Resolve a single, immutable donor. A clone can never pick up the hand,
// face or other sleeve that happens to be drawn over this material.
export function brushSource(target: Layer, originals: Layer[], { mode, color, sampleOffset }: Brush) {
  if (mode === 'erase' || mode === 'restore') {
    if (color || sampleOffset) throw new PatchIssue('擦除和找回原笔触时不取样或填色。');
    if (mode === 'erase') return '#000000';
    const initial = originals.find((l) => l.id === target.id);
    if (!initial || initial.texture === target.texture) throw new PatchIssue('这个图层没有可找回的原笔触。');
    return initial;
  }
  if (color && !sampleOffset) return color;
  if (color || !sampleOffset) throw new PatchIssue('请只选同层取样或填色中的一种。');
  const sx = target.texture.width / target.w,
    sy = target.texture.height / target.h;
  const x = Math.round(sampleOffset.x * sx),
    y = Math.round(sampleOffset.y * sy);
  if (!x && !y) throw new PatchIssue('请选择另一处同层纹理。');
  // A positive x samples from the right. Shift the unmodified source
  // to the left by that many native texels, even for a scaled drawing.
  return { ...target, x: target.x - x / sx, y: target.y - y / sy };
}

// A guessed erase path can straddle the moving seam. Clip the cut to
// padding under an opaque foreground. Keep one filtering footprint where
// the original drawing is visible, including translucent pen strokes.
// New paint outside the source layer remains editable.
export function protectInk(work: Active, layer: Layer, before: ImageData, after: ImageData) {
  if (work.doc.kind !== 'psd' || !work.doc.generated) return false;
  const raw = work.original.page.layers.find((l) => l.id === layer.id);
  if (!raw) return false;
  const {
    parts,
    structure: { motion },
    page,
  } = work.figure;
  const index = parts.findIndex((p) => p.layer.id === layer.id);
  if (index < 0) throw new PatchIssue('请重新选择要修整的图层。');
  const base = parts[index];
  const pose = restPose(motion);
  const at = (part: typeof base) => poseMesh(part.mesh, part.layer, part.joint, pose, motion.leftCorrection);
  const area = { x: 0, y: 0, w: page.w, h: page.h };
  const cover = new Uint8Array(page.w * page.h);
  for (const [upper, part] of parts.slice(index + 1).entries()) {
    rasterize(
      { mesh: part.mesh, xy: at(part), image: pixels(part.map) },
      area,
      page.w,
      page.h,
      (i) => {
        cover[i] = upper + 1;
      },
      255,
    );
  }

  const original = pixels(raw.texture);
  const fixed = before.width === original.width && before.height === original.height;
  const aligned =
    raw.texture.width === raw.w &&
    raw.texture.height === raw.h &&
    Number.isInteger(raw.x) &&
    Number.isInteger(raw.y) &&
    layer.w === before.width &&
    layer.h === before.height &&
    Number.isInteger(layer.x) &&
    Number.isInteger(layer.y);
  const added = (i: number) => {
    if (fixed) return original.data[4 * i + 3] === 0;
    if (!aligned) return false;
    const x = layer.x + (i % before.width) - raw.x;
    const y = layer.y + Math.floor(i / before.width) - raw.y;
    return (
      x < 0 || y < 0 || x >= raw.w || y >= raw.h || original.data[4 * (y * original.width + x) + 3] === 0
    );
  };

  // A scaled texel may have no screen sample or several. Every sample
  // must be hidden under a single layer, and absence is not evidence.
  const owners = new Uint8Array(before.width * before.height);
  const exposed = 255;
  rasterize(
    { mesh: base.mesh, xy: at(base), image: before },
    area,
    page.w,
    page.h,
    (i, k) => {
      const top = cover[i];
      owners[k] = !top || (owners[k] && owners[k] !== top) ? exposed : top;
    },
    0,
  );

  const w = before.width;
  function covered(k: number) {
    const id = owners[k],
      x = k % w;
    if (!id || id === exposed) return false;
    // A transparent neighbour contributes no ink. Protecting the empty
    // side of a cut would strand a one-pixel ring of the old padding.
    for (const j of [k - w, k, k + w])
      for (let i = j - Number(x > 0); i <= j + Number(x + 1 < w); i++)
        if (before.data[4 * i + 3] && owners[i] !== id) return false;
    return true;
  }

  let protectedInk = false;
  for (let k = 0; k < owners.length; k++) {
    if (before.data[4 * k + 3] === after.data[4 * k + 3] || added(k) || covered(k)) continue;
    after.data.set(before.data.subarray(4 * k, 4 * k + 4), 4 * k);
    protectedInk = true;
  }
  return protectedInk;
}

export async function patch(work: Active, target: Layer, path: string, brush: Brush) {
  const { w, h } = work.page;
  if (brush.preserveTone && !brush.covers) throw new PatchIssue('只借纹理时，请指定静止时遮住这里的图层。');
  if (brush.covers && (brush.mode !== 'over' || !brush.sampleOffset))
    throw new PatchIssue('只修被遮住的笔触时，请选择同层取样覆盖。');
  const material = brushSource(target, work.original.page.layers, brush);
  const stroke = new Path2D(path);
  const paint = (context: CanvasRenderingContext2D) => {
    if (typeof material === 'string') {
      context.fillStyle = material;
      context.fill(stroke);
    } else {
      context.clip(stroke);
      context.drawImage(material.texture, material.x, material.y, material.w, material.h);
    }
  };
  let extent;
  if (brush.mode !== 'erase' && !brush.covers) {
    const surface = canvas(w, h);
    paint(surface.getContext('2d')!);
    extent = svgLayerBounds(pixels(surface), 1);
    if (!extent) throw new PatchIssue('笔触在画布外或没有取到图层上的颜色。');
  }
  const { box, width, height, left, top, sx, sy } = strokeFrame(target, extent);
  const texture = canvas(width, height),
    context = texture.getContext('2d')!;
  context.drawImage(target.texture, left, top);
  const before = pixels(texture);
  context.setTransform(sx, 0, 0, sy, left - target.x * sx, top - target.y * sy);
  context.beginPath();
  context.rect(0, 0, w, h);
  context.clip();
  context.globalCompositeOperation =
    brush.mode === 'erase' ? 'destination-out' : brush.mode === 'over' ? 'source-over' : 'destination-over';
  paint(context);
  let after = pixels(texture);
  const protectedInk = brush.mode === 'erase' && protectInk(work, target, before, after);
  if (protectedInk) {
    context.putImageData(after, 0, 0);
  } else if (brush.covers) {
    after = hiddenSample(work, target.id, brush.covers, after);
    if (brush.preserveTone) blendTexture(before, after);
    context.putImageData(after, 0, 0);
  }
  if (!svgLayerBounds(after, 1)) throw new PatchIssue('这次修补会清空该图层。');
  if (before.data.every((v, i) => v === after.data[i]))
    throw new PatchIssue(
      protectedInk
        ? '没有可以擦除的补笔或遮挡底色。原画中可见的笔触受保护。'
        : '这笔没有改变所选图层。请核对图层和笔触位置。',
    );
  const settings = work.figure.structure.bindings.get(target.id)!;
  const painted = await paintEdit({ ...target, ...box, texture }, target, settings);
  return revise(work, [painted]);
}
