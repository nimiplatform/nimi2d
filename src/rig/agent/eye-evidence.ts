import { canvas, pixels } from '../artwork';
import type { Active } from '../project';
import { classify, roles } from '../rig';
import { EyeOwnershipIssue } from './eye-ownership';
import { eyePoint, faceOf, faceWindow } from './portrait';

const labels = {
  foreground: ['前景遮挡', '#ff7792'],
  original: ['原脸缺色', '#66efdb'],
  current: ['当前缺色', '#ffc564'],
  aperture: ['超出眼孔', '#ccacff'],
  partial: ['底色半透明', '#8ccaff'],
  depth: ['待核对的瞳色', '#66efdb'],
};
const marks = Object.keys(labels);
type Spot = ReturnType<typeof eyePoint> & {
  kind: keyof typeof labels;
  pixels: number;
  alpha: { originalFace: number; currentFace: number; foreground: number };
};

// Inspect only the ink of the rejected part. The part itself may have
// come from a proposed opening; the source column always shows the PNG.
export function eyeEvidence(work: Active, source: HTMLCanvasElement, error: unknown) {
  if (!(error instanceof EyeOwnershipIssue)) return;
  const {
    box,
    side,
    reason,
    part,
    grid,
    masks: { prior, current, front, white, above },
  } = error;
  const { x, y, w, h } = box,
    { page } = work;
  const face = faceOf(work),
    crop = faceWindow(face, page.w, page.h);
  const role = classify(part.name);
  const toPage = (px: number, py: number) => {
    if (!grid) return eyePoint(page, source, crop, px, py);
    const { x, y } = grid.toPage({ x: px + 0.5, y: py + 0.5, w: 0, h: 0 });
    return eyePoint(page, source, crop, Math.floor(x), Math.floor(y));
  };
  const selected = pixels(part.texture).data,
    aperture = pixels(white.texture).data;
  const material = role === 'iris' || role === 'light';
  const failed = new Uint8Array(w * h);
  const spots = new Map<Spot['kind'], Spot>();
  for (let v = 0; v < part.h; v++)
    for (let u = 0; u < part.w; u++) {
      const alpha = selected[4 * (v * part.w + u) + 3];
      if (!alpha) continue;
      const a = part.x + u,
        b = part.y + v,
        p = (b - y) * w + a - x,
        j = 4 * p + 3;
      const col = a - white.x,
        row = b - white.y;
      const outside =
        material &&
        (col < 0 || col >= white.w || row < 0 || row >= white.h || !aperture[4 * (row * white.w + col) + 3]);
      let kind: Spot['kind'];
      if (reason === 'depth') kind = 'depth';
      else if (front.data[j]) kind = 'foreground';
      else if (!prior.data[j]) kind = 'original';
      else if (!current.data[j]) kind = 'current';
      else if (outside) kind = 'aperture';
      else if (
        (reason === 'visibility' || reason === 'donor') &&
        Math.min(prior.data[j], current.data[j]) < 255
      )
        kind = 'partial';
      else continue;
      failed[p] = marks.indexOf(kind) + 1;
      const prev = spots.get(kind);
      if (prev) prev.pixels++;
      else
        spots.set(kind, {
          kind,
          pixels: 1,
          ...toPage(a, b),
          alpha: { originalFace: prior.data[j], currentFace: current.data[j], foreground: front.data[j] },
        });
    }

  const tile = canvas(w, h),
    g = tile.getContext('2d')!;
  if (grid) g.imageSmoothingEnabled = false;
  const below = work.figure.parts.slice(
    0,
    work.figure.parts.findIndex((p) => p.layer === face),
  );
  const overlaps = [...above, ...below].flatMap((p) => {
    const l = grid ? grid.toPixels(p.layer) : p.layer;
    if (l.x >= x + w || l.y >= y + h || l.x + l.w <= x || l.y + l.h <= y) return [];
    g.clearRect(0, 0, w, h);
    g.drawImage(p.map, l.x - x, l.y - y, l.w, l.h);
    const ink = pixels(tile).data;
    let n = 0;
    for (let i = 0; i < failed.length; i++) if (failed[i] && ink[4 * i + 3]) n++;
    return n ? [{ layer: l.id, plane: above.includes(p) ? 'front' : 'behind', pixels: n }] : [];
  });
  const region = grid ? grid.toPage(box) : box;
  const piece = grid ? grid.toPage(part) : part;
  const details = {
    side,
    reason,
    part: role,
    face: face.id,
    cropXYWH: [region.x, region.y, region.w, region.h],
    partXYWH: [piece.x, piece.y, piece.w, piece.h],
    ...(grid && { paintSamples: [w, h] }),
    spots: [...spots.values()],
    overlaps,
    coordinates:
      'XY in unposed document pixels, sourceXY in original PNG pixels, faceYX on the original 0–1000 face crop. Overlap alone does not establish ownership.',
  };

  const cell = 216,
    sheet = canvas(5 * cell, 248),
    ctx = sheet.getContext('2d')!;
  ctx.fillStyle = '#17212a';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.fillStyle = '#f4f7fa';
  ctx.font = '600 17px system-ui, sans-serif';
  ctx.fillText(
    (side === 'viewerLeft' ? '画面左眼' : '画面右眼') + ' · ' + roles[role] + '   ' + error.message,
    12,
    24,
  );
  const scale = Math.min((cell - 8) / w, 134 / h);
  ctx.imageSmoothingEnabled = scale < 1;
  ctx.font = '15px system-ui, sans-serif';
  ctx.textAlign = 'center';
  const show = (column: number, title: string) => {
    const cx = cell * (column + 0.5),
      left = cx - (scale * w) / 2,
      top = 125 - (scale * h) / 2;
    ctx.fillStyle = '#eef4f8';
    ctx.fillText(title, cx, 48);
    ctx.fillStyle = '#798592';
    ctx.fillRect(left, top, w * scale, h * scale);
    ctx.drawImage(tile, left, top, w * scale, h * scale);
  };
  g.clearRect(0, 0, w, h);
  const field = { x: 0, y: 0, w: page.w, h: page.h };
  const plate = grid ? grid.toPixels(field) : field;
  g.drawImage(source, plate.x - x, plate.y - y, plate.w, plate.h);
  show(0, '原画');
  g.putImageData(prior, 0, 0);
  show(1, '分层时的脸');
  g.putImageData(current, 0, 0);
  show(2, '当前脸层');
  g.clearRect(0, 0, w, h);
  g.drawImage(part.texture, part.x - x, part.y - y);
  show(3, '候选' + roles[role]);
  g.putImageData(current, 0, 0);
  const over = canvas(w, h);
  over.getContext('2d')!.putImageData(front, 0, 0);
  g.drawImage(over, 0, 0);
  const palette = Object.values(labels);
  for (let i = 0; i < failed.length; i++)
    if (failed[i]) {
      g.fillStyle = palette[failed[i] - 1][1];
      g.fillRect(i % w, Math.floor(i / w), 1, 1);
    }
  show(4, '当前画序 · 标记处');
  ctx.textAlign = 'left';
  for (const [i, spot] of details.spots.entries()) {
    const [label, color] = labels[spot.kind];
    ctx.fillStyle = color;
    ctx.fillText(
      label + ' ' + spot.pixels + ' 点  (' + spot.sampleXY.join(', ') + ')',
      12 + i * cell,
      216,
      cell - 14,
    );
  }
  ctx.fillStyle = '#d1dce5';
  ctx.fillText(
    '工程坐标  ' + Math.floor(region.x) + ', ' + Math.floor(region.y) + '     取样  ' + w + ' × ' + h + ' px',
    12,
    237,
  );
  return { sheet, details };
}
