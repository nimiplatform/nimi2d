import { pixels } from './artwork';
import { regionTexture } from './occlusion';
import { makeRedraw } from './redraw';
import { hasSurface, restU, type Box, type Layer, type Binding, type Point, type Redraw, type Role } from './rig';
import type { Active } from './project';

export class CutIssue extends Error {}

export function canCut(role: Role) {
  return role !== 'face' && hasSurface(role);
}

// The mask is a selection, never a source of colour. Keep a single owner
// for the antialiased edge to avoid a translucent seam at the neutral pose.
export function cutLabels(
  source: Pick<ImageData, 'width' | 'height' | 'data'>,
  layer: Box,
  polygon: Point[],
  breadth = 1,
) {
  const { width: w, height: h, data } = source;
  const labels = new Uint8Array(w * h);
  // Intersect the cut with each row in the actual neutral pose, including
  // a shaped sleeve. Each intersection is mapped back to a texel centre.
  for (let row = 0; row < h; row++) {
    const v = (row + 0.5) / h,
      line = layer.y + v * layer.h;
    const left = layer.x + layer.w * restU(0, v, breadth);
    const span = layer.x + layer.w * restU(1, v, breadth) - left;
    const crossed: number[] = [];
    for (let i = 0; i < polygon.length; i++) {
      const [ax, ay] = polygon[i],
        [bx, by] = polygon[(i + 1) % polygon.length];
      if (ay <= line === by <= line) continue;
      const screen = ax + ((line - ay) * (bx - ax)) / (by - ay);
      crossed.push(Math.min(w, Math.max(0, Math.ceil(((screen - left) / span) * w - 0.5))));
    }
    crossed.sort((a, b) => a - b);
    for (let p = 1; p < crossed.length; p += 2)
      labels.fill(2, row * w + crossed[p - 1], row * w + crossed[p]);
  }
  let x = w,
    y = h,
    right = 0,
    bottom = 0;
  let rest = false,
    piece = false;
  for (let p = 0; p < labels.length; p++) {
    const alpha = data[4 * p + 3];
    if (!alpha) {
      labels[p] = 0;
      continue;
    }
    if (!labels[p]) {
      labels[p] = 1;
      if (alpha >= 16) rest = true;
    } else {
      labels[p] = 2;
      if (alpha >= 16) piece = true;
      const row = Math.floor(p / w),
        col = p % w;
      x = Math.min(x, col);
      y = Math.min(y, row);
      right = Math.max(right, col + 1);
      bottom = Math.max(bottom, row + 1);
    }
  }
  if (!piece || !rest) throw new CutIssue('请在同一图层内框出部分可见笔触，保留其余部分。');
  return { labels, box: { x, y, w: right - x, h: bottom - y } };
}

// The editor and the assistant both cut the selected instance. Existing
// paint adjustments are baked into its two pieces, leaving every other
// instance of a shared texture unchanged. Undo restores the exact input.
export async function cutPart(
  work: Active,
  id: string,
  polygon: Point[],
  name: string,
  binding: Binding,
  overlap: number,
  generated: boolean,
): Promise<Redraw[]> {
  const surface = work.figure.parts.find((p) => p.layer.id === id);
  if (!surface || !canCut(surface.joint.role) || !canCut(binding.role))
    throw new CutIssue('请选择一层衣物、头发、肢体或道具。眼口使用单独的选区。');
  const breadth = surface.joint.width ?? 1;
  const old = surface.layer;
  const original = pixels(surface.map);
  const { width: w, height: h } = original;
  const sx = old.w / w,
    sy = old.h / h;
  const { labels, box: crop } = cutLabels(original, old, polygon, breadth);
  const box = breadth === 1 ? crop : { x: 0, y: 0, w, h };
  const main = regionTexture(
    w,
    original.data,
    labels,
    1,
    [0, 1, 2],
    { x: 0, y: 0, w, h },
    Math.ceil(overlap / Math.min(sx, sy)),
  );
  const separate = regionTexture(w, original.data, labels, 2, [0, 1, 2], box, 0);
  const stamp: Layer = {
    id: 'p' + (1 + Math.max(...work.page.layers.map((l) => Number(l.id.slice(1))))),
    name,
    x: old.x + box.x * sx,
    y: old.y + box.y * sy,
    w: box.w * sx,
    h: box.h * sy,
    texture: separate,
  };
  return Promise.all([
    makeRedraw({ ...old, texture: main }, old, work.figure.structure.bindings.get(id)!, generated, false),
    makeRedraw(stamp, stamp, breadth === 1 ? binding : { ...binding, width: breadth }, generated, false, {
      anchor: id,
      position: 'front',
    }),
  ]);
}
