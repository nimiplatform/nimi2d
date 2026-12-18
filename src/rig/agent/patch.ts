import { canvas, pixels, svgLayerBounds } from '../artwork';
import { revise, type Active } from '../project';
import { makeRedraw, strokeFrame } from '../redraw';
import type { Layer } from '../rig';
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
  if (brush.covers) {
    after = hiddenSample(work, target.id, brush.covers, after);
    if (brush.preserveTone) blendTexture(before, after);
    context.putImageData(after, 0, 0);
  }
  if (!svgLayerBounds(after, 1)) throw new PatchIssue('这次修补会清空该图层。');
  if (before.data.every((v, i) => v === after.data[i]))
    throw new PatchIssue('这笔没有改变所选图层。请核对图层和笔触位置。');
  const settings = work.figure.structure.bindings.get(target.id)!;
  const painted = await makeRedraw({ ...target, ...box, texture }, target, settings, true, true);
  return revise(work, [painted]);
}
