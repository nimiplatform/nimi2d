import { canvas } from '../artwork';
import type { Active } from '../project';
import { operations, type Box, type Layer } from '../rig';
import type { Figure } from '../stage';
import { eyeGrid, type EyeGrid } from './eye-grid';
import { assertEyeOwnership } from './eye-ownership';
import { irisLayers } from './features';

// Use the first accepted paint for each layer, never the current tint or
// a later calibration. The original illustration shows a closed lid.
export function openingPaint(work: Active, eye: Figure['parts'][number]) {
  const ids = new Set([eye.layer.id, ...(eye.lens ?? []).map((p) => p.layer.id)]);
  for (const part of work.figure.parts)
    if (part.joint.role === 'lash' && part.joint.dir === eye.joint.dir) ids.add(part.layer.id);
  const paint: Layer[] = [];
  for (const op of operations(work.doc.past)) {
    if (op.kind !== 'redraw' || !op.fromSelection || !ids.delete(op.layer)) continue;
    const texture = work.textures.get(op.digest);
    if (!texture) throw new Error('缺少已保存的睁眼笔触。');
    const [x, y, w, h] = op.bounds;
    paint.push({ id: op.layer, name: op.sourceName, x, y, w, h, texture });
  }
  if (ids.size) throw new Error('找不到完整的睁眼图层，请检查当前眼睛。');
  return paint;
}

// Both saved bounds and editor selections originate on integer texels.
export function studyPixels(grid: EyeGrid, box: Box) {
  const { x, y, w, h } = grid.toPixels(box);
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

export function calibratePaintedIris(work: Active, aperture: Layer, placement: Box, side: 'L' | 'R') {
  const eye = work.figure.parts.find((p) => p.layer.id === aperture.id);
  if (!eye) throw new Error('找不到已保存的睁眼图层。');
  const paint = openingPaint(work, eye);
  const { width, height } = aperture.texture;
  const grid = eyeGrid(aperture, aperture.texture);
  const source = canvas(width, height);
  const ctx = source.getContext('2d')!;
  for (const layer of paint) {
    const { x, y } = studyPixels(grid, layer);
    ctx.drawImage(layer.texture, x, y);
  }
  const local = { ...aperture, x: 0, y: 0, w: width, h: height };
  const layers = irisLayers(source, local, studyPixels(grid, placement), side);
  return assertEyeOwnership(work, layers, grid).map((part) => {
    const prior = paint.find((p) => p.name === part.name);
    if (prior) {
      const { x, y, w, h } = studyPixels(grid, prior);
      // An unchanged reflection must keep its exact stored bounds despite
      // fractional pixel origins and floating point round trips.
      if (part.x === x && part.y === y && part.w === w && part.h === h)
        return { ...part, x: prior.x, y: prior.y, w: prior.w, h: prior.h };
    }
    return grid.toPage(part);
  });
}
