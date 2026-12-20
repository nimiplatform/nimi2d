import { canvas } from '../artwork';
import { sample } from '../rig';
import type { Figure, Stage } from '../stage';
import type { MatteRisk } from './matte';
import type { SeamRisk } from './seams';
import type { Exposure } from './exposure';
import type { Opening } from './openings';

export type Contact = SeamRisk | MatteRisk | Exposure | Opening;
export type RevealDetail = Exposure & { detail: number; reveal: number };

// Compare the same place at a fixed scale. Recentring on the hand at each
// time would hide exactly how far it travels relative to a held object.
export function contactCrop(contact: Contact, close = false) {
  const [x, y, w, h] = contact.bounds;
  const [rx, ry, rw, rh] = 'restBounds' in contact ? contact.restBounds : contact.bounds;
  const left = Math.min(x, rx),
    top = Math.min(y, ry);
  const right = Math.max(x + w, rx + rw),
    bottom = Math.max(y + h, ry + rh);
  const side = Math.max(right - left, bottom - top) * (close ? 1.2 : 1.8);
  return { x: (left + right - side) / 2, y: (top + bottom - side) / 2, side };
}

// The detailed views follow the character. Keep the full page fixed here
// so that removing a supporting object or changing framing stays visible.
export function compositionStrip(
  page: Pick<Figure['page'], 'w' | 'h'>,
  reference: HTMLCanvasElement,
  view: '导出' | '试放' | '待机',
  ms: number,
  draw: (at: number, width: number, height: number) => HTMLCanvasElement,
) {
  const cell = 384;
  const scale = Math.min((cell - 6) / page.w, 318 / page.h);
  const width = Math.max(1, Math.round(page.w * scale));
  const height = Math.max(1, Math.round(page.h * scale));
  const sheet = canvas(cell * 3, height + 40);
  const ctx = sheet.getContext('2d')!;
  ctx.fillStyle = '#202933';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.textAlign = 'center';
  ctx.font = '600 18px system-ui';
  ctx.imageSmoothingQuality = 'high';
  for (const [i, at] of [null, 0, ms].entries()) {
    const x = i * cell + Math.floor((cell - width) / 2);
    ctx.fillStyle = '#edf1f5';
    ctx.fillText(at === null ? '参考图' : view + ' · ' + at + ' ms', (i + 0.5) * cell, 23);
    ctx.fillStyle = '#435060';
    ctx.fillRect(x, 32, width, height);
    ctx.drawImage(at === null ? reference : draw(at, width, height), x, 32, width, height);
  }
  return sheet;
}

export function contactSheet(
  figure: Figure,
  stage: Stage,
  surface: HTMLCanvasElement,
  original: HTMLCanvasElement,
  selection: Contact[] | { trails: RevealDetail[] },
) {
  // An enlarged selection keeps its numbers in the full review.
  const close = !Array.isArray(selection);
  const contacts = close ? selection.trails : selection;
  const perRow = close ? 1 : 2;
  const size = 384 / perRow,
    height = size + 32;
  const sheet = canvas(1152, Math.ceil(contacts.length / perRow) * height);
  const ctx = sheet.getContext('2d')!;
  ctx.fillStyle = '#141a22';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.font = '600 17px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.imageSmoothingQuality = 'high';
  stage.focus('all');
  const { page, structure } = figure;
  const { x: left, y: top, span } = stage.view;
  function draw(index: number, column: number, label: string) {
    const x = ((index % perRow) * 3 + column) * size;
    const y = Math.floor(index / perRow) * height;
    const crop = contactCrop(contacts[index], close);
    const src = column === 0;
    const image = src ? original : surface;
    const scale = src ? 1 : span;
    const sx = ((crop.x / page.w - (src ? 0 : left)) * image.width) / scale;
    const sy = ((crop.y / page.h - (src ? 0 : top)) * image.height) / scale;
    ctx.fillStyle = '#485562';
    ctx.fillRect(x + 2, y + 2, size - 4, size - 4);
    ctx.drawImage(
      image,
      sx,
      sy,
      (crop.side * image.width) / (page.w * scale),
      (crop.side * image.height) / (page.h * scale),
      x + 2,
      y + 2,
      size - 4,
      size - 4,
    );
    ctx.fillStyle = '#f2f6fa';
    ctx.fillText(label, x + size / 2, y + size + 21);
  }
  contacts.forEach((_, i) => draw(i, 0, (close ? selection.trails[i].detail : i + 1) + ' · 原画'));
  for (const ms of new Set([0, ...contacts.map((c) => c.ms || 1460)])) {
    stage.draw(sample(structure.motion, ms));
    contacts.forEach((c, i) => {
      if (!ms) draw(i, 1, '0 ms');
      if ((c.ms || 1460) === ms) draw(i, 2, ms + ' ms');
    });
  }
  return sheet;
}
