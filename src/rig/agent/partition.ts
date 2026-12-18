import { writePsd } from 'ag-psd';
import { covered, extendInk } from './occlusion';
import { z } from 'zod';
import { canvas, decodeCanvas, pixels } from '../artwork';
import { subjectPixels } from '../foreground';
import { edit, start } from '../document';
import { prepare } from '../project';
import type { Layer } from '../rig';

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
] as const;
export const planSchema = z
  .array(
    z.strictObject({
      label: z.string().trim().min(1).max(90),
      role: z.enum(maskRoles),
      overlap: z.int().min(0).max(100),
    }),
  )
  .min(3)
  .max(colours.length)
  .refine(
    (p) => p.filter((c) => c.role === 'face').length === 1 && p.some((c) => c.role === 'body'),
    '需要分开脸部与躯干。',
  );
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
  for (const [n, background, r, g, b, x, y] of [...bins.values()].sort((a, b) => b[0] - a[0])) {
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
  if (regions.length < 3) throw new Error('分区图中可辨别的部位不足。');
  const outside = (r: Colour) => {
    const [red, green, blue] = RGB(r.hex).map((c) => Math.round(c / 51));
    return r.background || (border.get(red * 36 + green * 6 + blue) ?? 0);
  };
  const paper = regions.reduce((a, b) => (outside(a) > outside(b) ? a : b));
  return { background: paper.hex, regions: regions.filter((r) => r !== paper && r.area > r.background) };
}
const RGB = (hex: string) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));

export async function readMap(source: HTMLCanvasElement, mapBytes: Uint8Array<ArrayBuffer>) {
  const { width: w, height: h } = source;
  const original = pixels(source);
  const raw = await decodeCanvas(new Blob([mapBytes], { type: 'image/png' }));
  if (Math.abs((raw.width * h) / (raw.height * w) - 1) > 0.02) throw new Error('生成的分区图改变了画幅。');
  const image = canvas(w, h);
  image.getContext('2d')!.drawImage(raw, 0, 0, w, h);
  const map = pixels(image);
  return { image, map, ...resolveMap(map, original.data, original) };
}

export type Assignment = Plan[number] & { region: number };

export function mapLabels(
  map: Ink,
  outline: Uint8ClampedArray<ArrayBuffer>,
  background: string,
  keys: string[],
  original?: Ink,
) {
  const palette = [background, ...keys].map(RGB);
  const { width: w, height: h, data } = map;
  const labels = new Uint8Array(w * h);
  const queue = new Uint32Array(w * h);
  let end = 0,
    common = 0,
    union = 0;
  const raw = new Uint8Array(w * h);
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
    raw[i] = best;
  }
  const ink = original ? subjectPixels(original, { regions: raw }) : outline;
  if (!ink) throw new Error('无法核对原画和分区图中的背景。');
  for (let i = 0; i < raw.length; i++) {
    const visible = ink[i * 4 + 3] >= 128;
    if (visible || raw[i]) union++;
    if (visible && raw[i]) common++;
  }
  // Compare the actual outline before attempting any edge repair.
  if (!union || common / union < 0.8) throw new Error('分区图与原画的外轮廓不同。');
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
  if (missed > common / 100) throw new Error('分区图漏掉了原画的独立部件。');
  return { ink, labels, boxes: boxes.slice(1), missed, overlap: common / union };
}

// Never commit a paid plate which cannot be assigned. A visible swatch
// can disappear after its ambiguous contour pixels have been resolved.
export function resolveMap(map: Ink, ink: Uint8ClampedArray<ArrayBuffer>, original?: Ink) {
  const { background, regions } = readPalette(map, ink);
  const resolve = (items: Colour[]) =>
    mapLabels(
      map,
      ink,
      background,
      items.map((c) => c.hex),
      original,
    );
  let layout = resolve(regions);
  const visible = regions.filter((_, i) => layout.boxes[i].visible > 0);
  if (visible.length < 3) throw new Error('分区图缺少可独立绑定的脸部、躯干或其他部件。');
  if (visible.length !== regions.length) layout = resolve(visible);
  if (layout.boxes.some((b) => !b.visible)) throw new Error('分区图中有无法对应到原画的颜色。');
  return { background, regions: visible, ...layout };
}

type Piece = Omit<Layer, 'id'>;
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

export async function partition(
  source: HTMLCanvasElement,
  mapBytes: Uint8Array<ArrayBuffer>,
  parts: Assignment[],
  name: string,
) {
  const { width: w, height: h } = source;
  const { ink: matte, regions, labels, boxes } = await readMap(source, mapBytes);
  const keys = parts.map((p) => p.region);
  if (
    new Set(keys).size !== regions.length ||
    keys.length !== regions.length ||
    keys.some((c) => !regions[c - 1])
  )
    throw new Error('请给每个实测分区指定一个部件。');
  const order = [0, ...regions.map((_, k) => keys.indexOf(k + 1) + 1)];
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
    const texture = canvas(width, height);
    const context = texture.getContext('2d')!;
    const image = context.createImageData(width, height);
    const distance = new Int16Array(width * height).fill(-1),
      queue = new Uint32Array(width * height);
    let end = 0;
    const index = (p: number) => (top + Math.floor(p / width)) * w + left + (p % width);
    for (let j = 0; j < width * height; j++) {
      const p = index(j);
      if (labels[p] !== id) continue;
      image.data.set(matte.subarray(p * 4, p * 4 + 4), j * 4);
      if (matte[p * 4 + 3] === 255) {
        distance[j] = 0;
        queue[end++] = j;
      }
    }
    const firstHidden = end;
    // Continue pigment only behind a nearer opaque layer. The original
    // alpha and the untouched side of every contour stay fixed.
    for (let k = 0; k < end; k++) {
      const j = queue[k];
      if (distance[j] >= pad) break;
      for (const n of [j - 1, j + 1, j - width, j + width]) {
        if (distance[n] !== -1 || Math.abs((n % width) - (j % width)) > 1) continue;
        const p = index(n);
        if (order[labels[p]] <= i + 1 || matte[p * 4 + 3] !== 255) continue;
        image.data.copyWithin(n * 4, j * 4, j * 4 + 4);
        distance[n] = distance[j] + 1;
        queue[end++] = n;
      }
    }
    const hidden = queue.subarray(firstHidden, end).filter((p) => covered(index(p), w, labels, matte));
    extendInk(image, distance, hidden);
    context.putImageData(image, 0, 0);
    layers.push({ name: item.label, x: left, y: top, w: width, h: height, texture });
  }
  const work = await start(toPsd(w, h, layers, composite), name, 'psd', true);
  work.doc = edit(work.doc, {
    kind: 'group',
    changes: parts.map((item, i) => ({
      kind: 'bind',
      layer: 'p' + i,
      settings: { role: item.role },
    })),
  });
  return prepare(work);
}

// Use the largest inscribed point of a region, not a centroid that can
// fall outside a crescent or behind another part. Numbers are local to
// this map only; the editable layer IDs are minted at assembly.
export function numberedMap(plate: Awaited<ReturnType<typeof readMap>>) {
  const { map, image, regions, labels, boxes } = plate;
  const { width: w, height: h } = map;
  const distance = new Uint16Array(w * h);
  for (let i = 0; i < labels.length; i++) {
    const id = labels[i];
    if (!id) continue;
    const x = i % w;
    distance[i] =
      !x || i < w || labels[i - 1] !== id || labels[i - w] !== id
        ? 1
        : Math.min(distance[i - 1], distance[i - w]) + 1;
  }
  const centers = new Uint32Array(regions.length + 1);
  for (let i = labels.length - 1; i >= 0; i--) {
    const id = labels[i];
    if (!id) continue;
    const x = i % w;
    distance[i] =
      x === w - 1 || i >= w * (h - 1) || labels[i + 1] !== id || labels[i + w] !== id
        ? 1
        : Math.min(distance[i], distance[i + 1] + 1, distance[i + w] + 1);
    if (labels[centers[id]] !== id || distance[i] > distance[centers[id]]) centers[id] = i;
  }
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
