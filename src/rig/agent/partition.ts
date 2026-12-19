import { regionCenters } from './region-centers';
import { writePsd } from 'ag-psd';
import { regionTexture } from '../occlusion';
import { z } from 'zod';
import { canvas, decodeCanvas, pixels } from '../artwork';
import { mappedSubject, registeredScene } from '../scene';
import { restoreInk, inkOptions } from './ink-gaps';
import { applyReferencePaint, type referencePaint } from './reference-paint';
import { tolerance as colourNoise } from '../foreground';
import { edit, start } from '../document';
import { prepare, revise } from '../project';
import { bottomCrop } from '../crop';
import type { Layer } from '../rig';
import { applyDetached, measureDetached, type DetachedChoice } from './detached';
import { CutIssue } from '../cut';

// False colour is only an intermediate selection. The artist's PNG
// supplies every visible texel, including texture, shading and outlines.
const colours = [
  'FF0000',
  '00FF00',
  '0000FF',
  'FFFF00',
  '00FFFF',
  'FF00FF',
  'FF8000',
  '8000FF',
  '008080',
  'FF80AB',
  '80FF00',
  '996633',
  '0080FF',
  '808080',
  'FFE8A0',
  '800030',
];
export const maskRoles = [
  'body',
  'hair',
  'face',
  'arm',
  'sleeve',
  'leg',
  'skirt',
  'collar',
  'features',
  'fixed',
  'stationary',
] as const;
const partsSchema = z
  .array(
    z.strictObject({
      label: z.string().trim().min(1).max(90),
      role: z.enum(maskRoles),
      overlap: z.int().min(0).max(100),
    }),
  )
  .min(3);
function checkedPlan(max: number) {
  return partsSchema
    .max(max)
    .refine(
      (p) => p.filter((c) => c.role === 'face').length === 1 && p.some((c) => c.role === 'body'),
      '需要分开脸部与躯干。',
    );
}
export const planSchema = checkedPlan(colours.length);
export const assemblySchema = checkedPlan(colours.length + 16);
export type Plan = z.infer<typeof planSchema>;

export function maskBrief(plan: Plan) {
  return `Produce a pixel-aligned semantic segmentation map of the supplied illustration.
Keep the identical silhouette, proportions, crop, pose, contours, pixel locations and framing. Do not redraw the design. Replace all pixels with flat region labels. No shading, outlines, texture, markings, words, legend or gaps. The empty background is solid #000000. Use each exact hex below only on the corresponding visible area. Do not reveal hidden parts. Keep eyes, brows, nose and mouth together on the face label. Hair covering the face uses the hair label. Where parts overlap use the frontmost colour. L/R are the character's own left/right. Ordered from back to front:
${plan.map((p, i) => '#' + colours[i] + ' ' + p.role + ' — ' + p.label).join('\n')}`;
}

type Ink = Pick<ImageData, 'width' | 'height' | 'data'>;
type Colour = { hex: string; area: number; background: number; center: [number, number] };

// Read back the colours that actually came back, even if a model swapped
// the palette or assigned a part colour to the background. Only the flat
// interiors vote. Antialiased boundaries are assigned afterwards.
export function readPalette(map: Ink, ink: Uint8ClampedArray) {
  const { width: w, height: h, data } = map;
  const bins = new Map<number, number[]>();
  const flat = new Set<number>();
  const border = new Map<number, number>();
  const key = (p: number) =>
    Math.round(data[4 * p] / 51) * 36 +
    Math.round(data[4 * p + 1] / 51) * 6 +
    Math.round(data[4 * p + 2] / 51);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x,
        k = key(p);
      if (key(p - 1) !== k || key(p + 1) !== k || key(p - w) !== k || key(p + w) !== k) continue;
      // A ramp between two labels can spend several pixels in one
      // quantisation bin. Require a real flat interior somewhere in that
      // colour. A tiny solid tab counts just as much as a large garment.
      if (
        !flat.has(k) &&
        [p - 1, p + 1, p - w, p + w].every((q) =>
          [0, 1, 2].every((c) => Math.abs(data[4 * p + c] - data[4 * q + c]) <= colourNoise),
        )
      )
        flat.add(k);
      const b = bins.get(k) ?? [0, 0, 0, 0, 0, 0, 0];
      b[0]++;
      if (x === 1 || y === 1 || x === w - 2 || y === h - 2) border.set(k, (border.get(k) ?? 0) + 1);
      b[1] += Number(ink[4 * p + 3] < 128);
      b[2] += data[p * 4];
      b[3] += data[p * 4 + 1];
      b[4] += data[p * 4 + 2];
      b[5] += x;
      b[6] += y;
      bins.set(k, b);
    }
  const regions: Colour[] = [];
  const votes = Array.from(flat, (k) => bins.get(k)!);
  for (const [n, background, r, g, b, x, y] of votes.sort((a, b) => b[0] - a[0])) {
    const rgb = [r, g, b].map((v) => Math.round(v / n));
    const hex = rgb
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
    // Two histogram bins on either side of a rounding boundary can
    // describe one region. Use the stronger of these nearby colours.
    if (regions.some((o) => RGB(o.hex).every((v, i) => Math.abs(v - rgb[i]) < 51))) continue;
    regions.push({ hex, area: n, background, center: [Math.round(x / n), Math.round(y / n)] });
    if (regions.length > colours.length) break;
  }
  if (regions.length < 3) throw new MapIssue('分区图中可辨别的部位不足。');
  const outside = (r: Colour) => {
    const [red, green, blue] = RGB(r.hex).map((c) => Math.round(c / 51));
    return r.background || (border.get(red * 36 + green * 6 + blue) ?? 0);
  };
  const paper = regions.reduce((a, b) => (outside(a) > outside(b) ? a : b));
  return { background: paper.hex, regions: regions.filter((r) => r !== paper && r.area > r.background) };
}
const RGB = (hex: string) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));

export class MapIssue extends Error {}
class ShapeMismatch extends MapIssue {}

export async function readMap(source: HTMLCanvasElement, mapBytes: Uint8Array<ArrayBuffer>) {
  const { width: w, height: h } = source;
  const original = pixels(source);
  const raw = await decodeCanvas(new Blob([mapBytes], { type: 'image/png' }));
  if (Math.abs((raw.width * h) / (raw.height * w) - 1) > 0.02) throw new MapIssue('生成的分区图改变了画幅。');
  const image = canvas(w, h);
  image.getContext('2d')!.drawImage(raw, 0, 0, w, h);
  const map = pixels(image);
  let resolved: ReturnType<typeof resolveMap>,
    crop = false;
  try {
    resolved = resolveMap(map, original.data, original);
  } catch (error) {
    if (!(error instanceof ShapeMismatch)) throw error;
    // The background extraction and colour guide disagree. Only an
    // independently aligned cut can be reviewed. Never accept it silently.
    resolved = resolveMap(map, original.data, original, (src, guide) => registeredScene(src, guide, true));
    crop = true;
  }
  return { image, map, original, crop, ...resolved };
}

export type Assignment = Plan[number] & {
  region: number;
  additionalRegions?: number[];
  side?: 'left' | 'right';
};
export type PartChoice = Omit<Assignment, 'region'> & { region?: number; detachedIds?: number[] };

// Keep the printed numbers stable for repairs. A D-only layer has no colour
// number and will receive its own slot after the last measured swatch.
export function regionOwners(plan: PartChoice[]) {
  const owners = [0];
  let count = 0;
  for (const { region, additionalRegions } of plan) {
    if (additionalRegions && (!region || !additionalRegions.length)) return;
    if (region === undefined) continue;
    for (const id of [region, ...(additionalRegions ?? [])]) {
      if (!Number.isInteger(id) || id < 1 || id > colours.length || owners[id]) return;
      owners[id] = region;
      count++;
    }
  }
  if (count >= 3 && owners.length === count + 1) return owners;
}

// After four-connected ownership is settled, a fine diagonal stroke can
// remain unclaimed. Require a single solid neighbour's identity across
// the entire stroke. A substantial unlabelled interior needs review.
function reclaimStrokes(
  width: number,
  labels: Uint8Array,
  raw: Uint8Array,
  ink: Uint8ClampedArray,
  strong: (p: number) => boolean,
  queue: Uint32Array,
) {
  const seen = new Uint8Array(labels.length);
  const sides = [-1, 1, -width, width];
  const around = [...sides, -width - 1, -width + 1, width - 1, width + 1];
  const solid = (p: number) => ink[4 * p + 3] >= 128;
  // A soft edge may follow recovered ink. It cannot claim a solid pixel.
  for (const core of [true, false]) {
    const steps = core ? around : sides;
    for (let start = 0; start < labels.length; start++) {
      if (labels[start] || seen[start] || !ink[4 * start + 3] || solid(start) !== core) continue;
      let owner = 0,
        conflict = false,
        evidence = !core,
        end = 1;
      seen[start] = 1;
      queue[0] = start;
      for (let j = 0; j < end; j++) {
        const i = queue[j];
        const adjacent = (p: number) =>
          p >= 0 && p < labels.length && Math.abs((p % width) - (i % width)) <= 1;
        if (core && strong(i)) {
          evidence = true;
          if (sides.every((step) => adjacent(i + step) && solid(i + step) && strong(i + step)))
            conflict = true;
        }
        for (const step of steps) {
          const p = i + step;
          if (!adjacent(p) || !ink[4 * p + 3] || (core && !solid(p))) continue;
          if (labels[p]) {
            if (owner && owner !== labels[p]) conflict = true;
            owner = labels[p];
          } else if (!seen[p] && solid(p) === core) {
            seen[p] = 1;
            queue[end++] = p;
          }
        }
      }
      if (!owner || conflict || !evidence) continue;
      const stroke = queue.subarray(0, end);
      if (stroke.some((i) => raw[i] && raw[i] !== owner)) continue;
      for (const i of stroke) labels[i] = owner;
    }
  }
}

export function mapLabels(
  map: Ink,
  outline: Uint8ClampedArray<ArrayBuffer>,
  background: string,
  keys: string[],
  original?: Ink,
  subjectFrom = mappedSubject,
) {
  const palette = [background, ...keys].map(RGB);
  const { width: w, height: h, data } = map;
  const labels = new Uint8Array(w * h);
  const queue = new Uint32Array(w * h);
  let end = 0,
    common = 0,
    union = 0;
  const nearest = new Uint8Array(w * h);
  for (let i = 0; i < labels.length; i++) {
    const p = 4 * i;
    let cost = Infinity,
      best = 0;
    if (data[p + 3] >= 128)
      for (let c = 0; c < palette.length; c++) {
        const colour = palette[c];
        const value =
          (data[p] - colour[0]) ** 2 + (data[p + 1] - colour[1]) ** 2 + (data[p + 2] - colour[2]) ** 2;
        if (value < cost) {
          cost = value;
          best = c;
        }
      }
    nearest[i] = best;
  }
  const subject = original
    ? subjectFrom(original, { regions: nearest })
    : { ink: outline, strong: () => true };
  if (!subject) throw new ShapeMismatch('无法核对原画和分区图中的背景。');
  const raw = ('aligned' in subject && subject.aligned) || nearest;
  const { ink, strong } = subject;
  for (let i = 0; i < raw.length; i++) {
    const visible = ink[i * 4 + 3] >= 128;
    if (visible || raw[i]) union++;
    if (visible && raw[i]) common++;
  }
  // Compare the actual outline before attempting any edge repair.
  if (!union || common / union < 0.8) throw new ShapeMismatch('分区图与原画的外轮廓不同。');
  // A mix at the border of two flat colours can match a third colour.
  // Seed only actual plate interiors, then propagate through the ink.
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x,
        k = raw[i];
      if (
        ink[i * 4 + 3] < 128 ||
        !k ||
        raw[i - 1] !== k ||
        raw[i + 1] !== k ||
        raw[i - w] !== k ||
        raw[i + w] !== k
      )
        continue;
      labels[i] = k;
      queue[end++] = i;
    }
  // Determine solid ownership first. A transparent fringe may inherit
  // a colour, but can never connect two distinct pieces of solid ink.
  for (const solid of [true, false]) {
    const visit = (p: number, v: number) => {
      const alpha = ink[4 * p + 3];
      if (labels[p] || !alpha || alpha >= 128 !== solid) return;
      labels[p] = v;
      queue[end++] = p;
    };
    for (let i = 0; i < end; i++) {
      const p = queue[i],
        v = labels[p];
      if (p % w) visit(p - 1, v);
      if (p % w !== w - 1) visit(p + 1, v);
      if (p >= w) visit(p - w, v);
      if (p < labels.length - w) visit(p + w, v);
    }
  }
  reclaimStrokes(w, labels, raw, ink, strong, queue);
  const boxes = palette.map(() => ({ left: w, top: h, right: 0, bottom: 0, visible: 0 }));
  let missed = 0;
  for (let i = 0; i < labels.length; i++) {
    const id = labels[i];
    if (!id) {
      if (ink[4 * i + 3] >= 128) missed++;
      continue;
    }
    const b = boxes[id],
      x = i % w,
      y = Math.floor(i / w);
    b.left = Math.min(b.left, x);
    b.top = Math.min(b.top, y);
    b.right = Math.max(b.right, x + 1);
    b.bottom = Math.max(b.bottom, y + 1);
    if (ink[i * 4 + 3] >= 128) b.visible++;
  }
  return {
    ink,
    labels,
    boxes: boxes.slice(1),
    missed,
    overlap: common / union,
    registered: 'aligned' in subject && !!subject.aligned,
  };
}

// Never commit a paid plate which cannot be assigned. A visible swatch
// can disappear after its ambiguous contour pixels have been resolved.
export function resolveMap(
  map: Ink,
  ink: Uint8ClampedArray<ArrayBuffer>,
  original?: Ink,
  subjectFrom = mappedSubject,
) {
  const { background, regions } = readPalette(map, ink);
  const resolve = (items: Colour[]) =>
    mapLabels(
      map,
      ink,
      background,
      items.map((c) => c.hex),
      original,
      subjectFrom,
    );
  let layout = resolve(regions);
  const visible = regions.filter((_, i) => layout.boxes[i].visible > 0);
  if (visible.length < 3) throw new MapIssue('分区图缺少可独立绑定的脸部、躯干或其他部件。');
  if (visible.length !== regions.length) layout = resolve(visible);
  if (layout.boxes.some((b) => !b.visible)) throw new MapIssue('分区图中有无法对应到原画的颜色。');
  // Keep the paid map for review even when some ink at any opacity has
  // no owner. Assignment requires a decision about every missing piece.
  const detached = measureDetached(map.width, layout.labels, layout.ink);
  return { background, regions: visible, ...layout, detached };
}

type Piece = Omit<Layer, 'id'>;

// A flat-colour drawing can reuse the hair swatch on an eyebrow or the
// mouth line. These islands must remain on the face for feature extraction.
// Never change an independent swatch, a strand connected to its parent,
// a hole or a decoration deliberately assigned its own binding.
export function faceDetails(labels: Uint8Array, width: number, parts: Assignment[]) {
  const face = parts.find((p) => p.role === 'face');
  if (!face) return;
  const faceRegions = new Set([face.region, ...(face.additionalRegions ?? [])]);
  // Both the primary and the additional colours of an explicit group are spoken for.
  const eligible = new Set(
    parts
      .filter((p) => !p.additionalRegions && (p.role === 'hair' || p.role === 'body'))
      .map((p) => p.region),
  );
  if (!eligible.size) return;
  const count = new Uint32Array(colours.length + 1);
  for (const id of labels) count[id]++;
  const seen = new Uint8Array(labels.length);
  const queue = new Uint32Array(labels.length);
  const offsets = [-1, 1, -width, width, -width - 1, -width + 1, width - 1, width + 1];
  for (let start = 0; start < labels.length; start++) {
    const id = labels[start];
    if (!eligible.has(id) || seen[start]) continue;
    queue[0] = start;
    seen[start] = 1;
    let end = 1,
      surrounded = true;
    for (let k = 0; k < end; k++) {
      const p = queue[k];
      for (const offset of offsets) {
        const q = p + offset;
        if (q < 0 || q >= labels.length || Math.abs((q % width) - (p % width)) > 1) {
          surrounded = false;
        } else if (labels[q] !== id) {
          if (!faceRegions.has(labels[q])) surrounded = false;
        } else if (!seen[q]) {
          seen[q] = 1;
          queue[end++] = q;
        }
      }
    }
    if (!surrounded || end * 2 >= count[id]) continue;
    for (let k = 0; k < end; k++) labels[queue[k]] = face.region;
    count[id] -= end;
  }
}

export function toPsd(w: number, h: number, layers: Piece[], composite: HTMLCanvasElement) {
  const children = layers.map((l) => ({
    name: l.name,
    left: l.x,
    top: l.y,
    canvas: l.texture,
    hidden: /^eye_[LR]_closed$|^mouth_open$/.test(l.name),
  }));
  const scale = Math.min(1, 384 / Math.max(w, h));
  const thumbnail = canvas(Math.round(w * scale), Math.round(h * scale)),
    ctx = thumbnail.getContext('2d')!;
  ctx.fillStyle = '#ebedf0';
  ctx.fillRect(0, 0, thumbnail.width, thumbnail.height);
  ctx.drawImage(composite, 0, 0, thumbnail.width, thumbnail.height);
  return new Uint8Array(
    writePsd(
      { width: w, height: h, children, canvas: composite, imageResources: { thumbnail } },
      { trimImageData: true },
    ),
  );
}

export function restoreRegions(plate: Awaited<ReturnType<typeof readMap>>, regions?: number[]) {
  if (!regions?.length) return;
  const { original, labels, ink, registered } = plate;
  restoreInk(original, labels, ink, inkOptions(original, labels, ink, registered), regions);
}

export function assignInk(
  width: number,
  plate: ReturnType<typeof resolveMap>,
  plan: PartChoice[],
  sceneIds: number[] = [],
) {
  const colors = plan.filter((p): p is PartChoice & { region: number } => p.region !== undefined);
  const owners = regionOwners(plan);
  if (!owners || owners.length !== plate.regions.length + 1)
    throw new CutIssue('请将每个实测色号恰好分配一次。合并色号时请指定主色号。');
  if (!assemblySchema.safeParse(plan.map(({ label, role, overlap }) => ({ label, role, overlap }))).success)
    throw new CutIssue('请保留至少三个独立部件，包含一张脸和躯干。');
  const actions: DetachedChoice[] = sceneIds.map((id) => ({ id, target: 'scene' }));
  for (const assigned of plan) {
    if (assigned.region === undefined && assigned.detachedIds?.length !== 1)
      throw new CutIssue('新图层请选取一组独立部件。');
    for (const id of assigned.detachedIds ?? []) actions.push({ id, target: assigned.region ?? 'layer' });
  }
  const labels = plate.labels.slice();
  faceDetails(labels, width, colors);
  const result = applyDetached(width, labels, plate.ink, plate.detached, actions, owners.length - 1, owners);
  const parts = plan.map((p) => ({ ...p, region: p.region ?? result.targets[p.detachedIds![0]] }));
  const order = [0];
  for (const [index, part] of parts.entries()) {
    order[part.region] = index + 1;
    for (const id of part.additionalRegions ?? []) order[id] = index + 1;
  }
  return { ...result, parts, order };
}

export async function partition(
  source: HTMLCanvasElement,
  mapBytes: Uint8Array<ArrayBuffer>,
  plan: PartChoice[],
  name: string,
  choice?: {
    acceptCrop?: boolean;
    restore?: number[];
    patches?: ReturnType<typeof referencePaint>[];
    sceneIds?: number[];
  },
) {
  const { width: w, height: h } = source;
  const plate = await readMap(source, mapBytes);
  if (plate.crop && !choice?.acceptCrop) throw new Error('请先对照原画，确认分区没有裁掉角色。');
  restoreRegions(plate, choice?.restore);
  for (const patch of choice?.patches ?? [])
    applyReferencePaint(plate.original, plate.labels, plate.ink, patch);
  return assembleInk(w, h, name, assignInk(w, plate, plan, choice?.sceneIds));
}

export async function assembleInk(
  w: number,
  h: number,
  name: string,
  assigned: ReturnType<typeof assignInk>,
  repair?: { region: number; before: ReturnType<typeof assignInk>; saved: Layer[] },
) {
  const { ink: matte, labels, boxes, parts, order } = assigned;
  const base = repair?.before ?? assigned;
  const composite = canvas(w, h);
  composite.getContext('2d')!.putImageData(new ImageData(matte, w, h), 0, 0);
  const layers: Piece[] = [];
  let used = 0;
  for (const [i, item] of parts.entries()) {
    const id = item.region;
    const box = boxes[id - 1];
    const pad = Math.ceil((item.overlap * Math.min(w, h)) / 1000);
    const left = Math.max(0, box.left - pad),
      top = Math.max(0, box.top - pad);
    const width = Math.min(w, box.right + pad) - left,
      height = Math.min(h, box.bottom + pad) - top;
    used += width * height;
    if (used > 36e6) throw new Error('分区结果过大，请减少图层。');
    const texture = regionTexture(
      w,
      base.ink,
      base.labels,
      id,
      order,
      { x: left, y: top, w: width, h: height },
      pad,
      repair?.saved[i],
    );
    // Regrowing the layers behind a repaired face alters their padding
    // and can move an unrelated silhouette. Copy just the approved ink.
    if (repair?.region === id) {
      const ctx = texture.getContext('2d')!;
      const image = ctx.getImageData(0, 0, width, height);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const p = (y + top) * w + x + left;
          if (labels[p] === id && (base.labels[p] !== id || base.ink[p * 4 + 3] !== matte[p * 4 + 3]))
            image.data.set(matte.subarray(4 * p, 4 * p + 4), 4 * (y * width + x));
        }
      ctx.putImageData(image, 0, 0);
    }
    layers.push({ name: item.label, x: left, y: top, w: width, h: height, texture });
  }
  const work = await start(toPsd(w, h, layers, composite), name, 'psd', true);
  work.doc = edit(work.doc, {
    kind: 'group',
    changes: parts.map((item, i) => ({
      kind: 'bind',
      layer: 'p' + i,
      settings: { role: item.role, ...(item.side ? { side: item.side } : {}) },
    })),
  });
  // Only a new separation acquires the constraint. Its own edit lets an
  // author remove it without undoing the original semantic assignments.
  const ready = await prepare(work);
  const cut = bottomCrop(ready.figure);
  if (!cut.length) return ready;
  return revise(
    ready,
    cut.map((layer) => ({
      kind: 'bind',
      layer,
      settings: { ...ready.figure.structure.bindings.get(layer)!, cut: 'bottom' },
    })),
  );
}

// Use the largest inscribed point of a region, not a centroid that can
// fall outside a crescent or behind another part. Numbers are local to
// this map only; the editable layer IDs are minted at assembly.
export function numberedMap(plate: Awaited<ReturnType<typeof readMap>>) {
  const { map, image, regions, labels, boxes } = plate;
  const { width: w, height: h } = map;
  const { distance, centers } = regionCenters(labels, w, h, regions.length);
  const ctx = image.getContext('2d')!;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const indices = regions.map((r, k) => {
    const id = k + 1,
      p = centers[id],
      x = p % w,
      y = Math.floor(p / w);
    const b = boxes[k],
      radius = Math.max(9, Math.min(distance[p] * 0.6, Math.max(w, h) / 54));
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = '#101020';
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = 'white';
    ctx.font = 'bold ' + Math.round(radius) + 'px sans-serif';
    ctx.fillText(String(id), x, y);
    return { region: id, colour: r.hex, xywh: [b.left, b.top, b.right - b.left, b.bottom - b.top] };
  });
  return { image, indices };
}
