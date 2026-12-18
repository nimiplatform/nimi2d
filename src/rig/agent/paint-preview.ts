import { canvas } from '../artwork';
import { neutral } from '../rig';
import { Stage, type Figure } from '../stage';

type Raster = Pick<ImageData, 'width' | 'height' | 'data'>;

export function paintChanges(before: Raster, after: Raster) {
  const { width, height, data: a } = before;
  if (after.width !== width || after.height !== height) throw new Error('无法对照不同尺寸的画布。');
  const b = after.data;
  let pixels = 0,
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
    changed[p] = 1;
    pixels++;
    maxDelta = Math.max(maxDelta, delta);
    const x = p % width,
      y = Math.floor(p / width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  if (!pixels) return;
  const bounds: [number, number, number, number] = [left, top, right - left + 1, bottom - top + 1];
  return { pixels, bounds, maxDelta, changed };
}

// Compare the actual composited take. A patch behind a hand can be invisible,
// while even a small change to a layer's extent can move a distant seam.
export async function previewPaint(current: Figure, candidate: Figure) {
  const { w, h } = current.page;
  if (candidate.page.w !== w || candidate.page.h !== h) throw new Error('修补前后画布尺寸不一致。');
  const plate = canvas(w, h);
  const ctx = plate.getContext('2d', { willReadFrequently: true })!;
  const surface = canvas(1, 1);
  const stage = new Stage(surface);
  const render = (figure: Figure) => {
    stage.load(figure);
    stage.draw(neutral);
    if (surface.getContext('webgl2')?.isContextLost()) throw new Error('画面中断，请重新查看修补效果。');
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(surface, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  };
  let before: ImageData, after: ImageData;
  try {
    before = render(current);
    after = render(candidate);
  } finally {
    stage.dispose();
  }
  const diff = paintChanges(before, after);
  if (!diff) return;
  const { changed, ...stats } = diff;
  const [x, y, width, height] = stats.bounds;
  const cell = 296,
    header = 32,
    rows = 200;
  const scale = Math.min(3, (cell - 64) / width, (rows - 48) / height);
  const sw = Math.min(w, Math.floor((cell - 4) / scale)),
    sh = Math.min(h, Math.floor(rows / scale));
  const sx = Math.max(0, Math.min(w - sw, Math.floor(x + (width - sw) / 2))),
    sy = Math.max(0, Math.min(h - sh, Math.floor(y + (height - sh) / 2)));
  const sheet = canvas(cell * 3, header + rows);
  const g = sheet.getContext('2d')!;
  g.fillStyle = '#263442';
  g.fillRect(0, 0, sheet.width, sheet.height);
  g.font = '15px system-ui';
  g.textAlign = 'center';
  const dw = sw * scale,
    dh = sh * scale;
  const left = (cell - dw) / 2,
    top = header + (rows - dh) / 2;
  g.fillStyle = '#f5f5f7';
  for (const [i, label] of ['修改前', '修改后', '变化位置'].entries()) {
    g.fillText(label, cell * (i + 0.5), 22);
    if (i < 2) ctx.putImageData(i ? after : before, 0, 0, sx, sy, sw, sh);
    else g.globalAlpha = 0.45;
    g.drawImage(plate, sx, sy, sw, sh, i * cell + left, top, dw, dh);
  }
  // A single erased stroke can vanish when distant edits share a small preview.
  // Project the change mask into the last panel before drawing its marks.
  g.globalAlpha = 1;
  g.fillStyle = '#ffc04a';
  const marked = new Uint8Array(cell * rows);
  const size = Math.max(2, Math.ceil(scale));
  for (let v = y; v < y + height; v++) {
    const row = Math.floor((v - sy) * scale);
    for (let u = x; u < x + width; u++) {
      if (!changed[v * w + u]) continue;
      const col = Math.floor((u - sx) * scale);
      const p = row * cell + col;
      if (marked[p]) continue;
      marked[p] = 1;
      g.fillRect(2 * cell + Math.round(left) + col, Math.round(top) + row, size, size);
    }
  }
  const blob = await new Promise<Blob | null>((resolve) => sheet.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('无法生成修补对照图。');
  return { ...stats, sample: new Uint8Array(await blob.arrayBuffer()) };
}
