import { cutLabels, CutIssue } from '../cut';
import { paperDistance, tolerance } from '../foreground';
import type { Point } from '../rig';

type Source = Pick<ImageData, 'width' | 'height' | 'data'>;
export type ReferenceSelection = { region: number; polygon: number[]; surface?: boolean };

export class NoRecoverableInk extends CutIssue {
  constructor(readonly inspected: { visible: number; unchanged: number; otherRegion: number; gaps: number }) {
    const { visible, unchanged, otherRegion, gaps } = inspected;
    super(
      unchanged === visible
        ? '这片选区的 ' + visible + ' 个可见像素都已在目标分区，与原画一致。没有需要补回的笔触。'
        : '选区内没有能确认归属的原笔触。' +
            visible +
            ' 个可见像素中，' +
            unchanged +
            ' 个已在目标分区且与原画一致，' +
            otherRegion +
            ' 个归其他分区，' +
            gaps +
            ' 个可检查的缺口像素均未通过归属检查。',
    );
  }
}

function selectedPixels(source: Source, polygon: number[]) {
  const { width: w, height: h } = source;
  if (
    polygon.length < 6 ||
    polygon.length > 96 ||
    polygon.length % 2 ||
    polygon.some((v, i) => !Number.isInteger(v) || v < 0 || v > (i % 2 ? h : w))
  )
    throw new Error('请在原画内给出 3 至 48 个完整的像素坐标。');
  const points: Point[] = [];
  for (let i = 0; i < polygon.length; i += 2) points.push([polygon[i], polygon[i + 1]]);
  const [x, y] = points[0];
  if (points.at(-1)![0] === x && points.at(-1)![1] === y) points.pop();
  const cross = (a: Point, b: Point, c: Point) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  for (const [i, a] of points.entries()) {
    const b = points[(i + 1) % points.length];
    if (a[0] === b[0] && a[1] === b[1]) throw new Error('请去掉重复的选区顶点。');
    for (let j = i + 2; j < points.length; j++) {
      if (!i && j === points.length - 1) continue;
      const c = points[j],
        d = points[(j + 1) % points.length];
      if (
        [0, 1].some(
          (k) => Math.max(a[k], b[k]) < Math.min(c[k], d[k]) || Math.max(c[k], d[k]) < Math.min(a[k], b[k]),
        )
      )
        continue;
      if (cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0)
        throw new Error('框选边界不能交叉。');
    }
  }
  return cutLabels(source, { x: 0, y: 0, w, h }, points).labels;
}

// A gap must lie between two intact banks of the selected material.
// Never cross an unselected empty pixel to reach a more distant bank.
function crossings(
  source: Source,
  eligible: Uint8Array,
  labels: Uint8Array,
  ink: Uint8ClampedArray,
  region: number,
) {
  const { width, data } = source;
  const n = labels.length;
  const adjacent = (p: number, q: number) => q >= 0 && q < n && Math.abs((p % width) - (q % width)) <= 1;
  const directions = [1, width, width - 1, width + 1];
  const axes = new Int8Array(n);
  for (let p = 0; p < n; p++) {
    if (!eligible[p]) continue;
    for (const step of directions) {
      const left = p - step;
      if (!adjacent(p, left) || eligible[left]) continue;
      let right = p + step;
      while (adjacent(right - step, right) && eligible[right]) right += step;
      if (!adjacent(right - step, right)) continue;
      const a = labels[left],
        b = labels[right];
      const other = (a && a !== region) || (b && b !== region);
      if (
        !other &&
        (a !== region ||
          b !== region ||
          ink[4 * left + 3] !== 255 ||
          ink[4 * right + 3] !== 255 ||
          data[4 * left + 3] !== 255 ||
          data[4 * right + 3] !== 255)
      )
        continue;
      for (let k = p; k < right; k += step) {
        if (other) axes[k] = -1;
        else if (axes[k] >= 0) axes[k]++;
      }
    }
  }
  // A narrow tip can lose a crossing at the silhouette. Keep it beside
  // a supported pixel, without growing a bridge along a single diagonal.
  const supported = (p: number, q: number) => adjacent(p, q) && axes[q] > 1;
  for (let p = 0; p < n; p++) {
    if (!eligible[p]) continue;
    eligible[p] = Number(
      axes[p] > 1 || (axes[p] === 1 && directions.some((d) => supported(p, p - d) || supported(p, p + d))),
    );
  }
  return eligible;
}

// The caller supplies one already registered first partition. This is a
// proposal only. An empty slit between two parts can be intentional.
export function referencePaint(
  source: Source,
  labels: Uint8Array,
  ink: Uint8ClampedArray,
  selection: ReferenceSelection,
  reserved?: Uint8Array,
) {
  const { width: w, height: h, data } = source;
  const { region, polygon } = selection;
  if (
    w < 3 ||
    h < 3 ||
    labels.length !== w * h ||
    data.length !== 4 * w * h ||
    ink.length !== data.length ||
    (reserved && reserved.length !== labels.length)
  )
    throw new Error('原画和分区的尺寸不一致。');
  if (!Number.isInteger(region) || region < 1 || region > 16 || !labels.includes(region))
    throw new Error('请选择当前分区中的一个部件。');
  const selected = selectedPixels(source, polygon);
  const paper = !selection.surface && paperDistance(source, labels);
  const levels = Math.ceil(256 / tolerance);
  const paint = new Uint32Array(levels ** 3),
    background = new Uint32Array(paint.length);
  const cell = (i: number) =>
    Math.floor(data[i] / tolerance) +
    levels * (Math.floor(data[i + 1] / tolerance) + levels * Math.floor(data[i + 2] / tolerance));
  let inside = 0,
    outside = 0,
    transparent = false;
  const inspected = { visible: 0, unchanged: 0, otherRegion: 0, gaps: 0 };
  for (let p = 0; p < labels.length; p++) {
    const i = 4 * p,
      alpha = ink[i + 3],
      target = labels[p] === region;
    // A detached stroke has its own explicit ownership decision. A patch
    // cannot claim it or use it to bridge unrelated pieces.
    const chosen = selected[p] === 2 && !reserved?.[p];
    if (selected[p] === 2) {
      inspected.visible++;
      if (target && rgba(data, p) === rgba(ink, p)) inspected.unchanged++;
      else if (!target && labels[p]) inspected.otherRegion++;
      else if (chosen && data[i + 3] === 255 && alpha < 255) inspected.gaps++;
    }
    selected[p] = 0;
    if (data[i + 3] !== 255) {
      transparent ||= data[i + 3] === 0;
      continue;
    }
    if (target && alpha === 255) {
      if (selection.surface) continue;
      paint[cell(i)]++;
      inside++;
    } else if (chosen && alpha < 255 && (target || !labels[p])) {
      selected[p] = 1;
    } else if (!selection.surface && !labels[p] && !alpha) {
      background[cell(i)]++;
      outside++;
    }
  }
  // A single plausible fleck on a strip of backdrop cannot borrow the
  // banks on either side of that strip. Check the entire crossing.
  // A visually confirmed facial stroke can have the colour of the paper.
  // The explicit surface preview still needs the same crossings and alpha.
  if (!selection.surface)
    for (let p = 0; p < selected.length; p++) {
      if (!selected[p]) continue;
      const k = cell(4 * p);
      // Compare colour frequencies, not a hard-coded skin or paper palette.
      // The missing pixels never supply their own positive evidence.
      const material = outside ? paint[k] * outside > background[k] * inside : transparent && paint[k] > 0;
      if ((paper && paper(p) <= 1) || !material) selected[p] = 0;
    }
  const mask = crossings(source, selected, labels, ink, region);
  let x = w,
    y = h,
    right = 0,
    bottom = 0,
    pixels = 0;
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    pixels++;
    const u = p % w,
      v = Math.floor(p / w);
    x = Math.min(x, u);
    y = Math.min(y, v);
    right = Math.max(right, u + 1);
    bottom = Math.max(bottom, v + 1);
  }
  if (!pixels) throw new NoRecoverableInk(inspected);
  const bounds: [number, number, number, number] = [x, y, right - x, bottom - y];
  // Keep only the proposed changes, rather than retaining two entire images.
  const original = new Uint32Array(4 * pixels);
  for (let p = 0, i = 0; p < mask.length; p++)
    if (mask[p]) {
      original[i++] = p;
      original[i++] = labels[p];
      original[i++] = rgba(data, p);
      original[i++] = rgba(ink, p);
    }
  return { region, pixels, bounds, mask, original: { width: w, region, data: original } };
}

function rgba(ink: Uint8ClampedArray, p: number) {
  const i = 4 * p;
  return (ink[i] | (ink[i + 1] << 8) | (ink[i + 2] << 16) | (ink[i + 3] << 24)) >>> 0;
}

export function applyReferencePaint(
  source: Source,
  labels: Uint8Array,
  ink: Uint8ClampedArray,
  review: ReturnType<typeof referencePaint>,
) {
  const { mask, region, original } = review;
  if (
    original.width !== source.width ||
    labels.length !== mask.length ||
    source.width * source.height !== labels.length ||
    source.data.length !== ink.length ||
    ink.length !== 4 * labels.length
  )
    throw new Error('原画和分区的尺寸不一致。');
  let index = 0;
  const stale = '分区已改变，请重新查看局部修补。';
  if (region !== original.region || original.data.length !== 4 * review.pixels) throw new Error(stale);
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    if (
      mask[p] !== 1 ||
      (labels[p] && labels[p] !== region) ||
      p !== original.data[index++] ||
      labels[p] !== original.data[index++] ||
      rgba(source.data, p) !== original.data[index++] ||
      rgba(ink, p) !== original.data[index++]
    )
      throw new Error(stale);
  }
  if (!index || index !== original.data.length) throw new Error(stale);
  for (let i = 0; i < index; i += 4) {
    const p = original.data[i];
    labels[p] = region;
    ink.set(source.data.subarray(4 * p, 4 * p + 4), 4 * p);
  }
}
