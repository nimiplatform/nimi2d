import { canvas, pixels } from '../artwork';
import { classify, operations, type Box, type Layer, type Redraw } from '../rig';
import { makeRedraw } from '../redraw';
import type { Active } from '../project';
import { eyeLayers, mouthLayers } from './features';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { z } from 'zod';

type Piece = Omit<Layer, 'id'>;
export class SelectionProblem extends Error {}
export type Marks = { viewerLeft: number[]; viewerRight: number[]; mouth: number[] };
const rectangle = z.array(z.int().min(0).max(1000)).length(4);
const selection = z.object({ viewerLeft: rectangle, viewerRight: rectangle, mouth: rectangle });

// The original filmstrip and the local face selection use different
// coordinates. Only reuse boxes within the most recent layout.
export function lastMarks(newestFirst: readonly Pick<EntryRecord, 'model'>[]): Marks | undefined {
  for (const entry of newestFirst)
    for (const message of entry.model ?? []) {
      if (message.role !== 'assistant') continue;
      for (const item of message.content) {
        if (item.type !== 'toolCall') continue;
        if (['assign_regions', 'draw_layers', 'separate_ink', 'fit_source'].includes(item.name)) return;
        if (item.name === 'mark_features') return selection.safeParse(item.arguments).data;
      }
    }
}

export async function faceDetail(work: Active, source: HTMLCanvasElement, marks?: Marks) {
  const crop = portraitView(work, source, marks);
  const blob = await new Promise<Blob | null>((done) => crop.toBlob(done, 'image/png'));
  if (!blob) throw new Error('无法生成面部特写。');
  const sample = new Uint8Array(await blob.arrayBuffer());
  return {
    sample,
    text: {
      previousBoxes: marks,
      focus:
        'The last picture is a tight crop of the ORIGINAL face. Locate both eyes and lip line within this crop in 0..1000 normalized [top,left,bottom,right]. Use mark_features, including lashes but NOT eyebrows. If earlier boxes are visible, correct their location and extent using the printed scales.',
    },
  };
}

function faceOf(work: Active) {
  const face = work.figure.parts.find((p) => p.joint.role === 'face')?.layer;
  if (!face) throw new Error('请先将脸部图层绑定为脸部。');
  return face;
}

// Use the actual bounding box of face ink. A high-resolution source may
// have been fitted to a smaller document grid. Keep the two spaces explicit.
export function faceWindow(face: Box, width: number, height: number): Box {
  const x = Math.max(0, Math.floor(face.x)),
    y = Math.max(0, Math.floor(face.y));
  return {
    x,
    y,
    w: Math.min(width, Math.ceil(face.x + face.w)) - x,
    h: Math.min(height, Math.ceil(face.y + face.h)) - y,
  };
}

export function featureBox(rect: Box, coordinates: number[]) {
  const [top, left, bottom, right] = coordinates;
  if (
    coordinates.length !== 4 ||
    coordinates.some((n) => !(n >= 0 && n <= 1000)) ||
    right <= left ||
    bottom <= top
  )
    throw new Error('需要完整的局部坐标。');
  const x = rect.x + Math.floor((rect.w * left) / 1000),
    y = rect.y + Math.floor((rect.h * top) / 1000);
  return {
    x,
    y,
    w: rect.x + Math.ceil((rect.w * right) / 1000) - x,
    h: rect.y + Math.ceil((rect.h * bottom) / 1000) - y,
  };
}

function portraitInput(work: Active, source: HTMLCanvasElement) {
  const layer = faceOf(work),
    { w, h } = work.page;
  const crop = faceWindow(layer, w, h);
  if (crop.w <= 0 || crop.h <= 0) throw new Error('无法在画布上定位脸部。');
  const plate = canvas(w, h);
  plate.getContext('2d')!.drawImage(source, 0, 0, w, h);
  return { layer, crop, plate };
}

export function portraitView(work: Active, source: HTMLCanvasElement, marks?: Marks) {
  const { crop: b, plate } = portraitInput(work, source);
  const ratio = 800 / Math.max(b.w, b.h);
  const image = canvas(Math.max(1, Math.round(ratio * b.w)), Math.max(1, Math.round(ratio * b.h)));
  image.getContext('2d')!.drawImage(plate, b.x, b.y, b.w, b.h, 0, 0, image.width, image.height);
  const ctx = image.getContext('2d')!;
  const { width: w, height: h } = image;
  // Give the model an actual coordinate scale. A prior proposal is
  // painted on the crop so the next step can correct a missed landmark.
  ctx.font = 'bold 12px system-ui';
  ctx.textBaseline = 'top';
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#10131b';
  ctx.fillStyle = 'white';
  for (let t = 100; t < 1000; t += 100) {
    for (const [x, y] of [
      [(w * t) / 1000 - 9, 2],
      [2, (h * t) / 1000 - 6],
    ]) {
      ctx.strokeText(String(t), x, y);
      ctx.fillText(String(t), x, y);
    }
  }
  if (marks) {
    ctx.lineWidth = 2;
    for (const [i, box] of [marks.viewerLeft, marks.viewerRight, marks.mouth].entries()) {
      const [top, left, bottom, right] = box;
      ctx.strokeStyle = ['#39ffc1', '#67d7ff', '#fc6cbb'][i];
      ctx.strokeRect(
        (w * left) / 1000,
        (h * top) / 1000,
        (w * (right - left)) / 1000,
        (h * (bottom - top)) / 1000,
      );
    }
  }
  return image;
}

// Continue nearby colour under the mobile eye and lip surfaces. The mask
// does not include an alternate expression; it follows the visible ink.
export function behindFeatures(layer: Layer, features: Piece[]) {
  const w = layer.texture.width,
    h = layer.texture.height;
  const mask = canvas(w, h),
    ctx = mask.getContext('2d')!;
  ctx.scale(w / layer.w, h / layer.h);
  for (const p of features) {
    const role = classify(p.name);
    if (role === 'blink' || role === 'mouth') continue;
    ctx.drawImage(p.texture, p.x - layer.x, p.y - layer.y, p.w, p.h);
  }
  const alpha = pixels(mask).data;
  const image = pixels(layer.texture),
    out = image.data;
  const neighbors = [-1, 1, -w, w],
    queue = new Uint32Array(w * h),
    level = new Int32Array(w * h);
  const nearby = (i: number, j: number) => j >= 0 && j < level.length && Math.abs((j % w) - (i % w)) <= 1;
  for (let i = 0; i < level.length; i++) {
    if (!alpha[i * 4 + 3]) continue;
    level[i] = -1;
    for (const d of neighbors) if (nearby(i, i + d)) level[i + d] = -1;
  }
  let end = 0;
  for (let i = 0; i < level.length; i++) {
    if (level[i] !== 0 || out[4 * i + 3] !== 255) continue;
    if (neighbors.some((d) => nearby(i, i + d) && level[i + d] < 0)) queue[end++] = i;
  }
  for (let k = 0; k < end; k++) {
    const p = queue[k];
    for (const d of neighbors) {
      const i = p + d;
      if (!nearby(p, i) || level[i] !== -1) continue;
      level[i] = level[p] + 1;
      const xs = neighbors
        .map((d) => i + d)
        .filter((j) => nearby(i, j) && out[4 * j + 3] === 255 && level[j] >= 0 && level[j] < level[i]);
      for (let c = 0; c < 3; c++) out[i * 4 + c] = xs.reduce((acc, j) => acc + out[j * 4 + c], 0) / xs.length;
      out[i * 4 + 3] = 255;
      queue[end++] = i;
    }
  }
  if (level.includes(-1)) throw new Error('眼口下方缺少可用于补画的肤色。');
  // Relax the fill from all sides. Never diffuse across the mask edge
  // into authored pixels or copy the black lid back onto the skin.
  const extent = end ? level[queue[end - 1]] : 0;
  for (let iteration = 0; iteration < extent; iteration++)
    for (let k = 0; k < end; k++) {
      const i = queue[k];
      if (!level[i]) continue;
      const indices = neighbors.map((d) => i + d).filter((p) => nearby(i, p) && out[4 * p + 3] === 255);
      if (indices.length)
        for (let c = 0; c < 3; c++)
          out[i * 4 + c] = indices.reduce((sum, n) => sum + out[n * 4 + c], 0) / indices.length;
    }
  const texture = canvas(w, h);
  texture.getContext('2d')!.putImageData(image, 0, 0);
  return { ...layer, texture };
}

// Restore the original before filling a corrected selection. Pixels changed
// since the previous fill are local edits, not part of the old selection.
export function refillFace(layer: Layer, original: Layer, previous: Piece[], parts: Piece[]) {
  if (!previous.length) return behindFeatures(layer, parts);
  if (
    (['x', 'y', 'w', 'h'] as const).some((k) => layer[k] !== original[k]) ||
    layer.texture.width !== original.texture.width ||
    layer.texture.height !== original.texture.height
  )
    throw new SelectionProblem('脸部轮廓已经改变，请先检查眼口与原画的位置。');
  const prior = pixels(behindFeatures(original, previous).texture).data;
  const actual = pixels(layer.texture).data;
  const clean = pixels(original.texture).data;
  const next = behindFeatures(original, parts);
  const corrected = pixels(next.texture);
  const diff = (a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) =>
    a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3];
  for (let i = 0; i < actual.length; i += 4) {
    if (!diff(prior, actual, i)) continue;
    if (diff(corrected.data, clean, i) && diff(corrected.data, actual, i))
      throw new SelectionProblem('新选区与已修改的脸部笔触重叠，请缩小选区或交给作者检查。');
    corrected.data.set(actual.subarray(i, i + 4), i);
  }
  next.texture.getContext('2d')!.putImageData(corrected, 0, 0);
  return next;
}

export async function featureEdits(work: Active, source: HTMLCanvasElement, marks: Marks): Promise<Redraw[]> {
  const { layer, crop, plate } = portraitInput(work, source);
  const left = featureBox(crop, marks.viewerLeft),
    right = featureBox(crop, marks.viewerRight),
    lip = featureBox(crop, marks.mouth);
  if (left.x + left.w > right.x || lip.y <= Math.max(left.y, right.y))
    throw new Error('眼口定位交叠，请核对局部坐标。');
  const parts: Piece[] = [],
    missing: string[] = [];
  for (const [name, side, box] of [
    ['viewerLeft', 'R', left],
    ['viewerRight', 'L', right],
    ['mouth', null, lip],
  ] as const) {
    try {
      parts.push(...(side ? eyeLayers(plate, box, side) : mouthLayers(plate, box)));
    } catch (error) {
      if (!(error instanceof Error && /^(无法分清|无法找到)/.test(error.message))) throw error;
      missing.push(name + ' ' + error.message);
    }
  }
  if (missing.length) throw new SelectionProblem(missing.join(' ') + ' Keep all other boxes unchanged.');
  const binding = work.figure.structure.bindings;
  const edits: Redraw[] = [];
  const extracted = new Map<string, Redraw>();
  for (const op of operations(work.doc.past))
    if (op.kind === 'redraw' && op.fromSelection) extracted.set(op.layer, op);
  const original = work.original.page.layers.find((l) => l.id === layer.id);
  if (!original) throw new SelectionProblem('脸部缺少对应的原稿图层。');
  const previous = [...extracted.values()].map((r) => {
    const [x, y, w, h] = r.bounds;
    return { id: r.layer, name: r.sourceName, x, y, w, h, texture: work.textures.get(r.digest)! };
  });
  if (previous.some((l) => binding.get(l.id)?.role === 'light' && !parts.some((p) => p.name === l.name)))
    throw new SelectionProblem('新选区没有保留原有眼部高光，请检查对应的眼角和瞳孔。');
  const base = refillFace(layer, original, previous, parts);
  edits.push(await makeRedraw(base, layer, binding.get(layer.id)!, true, true));
  let anchor = layer.id;
  let last = Math.max(...work.page.layers.map((l) => Number(l.id.slice(1))));
  const existing = work.figure.parts.flatMap((p) => [p, ...(p.lens ?? [])]);
  for (const p of parts) {
    const role = classify(p.name);
    const prior = existing.filter(
      (q) =>
        q.joint.role === role &&
        (!p.name.startsWith('eye_') || q.joint.dir === (p.name.startsWith('eye_L_') ? 1 : -1)),
    );
    if (prior.length > 1) throw new Error('该部位包含多层手稿，请分层审阅。');
    const found = prior[0]?.layer;
    const piece = { ...p, id: found?.id ?? 'p' + ++last };
    const patch = await makeRedraw(
      piece,
      piece,
      found ? binding.get(found.id)! : { role },
      true,
      true,
      found ? undefined : { anchor, position: 'front' },
    );
    const baseline = extracted.get(piece.id);
    if (baseline) {
      const same = (p: Redraw) =>
        p.digest === baseline.digest && p.bounds.every((n, i) => n === baseline.bounds[i]);
      // Re-extracting another part must leave an edited iris or lip alone.
      if (same(patch)) {
        anchor = piece.id;
        continue;
      }
      const latest = work.figure.structure.redraws.get(piece.id);
      if (!latest || !same(latest))
        throw new SelectionProblem('选区与单独修改过的眼口图层重叠，请保留该部位原有框选或交给作者确认。');
    }
    edits.push({ ...patch, fromSelection: true });
    anchor = piece.id;
  }
  return edits;
}
