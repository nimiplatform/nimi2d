import { pixels } from '../artwork';
import type { Box, Layer } from '../rig';
import { minFeature, restingLid } from './features';

// Match the resolution of a single masked portrait drawing.
export const lidStudyPixels = 1024 * 1024;

// Keep the marked centre. A different patch of dark ink elsewhere in the
// frame is not a substitute for the requested eye. Each row contributes
// one clear span, so intersecting row ranges takes at most O(w*h).
function innerBoxes(area: Box, allowed: Uint8Array) {
  const { x, y, w, h } = area;
  if (h > w && fitsUpperLid(area, allowed)) return [lowerSquare(area)];
  const cx = Math.floor(w / 2),
    cy = Math.floor(h / 2);
  const rows = Array.from({ length: h }, (_, v) => {
    const start = v * w;
    let left = cx,
      right = cx;
    while (left >= 0 && allowed[start + left]) left--;
    while (right < w && allowed[start + right]) right++;
    return { left: left + 1, right };
  });
  const best = new Map<number, Box>();
  let left = 0,
    right = w;
  for (let top = cy; top >= 0 && cy - top < w; top--) {
    left = Math.max(left, rows[top].left);
    right = Math.min(right, rows[top].right);
    let a = left,
      b = right;
    for (let bottom = cy; bottom < h; bottom++) {
      a = Math.max(a, rows[bottom].left);
      b = Math.min(b, rows[bottom].right);
      const width = b - a,
        height = bottom - top + 1;
      if (width < minFeature.w || height > width) break;
      if (height < minFeature.h) continue;
      const prior = best.get(width);
      if (
        prior &&
        (prior.h > height ||
          (prior.h === height && Math.abs(2 * (prior.y - y) + height - h) <= Math.abs(2 * top + height - h)))
      )
        continue;
      best.set(width, { x: x + a, y: y + top, w: width, h: height });
    }
  }
  return [...best.values()].sort((a, b) => b.w * b.h - a.w * a.h);
}

// Compare the middle of the stroke to both ends. The symmetric samples
// remove the slope of a tilted face without rotating or resampling it.
function bend(lid: Omit<Layer, 'id'>) {
  const { data, width, height } = pixels(lid.texture);
  if (width < minFeature.w) return -Infinity;
  const edge = Math.floor(width / 3);
  let centre = 0,
    ends = 0;
  for (let x = 0; x < width; x++) {
    let first = 0,
      last = height - 1;
    while (first <= last && !data[4 * (x + first * width) + 3]) first++;
    while (last >= first && !data[4 * (x + last * width) + 3]) last--;
    if (first > last) return -Infinity;
    if (x < edge || x >= width - edge) ends += (first + last) / 2;
    else centre += (first + last) / 2;
  }
  return centre / (width - 2 * edge) - ends / (2 * edge);
}

// On a turned face the narrow visible lid can be shorter than the
// opening above it. Trace the closed line in the lower square. The upper
// rows are for drawing only and must all belong to the visible face.
function lowerSquare(area: Box) {
  return { ...area, y: area.y + area.h - area.w, h: area.w };
}

function fitsUpperLid(area: Box, allowed: Uint8Array) {
  return area.h <= 2 * area.w && !allowed.includes(0);
}

export function traceClosedLid(
  plate: HTMLCanvasElement,
  area: Box,
  allowed: Uint8Array,
  side: 'L' | 'R',
  atFringe: (px: number, py: number) => boolean,
) {
  if (area.h <= area.w) return restingLid(plate, area, side, atFringe);
  if (!fitsUpperLid(area, allowed)) return;
  const lid = restingLid(plate, lowerSquare(area), side);
  if (bend(lid) >= -1) return lid;
}

export function innerLid(plate: HTMLCanvasElement, area: Box, allowed: Uint8Array, side: 'L' | 'R') {
  // Limit total tracing work to the pixel count of a single eye study.
  let budget = lidStudyPixels;
  for (const box of innerBoxes(area, allowed)) {
    budget -= box.w * box.h;
    if (budget < 0) return;
    try {
      const arc = bend(restingLid(plate, box, side));
      // An upward arch beyond raster rounding may be a brow. Don't keep
      // cropping it until it resembles a straight lid.
      if (arc < -1) return;
      if (box.h === box.w) {
        // Do not discard room the artist already gave the upper lid just
        // because the line detector needs a wider than tall window.
        while (box.y > area.y && box.h < 2 * box.w) {
          const row = (box.y - 1 - area.y) * area.w + box.x - area.x;
          if (allowed.subarray(row, row + box.w).includes(0)) break;
          box.y--;
          box.h++;
        }
      }
      return { box, arc };
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('无法找到完整唇线'))) throw error;
    }
  }
}
