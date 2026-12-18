import { canvas, pixels } from '../artwork';
import { classify, operations, type Box, type Layer, type Point, type Redraw } from '../rig';
import { makeRedraw } from '../redraw';
import type { Active } from '../project';
import { eyeLayers, irisLayers, mouthLayers } from './features';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { z } from 'zod';

type Piece = Omit<Layer, 'id'>;
export class SelectionProblem extends Error {}
const rectangle = z
  .array(z.int().min(0).max(1000))
  .length(4)
  .refine(([t, l, b, r]) => t < b && l < r);
const selection = z.object({
  viewerLeft: rectangle,
  viewerRight: rectangle,
  mouth: rectangle,
  mouthGap: z.array(z.int().min(0).max(1000)).length(2).optional(),
  viewerLeftIris: rectangle.optional(),
  viewerRightIris: rectangle.optional(),
});
export type Marks = z.infer<typeof selection>;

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
      currentIrisBounds: irisBounds(work),
      focus:
        'The last picture is a tight crop of the ORIGINAL face. Locate both eyes and lip line within this crop in 0..1000 normalized [top,left,bottom,right]. Use mark_features, including lashes but NOT eyebrows. If upper teeth are already visible, mark mouthGap [y,x] on the dark gap directly under the centre of the upper teeth. The dashed yellow boxes show the current iris cut. If one is on an eye corner instead of the pupil, supply just that eye’s tighter iris coordinates alongside the original eye and lip boxes. Do not move reflected highlights.',
    },
  };
}

export function faceOf(work: Active) {
  const face = work.figure.parts.find((p) => p.joint.role === 'face')?.layer;
  if (!face) throw new Error('请先将脸部图层绑定为脸部。');
  return face;
}

function irisBounds(work: Active) {
  const crop = faceWindow(faceOf(work), work.page.w, work.page.h);
  const normalized = (n: number) => Math.round(1000 * Math.max(0, Math.min(1, n)));
  const iris: Pick<Marks, 'viewerLeftIris' | 'viewerRightIris'> = {};
  for (const p of work.figure.parts) {
    const part = p.lens?.find((c) => c.joint.role === 'iris');
    if (!part) continue;
    const { x, y, w, h } = part.layer;
    const coordinates = [
      normalized((y - crop.y) / crop.h),
      normalized((x - crop.x) / crop.w),
      normalized((y + h - crop.y) / crop.h),
      normalized((x + w - crop.x) / crop.w),
    ];
    if (rectangle.safeParse(coordinates).success)
      iris[p.joint.dir > 0 ? 'viewerRightIris' : 'viewerLeftIris'] = coordinates;
  }
  return iris;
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

function gapPoint(rect: Box, coordinates: number[]): Point {
  if (coordinates.length !== 2 || coordinates.some((n) => !Number.isInteger(n) || n < 0 || n > 1000))
    throw new SelectionProblem('请在口腔暗线标出一个完整的坐标。');
  const [y, x] = coordinates;
  return [rect.x + Math.floor((rect.w * x) / 1000), rect.y + Math.floor((rect.h * y) / 1000)];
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
    for (const [i, box] of [
      marks.viewerLeft,
      marks.viewerRight,
      marks.mouth,
      marks.viewerLeftIris,
      marks.viewerRightIris,
    ].entries()) {
      if (!box) continue;
      const [top, left, bottom, right] = box;
      ctx.strokeStyle = ['#39ffc1', '#67d7ff', '#fc6cbb', '#39ffc1', '#67d7ff'][i];
      ctx.strokeRect(
        (w * left) / 1000,
        (h * top) / 1000,
        (w * (right - left)) / 1000,
        (h * (bottom - top)) / 1000,
      );
    }
    if (marks.mouthGap) {
      const [y, x] = marks.mouthGap;
      ctx.strokeStyle = '#fc6cbb';
      ctx.beginPath();
      ctx.arc((x * w) / 1000, (y * h) / 1000, 5, 0, 2 * Math.PI);
      ctx.stroke();
    }
  }
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = '#ffdb61';
  ctx.lineWidth = 1.5;
  for (const [top, left, bottom, right] of Object.values(irisBounds(work))) {
    ctx.strokeRect(
      (w * left) / 1000,
      (h * top) / 1000,
      (w * (right - left)) / 1000,
      (h * (bottom - top)) / 1000,
    );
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
    if (role === 'blink' || role === 'mouth' || p.jaw) continue;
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
  // The articulated lower lip is present at every opening. Fill only
  // its interior, leaving the edge exact, including the upper teeth.
  for (const p of features) {
    if (!p.jaw || classify(p.name) !== 'lips') continue;
    const ink = pixels(p.texture).data;
    for (let y = 1; y < p.h - 1; y++)
      for (let x = 1; x < p.w - 1; x++) {
        const i = y * p.w + x;
        if ([0, -1, 1, -p.w, p.w].every((d) => ink[4 * (i + d) + 3] === 255)) {
          level[(p.y - layer.y + y) * w + p.x - layer.x + x] = -1;
        }
      }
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
export function refillFace(
  layer: Layer,
  original: Layer,
  previous: Piece[],
  parts: Piece[],
  repaired = original,
  displayed = layer.texture,
) {
  const jaw = parts.find((p) => p.jaw && classify(p.name) === 'lips');
  if (!previous.length && !jaw) return behindFeatures(layer, parts);
  if (
    (['x', 'y', 'w', 'h'] as const).some((k) => layer[k] !== original[k]) ||
    layer.texture.width !== original.texture.width ||
    layer.texture.height !== original.texture.height
  )
    throw new SelectionProblem('脸部轮廓已经改变，请先检查眼口与原画的位置。');
  const prior = pixels(
    previous.length
      ? behindFeatures(previous.some((p) => p.jaw) ? repaired : original, previous).texture
      : original.texture,
  ).data;
  const actual = pixels(layer.texture).data;
  const painted = displayed === layer.texture ? actual : pixels(displayed).data;
  const clean = pixels(original.texture).data;
  const next = behindFeatures(repaired, parts);
  const corrected = pixels(next.texture);
  const diff = (a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) =>
    a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3];
  if (jaw) {
    const lower = pixels(jaw.texture).data;
    for (let i = 0; i < lower.length; i += 4) {
      if (!lower[i + 3]) continue;
      const x = jaw.x + ((i / 4) % jaw.w) - layer.x,
        y = jaw.y + Math.floor(i / 4 / jaw.w) - layer.y;
      const k = 4 * (x + layer.texture.width * y);
      if (diff(prior, actual, k) || diff(actual, painted, k))
        throw new SelectionProblem('下颌移动区域与已有脸部笔触重叠，请保留原稿或由作者确认。');
    }
  }
  for (let i = 0; i < actual.length; i += 4) {
    if (jaw && diff(actual, painted, i) && diff(corrected.data, prior, i))
      throw new SelectionProblem('露齿选区与已调整的脸部颜色重叠，请作者检查。');
    if (!diff(prior, actual, i)) continue;
    if (diff(corrected.data, clean, i) && diff(corrected.data, actual, i))
      throw new SelectionProblem('新选区与已修改的脸部笔触重叠，请缩小选区或交给作者检查。');
    corrected.data.set(actual.subarray(i, i + 4), i);
  }
  next.texture.getContext('2d')!.putImageData(corrected, 0, 0);
  return next;
}

type Irises = Pick<Marks, 'viewerLeftIris' | 'viewerRightIris'>;

// A source separation may have treated an interior stroke as feathered
// backdrop. A marked jaw can recover the stroke from the archived original
// only inside an exact, opaque ring on this face. No hole or second owner.
export function restoreLipInk(
  work: Active,
  source: HTMLCanvasElement,
  face: Layer,
  area: Box,
  points: Point[],
): Layer {
  const unavailable = new SelectionProblem(
    '下唇的部分笔触无法从原画核实，请检查脸部的分区和遮挡。仅移动口腔标记无法修复。',
  );
  if (
    !work.doc.generated ||
    work.doc.kind !== 'psd' ||
    source.width !== work.page.w ||
    source.height !== work.page.h
  )
    throw unavailable;
  const { x, y, w, h } = face;
  const image = pixels(face.texture);
  const reference = source.getContext('2d')!.getImageData(x, y, w, h).data;
  const mask = canvas(area.w, area.h),
    ctx = mask.getContext('2d')!;
  for (const layer of work.page.layers) {
    if (layer.id === face.id) continue;
    const op = work.figure.structure.redraws.get(layer.id);
    if (op?.fromSelection && (op.settings.role === 'lips' || op.settings.role === 'mouth')) continue;
    ctx.drawImage(layer.texture, layer.x - area.x, layer.y - area.y, layer.w, layer.h);
  }
  const other = pixels(mask).data;
  const ink = image.data;
  const restored = new Set<number>();
  function visit(u: number, v: number) {
    if (u < x || u >= x + w || v < y || v >= y + h) throw unavailable;
    const i = 4 * (u - x + (v - y) * w);
    if (restored.has(i)) return;
    if (!ink[i + 3] || reference[i + 3] !== 255) throw unavailable;
    if (ink[i + 3] === 255) {
      if (ink[i] !== reference[i] || ink[i + 1] !== reference[i + 1] || ink[i + 2] !== reference[i + 2])
        throw unavailable;
      return;
    }
    if (
      u < area.x ||
      v < area.y ||
      u >= area.x + area.w ||
      v >= area.y + area.h ||
      other[4 * (u - area.x + (v - area.y) * area.w) + 3]
    )
      throw unavailable;
    restored.add(i);
  }
  for (const [u, v] of points) visit(u, v);
  for (const i of restored) {
    const u = x + ((i / 4) % w),
      v = y + Math.floor(i / 4 / w);
    for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) visit(u + j, v + k);
  }
  for (const i of restored) ink.set(reference.subarray(i, i + 4), i);
  const texture = canvas(w, h);
  texture.getContext('2d')!.putImageData(image, 0, 0);
  return { ...face, texture };
}

export async function featureEdits(
  work: Active,
  source: HTMLCanvasElement,
  hints: Marks | Irises,
): Promise<Redraw[]> {
  const { layer, crop, plate } = portraitInput(work, source);
  const binding = work.figure.structure.bindings;
  const edits: Redraw[] = [];
  const extracted = new Map<string, Redraw>();
  for (const op of operations(work.doc.past))
    if (op.kind === 'redraw' && op.fromSelection) extracted.set(op.layer, op);
  const previous = [...extracted.values()].map((r) => {
    const [x, y, w, h] = r.bounds;
    return { id: r.layer, name: r.sourceName, x, y, w, h, jaw: r.jaw, texture: work.textures.get(r.digest)! };
  });
  const parts: Piece[] = [];
  const missing: string[] = [];
  const gap = 'mouth' in hints && hints.mouthGap ? gapPoint(crop, hints.mouthGap) : undefined;
  const correcting = extracted.size > 0 && (hints.viewerLeftIris || hints.viewerRightIris || gap);
  const full = !correcting && 'viewerLeft' in hints ? hints : undefined;
  if (!full && !correcting) throw new SelectionProblem('请先分别框选完整的眼睛和嘴唇。');
  const lip = (full || gap) && 'mouth' in hints && featureBox(crop, hints.mouth);
  if (gap && lip && !full && previous.some((p) => classify(p.name) === 'white' && lip.y < p.y + p.h))
    throw new SelectionProblem('口部选区覆盖原有眼部，请重新框选嘴唇。');
  const original = work.original.page.layers.find((l) => l.id === layer.id);
  if (!original) throw new SelectionProblem('脸部缺少对应的原稿图层。');
  if (full && lip) {
    const left = featureBox(crop, full.viewerLeft),
      right = featureBox(crop, full.viewerRight);
    if (left.x + left.w > right.x || lip.y <= Math.max(left.y, right.y))
      throw new SelectionProblem('眼口定位交叠，请核对局部坐标。');
  }
  for (const [name, side, hint] of [
    ['viewerLeft', 'R', hints.viewerLeftIris],
    ['viewerRight', 'L', hints.viewerRightIris],
  ] as const) {
    if (!full && !hint) continue;
    try {
      const placement = hint && featureBox(crop, hint);
      if (full) parts.push(...eyeLayers(plate, featureBox(crop, full[name]), side, placement));
      else if (placement) {
        // The last eye and lip boxes may be stale. Use only the original
        // aperture on this side and keep the face, lids and lips intact.
        const eye = previous.find((p) => p.name === 'eye_' + side + '_sclera');
        if (!eye || binding.get(eye.id)?.role !== 'white')
          throw new SelectionProblem('找不到原眼孔，请先检查眼白层。');
        parts.push(...irisLayers(plate, eye, placement, side));
      }
    } catch (error) {
      if (!(error instanceof Error && /^(无法分清|需要完整)/.test(error.message))) throw error;
      missing.push(name + (hint ? 'Iris 需要圈出眼孔内的完整虹膜，不含眼角或眼白。' : ' ' + error.message));
    }
  }
  let repaired = original;
  if (lip) {
    try {
      const recover = (area: Box, points: Point[]) => {
        repaired = restoreLipInk(work, source, original, area, points);
        return repaired;
      };
      parts.push(...mouthLayers(plate, lip, gap ? { point: gap, face: original, recover } : undefined));
    } catch (error) {
      if (!(error instanceof Error && /^无法找到/.test(error.message))) throw error;
      missing.push('mouth ' + error.message);
    }
  }
  if (missing.length) throw new SelectionProblem(missing.join(' ') + ' Keep all other boxes unchanged.');
  for (const prev of previous) {
    if (binding.get(prev.id)?.role !== 'light') continue;
    if (!full && !parts.some((p) => p.name === prev.name.replace(/highlight$/, 'sclera'))) continue;
    if (!parts.some((p) => p.name === prev.name))
      throw new SelectionProblem('新选区没有保留原有眼部高光，请检查对应的眼角和瞳孔。');
  }
  if (full || gap) {
    const next = full
      ? parts
      : [
          ...previous.filter((p) => !['mouth', 'lips'].includes(classify(p.name))),
          ...parts.filter((p) => p.jaw),
        ];
    const displayed = work.figure.parts.find((p) => p.layer.id === layer.id)?.map;
    const base = refillFace(layer, original, previous, next, repaired, displayed);
    edits.push(await makeRedraw(base, layer, binding.get(layer.id)!, true, true));
  }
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
    if (p.jaw) patch.jaw = true;
    if (p.jaw && found && !baseline) throw new SelectionProblem('口部包含独立手稿，请保留原稿或由作者确认。');
    if (baseline) {
      const same = (p: Redraw) =>
        p.jaw === baseline.jaw &&
        p.digest === baseline.digest &&
        p.bounds.every((n, i) => n === baseline.bounds[i]);
      if (!full && role === 'light' && !same(patch))
        throw new SelectionProblem('新框会移动已有反光，请保留原画的高光位置。');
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
  if (gap && edits.length === 1) throw new SelectionProblem('下颌选区与当前工程相同，未改动工程。');
  if (!edits.length) throw new SelectionProblem('选中的虹膜已在当前位置，未改动工程。');
  return edits;
}
