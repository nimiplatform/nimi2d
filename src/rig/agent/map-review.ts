import { canvas } from '../artwork';
import { inkOptions, restoreInk } from './ink-gaps';
import { type readMap, restoreRegions } from './partition';
import { applyReferencePaint, referencePaint, type ReferenceSelection } from './reference-paint';

// Put the actual matte beside the numbered guide. An excellent outline
// score can coexist with missing props, eyebrows or holes in a garment.
export function mapReview(plate: Awaited<ReturnType<typeof readMap>>) {
  const { original, labels, ink, image, crop } = plate;
  const review = inkOptions(original, labels, ink, plate.registered);
  const { options, areas } = review;
  if (!crop && !options.length && !areas.length) return;
  const { width: w, height: h } = original;
  const board = canvas(896, 436 + options.length * 152);
  const ctx = board.getContext('2d')!;
  ctx.fillStyle = '#27303e';
  ctx.fillRect(0, 0, board.width, board.height);
  ctx.fillStyle = '#fbfbff';
  ctx.font = '15px system-ui';
  ctx.textAlign = 'center';
  const surface = canvas(w, h);
  const stage = surface.getContext('2d')!;
  function tile(
    source: HTMLCanvasElement,
    label: string,
    x: number,
    y: number,
    width: number,
    height: number,
    box = { left: 0, top: 0, right: w, bottom: h },
  ) {
    const sw = box.right - box.left,
      sh = box.bottom - box.top;
    const ratio = Math.min((width - 6) / sw, (height - 30) / sh);
    ctx.fillText(label, x + width / 2, y + 18);
    ctx.drawImage(
      source,
      box.left,
      box.top,
      sw,
      sh,
      x + (width - sw * ratio) / 2,
      y + 25 + (height - 28 - sh * ratio) / 2,
      sw * ratio,
      sh * ratio,
    );
  }
  tile(image, '分区', 0, 0, 448, 436);
  for (const [i, item] of options.entries()) {
    const pad = Math.ceil(Math.max(item.right - item.left, item.bottom - item.top) / 8);
    const box = {
      left: Math.max(0, item.left - pad),
      top: Math.max(0, item.top - pad),
      right: Math.min(w, item.right + pad),
      bottom: Math.min(h, item.bottom + pad),
    };
    const line = 436 + i * 152;
    stage.putImageData(original, 0, 0);
    tile(surface, item.region + ' · 原画', 0, line, 298, 152, box);
    stage.putImageData(new ImageData(ink, w, h), 0, 0);
    tile(surface, '提取', 298, line, 300, 152, box);
    const restored = ink.slice();
    restoreInk(original, labels.slice(), restored, review, [item.region]);
    stage.putImageData(new ImageData(restored, w, h), 0, 0);
    tile(surface, '补回原笔触', 598, line, 298, 152, box);
  }
  stage.putImageData(new ImageData(ink, w, h), 0, 0);
  tile(surface, '按分区提取', 448, 0, 448, 436);
  return { board, options, areas };
}

// Work on a freshly decoded guide. Compare the exact base that would be
// assigned (including chosen rows), never a crop of the colour key.
export function inspectInk(
  plate: Awaited<ReturnType<typeof readMap>>,
  selection: ReferenceSelection,
  restore?: number[],
) {
  const { original } = plate;
  const labels = plate.labels.slice(),
    ink = plate.ink.slice();
  restoreRegions({ ...plate, labels, ink }, restore);
  const patch = referencePaint(original, labels, ink, selection);
  const [x, y, w, h] = patch.bounds;
  const margin = Math.max(8, Math.ceil(Math.max(w, h) / 3));
  const left = Math.max(0, x - margin),
    top = Math.max(0, y - margin);
  const width = Math.min(original.width, x + w + margin) - left;
  const height = Math.min(original.height, y + h + margin) - top;
  const scale = Math.min(430 / width, 332 / height);
  const board = canvas(896, 752);
  const ctx = board.getContext('2d')!;
  ctx.fillStyle = '#252831';
  ctx.fillRect(0, 0, board.width, board.height);
  ctx.font = '16px system-ui';
  ctx.textAlign = 'center';
  ctx.imageSmoothingEnabled = scale < 2;
  const tile = canvas(width, height);
  const g = tile.getContext('2d')!;
  function show(data: ImageData, label: string, column: number, row: number) {
    g.putImageData(data, -left, -top);
    const cx = 224 + 448 * column,
      cy = 202 + 376 * row;
    ctx.fillStyle = '#fff';
    ctx.fillText(label, cx, 22 + 376 * row);
    const dx = cx - (width * scale) / 2,
      dy = cy - (height * scale) / 2;
    ctx.fillStyle = '#9299a5';
    ctx.fillRect(dx, dy, width * scale, height * scale);
    ctx.drawImage(tile, dx, dy, width * scale, height * scale);
  }
  show(original, '原画', 0, 0);
  const image = new ImageData(ink, original.width, original.height);
  show(image, '当前分区', 1, 0);
  applyReferencePaint(original, labels, ink, patch);
  show(image, '补回原笔触', 0, 1);
  for (let i = 0; i < patch.mask.length; i++) if (patch.mask[i]) ink.set([0, 250, 225, 255], 4 * i);
  show(image, '这次补回的位置', 1, 1);
  return { board, patch };
}
