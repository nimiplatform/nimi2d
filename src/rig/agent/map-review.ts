import { canvas } from '../artwork';
import { CutIssue } from '../cut';
import type { Detached } from './detached';
import { inkOptions, restoreInk } from './ink-gaps';
import { type readMap, restoreRegions } from './partition';
import { applyReferencePaint, referencePaint, type ReferenceSelection } from './reference-paint';

// The matte also holds strokes awaiting a decision. Only labelled pixels
// reach a layer. Keep the untouched matte for restoration and validation.
export function ownedInk(labels: Uint8Array, ink: Uint8ClampedArray) {
  const visible = ink.slice();
  const rgba = new Uint32Array(visible.buffer);
  for (let p = 0; p < labels.length; p++) if (!labels[p]) rgba[p] = 0;
  return visible;
}

type Plate = Pick<
  Awaited<ReturnType<typeof readMap>>,
  'original' | 'labels' | 'ink' | 'image' | 'registered' | 'crop'
> & { detached?: Detached };

export function mapReview(plate: Plate) {
  const { original, labels, ink, image, crop, detached } = plate;
  const review = inkOptions(original, labels, ink, plate.registered);
  const { options, areas } = review;
  const count = detached?.items.length ?? 0;
  if (!crop && !options.length && !areas.length && !count) return;
  const { width: w, height: h } = original;
  const columns = Math.max(1, Math.ceil(Math.sqrt(count)));
  const rows = Math.ceil(count / columns);
  const caption = count ? 32 : 0;
  const total = rows + options.length;
  const heading = Math.min(options.length ? 356 : 436, 896 - caption - 90 * total);
  const unit = Math.floor((896 - caption - heading) / Math.max(1, total));
  const row = Math.min(248, unit);
  const gridTop = heading + options.length * row;
  const cardHeight = Math.min(192, unit);
  const board = canvas(896, gridTop + caption + rows * cardHeight);
  const details = new Map<number, ReturnType<typeof referencePaint>>();
  const ctx = board.getContext('2d')!;
  ctx.fillStyle = '#27303e';
  ctx.fillRect(0, 0, board.width, board.height);
  ctx.fillStyle = '#fbfbff';
  ctx.font = '15px system-ui';
  ctx.textAlign = 'center';
  const surface = canvas(w, h);
  const stage = surface.getContext('2d')!;
  const current = canvas(w, h);
  current.getContext('2d')!.putImageData(new ImageData(ownedInk(labels, ink), w, h), 0, 0);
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
    const left = x + (width - sw * ratio) / 2;
    const top = y + 25 + (height - 28 - sh * ratio) / 2;
    ctx.fillStyle = '#fbfbff';
    if (label) ctx.fillText(label, x + width / 2, y + 18);
    // Transparent parts of dark irises and brows disappear on a dark mat.
    if (y) {
      ctx.fillStyle = '#939ca9';
      ctx.fillRect(left, top, sw * ratio, sh * ratio);
    }
    ctx.imageSmoothingEnabled = ratio < 2;
    ctx.drawImage(source, box.left, box.top, sw, sh, left, top, sw * ratio, sh * ratio);
    return { left, top, ratio };
  }
  tile(image, '分区', 0, 0, 448, heading);
  for (const [i, item] of options.entries()) {
    const pad = Math.ceil(Math.max(item.right - item.left, item.bottom - item.top) / 8);
    const box = {
      left: Math.max(0, item.left - pad),
      top: Math.max(0, item.top - pad),
      right: Math.min(w, item.right + pad),
      bottom: Math.min(h, item.bottom + pad),
    };
    const line = heading + i * row;
    const restored = ink.slice(),
      assigned = labels.slice();
    restoreInk(original, assigned, restored, review, [item.region]);
    // An incomplete stroke can remain visible even after the initial
    // recovery. Offer the precise alternative in the same frame, before
    // cutting any features from it. A free-form patch still needs a close-up.
    const { left: l, top: t, right: r, bottom: b } = box;
    try {
      const extra = referencePaint(
        original,
        assigned,
        restored,
        {
          region: item.region,
          polygon: [l, t, r, t, r, b, l, b],
        },
        detached?.mask,
      );
      details.set(item.region, extra);
    } catch (error) {
      if (!(error instanceof CutIssue)) throw error;
    }
    const patch = details.get(item.region);
    const cell = 896 / (patch ? 4 : 3);
    stage.putImageData(original, 0, 0);
    tile(surface, item.region + ' · 原画', 0, line, cell, row, box);
    tile(current, '提取', cell, line, cell, row, box);
    stage.putImageData(new ImageData(ownedInk(assigned, restored), w, h), 0, 0);
    tile(surface, '补回原笔触', cell * 2, line, cell, row, box);
    if (patch) {
      applyReferencePaint(original, assigned, restored, patch);
      stage.putImageData(new ImageData(ownedInk(assigned, restored), w, h), 0, 0);
      tile(surface, '连同细节补回', cell * 3, line, cell, row, box);
    }
  }
  tile(current, '目前提取的画面', 448, 0, 448, heading);
  if (count && detached) {
    stage.putImageData(original, 0, 0);
    const card = board.width / columns;
    const cell = card / 3;
    ctx.fillStyle = '#ffd58a';
    ctx.fillText('待归属笔触　·　每组从左至右为原画、目前提取、笔触位置', board.width / 2, gridTop + 23);
    ctx.font = '14px system-ui';
    for (const [i, item] of detached.items.entries()) {
      const [x, y, width, height] = item.xywh;
      const margin = Math.max(6, Math.ceil(Math.max(width, height) / 3));
      const box = {
        left: Math.max(0, x - margin),
        top: Math.max(0, y - margin),
        right: Math.min(w, x + width + margin),
        bottom: Math.min(h, y + height + margin),
      };
      const col = (i % columns) * card;
      const line = gridTop + caption + Math.floor(i / columns) * cardHeight;
      const sw = box.right - box.left,
        sh = box.bottom - box.top;
      const title = 'D' + item.id + '　(' + x + ', ' + y + ')　' + item.pixels + ' px';
      ctx.fillStyle = '#fbfbff';
      ctx.fillText(
        title + (item.components > 1 ? ' · ' + item.components + ' 处' : ''),
        col + card / 2,
        line + 17,
        card - 8,
      );
      tile(surface, '', col, line, cell, cardHeight, box);
      tile(current, '', col + cell, line, cell, cardHeight, box);
      const spot = tile(surface, '', col + cell * 2, line, cell, cardHeight, box);
      // Only the third view is annotated. Project even single soft pixels
      // into the marker view before any downsampling can lose them.
      ctx.fillStyle = 'rgba(13,20,34,.68)';
      ctx.fillRect(spot.left, spot.top, sw * spot.ratio, sh * spot.ratio);
      ctx.fillStyle = '#ffcb57';
      const size = Math.max(2, Math.ceil(spot.ratio));
      for (let v = y; v < y + height; v++)
        for (let u = x; u < x + width; u++) {
          if (detached.mask[v * w + u] !== item.id) continue;
          ctx.fillRect(
            Math.floor(spot.left + (u - box.left) * spot.ratio),
            Math.floor(spot.top + (v - box.top) * spot.ratio),
            size,
            size,
          );
        }
    }
  }
  return { board, options, areas, details };
}

// A fourth-column choice already contains the ordinary restoration.
// No mask, coordinate or source colour comes from the decision.
export function reviewedInk(
  shown: Map<number, ReturnType<typeof referencePaint>> | undefined,
  restore: number[] = [],
  detail: number[] = [],
) {
  if (new Set(restore).size !== restore.length || new Set(detail).size !== detail.length)
    throw new CutIssue('请只选择一次同一个分区。');
  const patches = detail.map((id) => {
    const patch = shown?.get(id);
    if (!patch) throw new CutIssue('请只选择对照中显示了细节补回的分区。');
    return patch;
  });
  return { restore: [...new Set([...restore, ...detail])], patches };
}

// Work on a freshly decoded guide. Compare the exact base that would be
// assigned (including chosen rows), never a crop of the colour key.
export function inspectInk(
  plate: Awaited<ReturnType<typeof readMap>>,
  selection: ReferenceSelection,
  restore?: number[],
) {
  if (selection.surface) throw new CutIssue('请先分好图层，再对照脸上的笔触。');
  const { original } = plate;
  const labels = plate.labels.slice(),
    ink = plate.ink.slice();
  restoreRegions({ ...plate, labels, ink }, restore);
  const patch = referencePaint(original, labels, ink, selection, plate.detached?.mask);
  return compareInk(original, labels, ink, patch);
}

// Apply to a disposable copy. Capture the preview from exactly the same
// layer choices and pixels the candidate will use.
export function compareInk(
  original: ImageData,
  labels: Uint8Array,
  ink: Uint8ClampedArray,
  patch: ReturnType<typeof referencePaint>,
) {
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
  const cut = () => new ImageData(ownedInk(labels, ink), original.width, original.height);
  show(cut(), '目前提取的画面', 1, 0);
  applyReferencePaint(original, labels, ink, patch);
  show(cut(), '补回原笔触', 0, 1);
  const highlight = cut();
  for (let i = 0; i < patch.mask.length; i++)
    if (patch.mask[i]) highlight.data.set([0, 250, 225, 255], 4 * i);
  show(highlight, '这次补回的位置', 1, 1);
  return { board, patch };
}
