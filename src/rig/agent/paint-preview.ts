import { canvas } from '../artwork';
import { restPose, sample, type Box } from '../rig';
import type { Exposure } from './exposure';
import { Stage, type Figure } from '../stage';
import { showPaintOwners } from './paint-owners';

type Raster = Pick<ImageData, 'width' | 'height' | 'data'>;
type Bounds = [number, number, number, number];
type Site = Pick<Exposure, 'base' | 'restBounds' | 'bounds' | 'ms'>;

export function paintChanges(before: Raster, after: Raster, focus?: Box) {
  const { width, height, data: a } = before;
  if (after.width !== width || after.height !== height) throw new Error('无法对照不同尺寸的画布。');
  const b = after.data;
  let pixels = 0,
    lost = 0,
    added = 0,
    clearedPx = 0,
    outside = 0,
    maxDelta = 0,
    left = width,
    top = height,
    right = 0,
    bottom = 0;
  const changed = new Uint8Array(width * height);
  for (let p = 0; p < changed.length; p++) {
    const i = p * 4;
    if (!a[i + 3] && !b[i + 3]) continue;
    const delta = Math.max(
      Math.abs(a[i] - b[i]),
      Math.abs(a[i + 1] - b[i + 1]),
      Math.abs(a[i + 2] - b[i + 2]),
      Math.abs(a[i + 3] - b[i + 3]),
    );
    if (!delta) continue;
    changed[p] = delta;
    pixels++;
    // Newly exposed background and newly covered paint can cancel in
    // total area, even when a moving cuff has opened a visible gap.
    const loss = a[i + 3] - b[i + 3];
    if (loss > 0) lost += loss;
    else added -= loss;
    if (loss === 255) clearedPx++;
    maxDelta = Math.max(maxDelta, delta);
    const x = p % width,
      y = Math.floor(p / width);
    if (focus && (x < focus.x || y < focus.y || x >= focus.x + focus.w || y >= focus.y + focus.h)) outside++;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  if (!pixels) return;
  const bounds: Bounds = [left, top, right - left + 1, bottom - top + 1];
  return {
    pixels,
    bounds,
    maxDelta,
    changed,
    outside,
    clearedPx,
    lostCoveragePx: Math.round((lost * 1000) / 255) / 1000,
    addedCoveragePx: Math.round((added * 1000) / 255) / 1000,
  };
}

const cell = 296,
  header = 32,
  row = 200;

// Match the brush in artwork coordinates. Keep the same framing across
// rows, including the estimated travel of the selected exposure.
export function paintFocus(w: number, h: number, layer: string, brush: Bounds, revealed: readonly Site[]) {
  const [x, y, width, height] = brush;
  let best = 0,
    dx = 0,
    dy = 0,
    ms = 1460;
  for (const site of revealed) {
    if (site.base !== layer) continue;
    const [u, v, r, s] = site.restBounds;
    const overlap =
      Math.max(0, Math.min(u + r, x + width) - Math.max(u, x)) *
      Math.max(0, Math.min(v + s, y + height) - Math.max(v, y));
    if (overlap <= best) continue;
    best = overlap;
    ms = site.ms;
    dx = site.bounds[0] - u + (site.bounds[2] - r) / 2;
    dy = site.bounds[1] - v + (site.bounds[3] - s) / 2;
  }
  const scale = Math.min(2.5, 190 / (width + Math.abs(dx)), 140 / (height + Math.abs(dy)));
  const sw = Math.min(w, Math.floor((cell - 4) / scale)),
    sh = Math.min(h, Math.floor(row / scale));
  return {
    ms,
    scale,
    x: Math.max(0, Math.min(w - sw, Math.round(x + (width + dx - sw) / 2))),
    y: Math.max(0, Math.min(h - sh, Math.round(y + (height + dy - sh) / 2))),
    w: sw,
    h: sh,
  };
}

// A small erase can expose a hole only when its cover moves. Conversely,
// re-triangulation can change distant pixels outside the brush's window.
export async function previewPaint(
  current: Figure,
  candidate: Figure,
  layer: string,
  revealed: readonly Site[] = [],
  contact?: { ms: number; xy?: readonly [number, number] },
) {
  const { w, h } = current.page;
  if (candidate.page.w !== w || candidate.page.h !== h) throw new Error('无法对照不同尺寸的画布。');
  const plate = canvas(w, h);
  const ctx = plate.getContext('2d', { willReadFrequently: true })!;
  function texture(figure: Figure) {
    // Iris and highlight layers can share a rendered eye surface.
    const target = figure.page.layers.find((p) => p.id === layer);
    ctx.clearRect(0, 0, w, h);
    if (!target) {
      // A newly recovered object starts on a transparent layer. The
      // composite comparison still includes the actual prior take.
      const added = candidate.structure.additions.get(layer);
      if (
        figure === current &&
        added?.insert?.position === 'back' &&
        (added.settings.role === 'stationary' || added.accessory)
      )
        return ctx.getImageData(0, 0, w, h);
      throw new Error('无法找到修补图层。');
    }
    ctx.drawImage(target.texture, target.x, target.y, target.w, target.h);
    return ctx.getImageData(0, 0, w, h);
  }
  const brush = paintChanges(texture(current), texture(candidate))?.bounds;
  const focus = contact?.xy
    ? paintFocus(w, h, layer, [...contact.xy, 1, 1], [])
    : paintFocus(w, h, layer, brush ?? [0, 0, w, h], brush ? revealed : []);
  const ms = contact?.ms ?? focus.ms;
  const sheet = canvas(cell * 3, (header + row) * 3);
  const crops: (Box & { scale: number })[] = [];
  const g = sheet.getContext('2d')!;
  g.fillStyle = '#263442';
  g.fillRect(0, 0, sheet.width, sheet.height);
  g.font = '15px system-ui';
  g.textAlign = 'center';
  function compare(before: ImageData, after: ImageData, time: number) {
    const offset = time ? header + row : 0;
    const label = time ? time + ' ms' : '原姿态';
    const diff = paintChanges(before, after, focus);
    // A moving hand can travel entirely out of the estimated window.
    const moved = !contact?.xy && diff && diff.outside === diff.pixels;
    const { scale, x, y, w: sw, h: sh } = moved ? paintFocus(w, h, layer, diff.bounds, []) : focus;
    crops.push({ x, y, w: sw, h: sh, scale });
    const dw = sw * scale,
      dh = sh * scale;
    const left = (cell - dw) / 2,
      top = (row - dh) / 2;
    const hint = !diff
      ? '此时无可见变化'
      : moved
        ? '变化位置 · 已移至新位置'
        : diff.outside
          ? '变化位置 · 框外也有变化'
          : '变化位置';
    for (const [i, title] of ['修改前', '修改后', hint].entries()) {
      g.fillStyle = '#f5f5f7';
      g.fillText(label + ' · ' + title, (i + 0.5) * cell, offset + 22);
      if (i < 2) ctx.putImageData(i ? after : before, 0, 0, x, y, sw, sh);
      g.globalAlpha = i === 2 ? 0.45 : 1;
      g.drawImage(plate, x, y, sw, sh, i * cell + left, offset + header + top, dw, dh);
      g.globalAlpha = 1;
    }
    if (!diff)
      return {
        pixels: 0,
        bounds: null,
        maxDelta: 0,
        outside: 0,
        clearedPx: 0,
        lostCoveragePx: 0,
        addedCoveragePx: 0,
      };
    const { changed, ...stats } = diff;
    // Keep a one-pixel stroke visible when scaled down. In motion, weight
    // the marks so minor sampling differences do not hide the main change.
    if (moved) stats.outside = 0;
    const marks = new Uint8Array(cell * row);
    const size = Math.max(time ? 1 : 2, Math.ceil(scale));
    for (let v = 0; v < sh; v++) {
      const line = Math.floor(v * scale);
      for (let u = 0; u < sw; u++) {
        const delta = changed[(v + y) * w + u + x];
        if (!delta) continue;
        const col = Math.floor(u * scale);
        for (let j = line; j < Math.min(row, line + size); j++)
          for (let k = col; k < col + size; k++) {
            const index = j * cell + k;
            marks[index] = Math.max(marks[index], delta);
          }
      }
    }
    g.fillStyle = '#ffc04a';
    for (let p = 0; p < marks.length; p++) {
      if (!marks[p]) continue;
      g.globalAlpha = time ? Math.sqrt(marks[p] / 255) : 1;
      g.fillRect(
        2 * cell + Math.round(left) + (p % cell),
        offset + header + Math.round(top) + Math.floor(p / cell),
        1,
        1,
      );
    }
    g.globalAlpha = 1;
    return stats;
  }

  const surface = canvas(1, 1);
  const stage = new Stage(surface);
  function render(figure: Figure, time: number, load = true) {
    if (load) stage.load(figure);
    const { motion } = figure.structure;
    stage.draw(time ? sample(motion, time) : restPose(motion));
    if (surface.getContext('webgl2')?.isContextLost()) throw new Error('画面中断，请重新查看修补效果。');
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(surface, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  }
  let rest, motion;
  try {
    rest = compare(render(current, 0), render(candidate, 0), 0);
    const after = render(candidate, ms, false);
    motion = compare(render(current, ms), after, ms);
  } finally {
    stage.dispose();
  }
  if (!rest.pixels && !motion.pixels) return;
  const owners = showPaintOwners(g, current, ms, crops, cell, row, header);
  const blob = await new Promise<Blob | null>((resolve) => sheet.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('无法生成修补对照图。');
  return { rest, motion, ms, owners, sample: new Uint8Array(await blob.arrayBuffer()) };
}
