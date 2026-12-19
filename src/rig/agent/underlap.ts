import { canvas, pixels } from '../artwork';
import { makeRedraw } from '../redraw';
import { blinkTiming, eyeTimes, mouthReviewTime, poseMesh, sample, triangulate, type Redraw } from '../rig';
import { rasterize } from '../seam';
import type { Figure } from '../stage';

type Part = Figure['parts'][number];
export interface Underlap {
  base: string;
  covers: string[];
  pixels: number;
  ms: number;
  bounds: [number, number, number, number];
}

// Do not bridge a notch in a silhouette or take a fringe of antialiasing
// for solid paint. Only transparent interiors with pigment on all sides
// are candidates. Existing strokes, even translucent ones, stay intact.
const solid = 224;
export function enclosedGaps({ data, width: w, height: h }: ImageData) {
  const n = w * h;
  const mark = new Uint8Array(n),
    queue = new Uint32Array(n);
  let end = 0;
  function visit(i: number) {
    if (!mark[i] && data[4 * i + 3] < solid) {
      mark[i] = 1;
      queue[end++] = i;
    }
  }
  for (let i = 0; i < w; i++) {
    visit(i);
    visit(n - w + i);
  }
  for (let i = 0; i < n; i += w) {
    visit(i);
    visit(i + w - 1);
  }
  for (let j = 0; j < end; j++) {
    const i = queue[j];
    if (i % w) visit(i - 1);
    if (i % w !== w - 1) visit(i + 1);
    if (i >= w) visit(i - w);
    if (i < n - w) visit(i + w);
  }
  for (let i = 0; i < n; i++) mark[i] = Number(!mark[i] && data[i * 4 + 3] === 0);
  return mark;
}

function inspect(figure: Figure, part: Part, requested?: string[]) {
  const {
    parts,
    structure: { motion },
  } = figure;
  const face = part.joint.role === 'face';
  if (!face && part.joint.role !== 'body') return;
  const { layer, joint } = part;
  const upper = parts.slice(parts.indexOf(part) + 1);
  const allowed = face ? ['eye', 'white', 'lash', 'blink', 'mouth', 'lips'] : ['sleeve', 'arm'];
  const covers = upper.map((p) => allowed.includes(p.joint.role));
  if (!covers.some(Boolean)) return;
  const image = pixels(layer.texture);
  const { width, height } = image;
  const mask = enclosedGaps(image);
  if (!mask.some(Boolean)) return;

  // The draw index intentionally omits empty triangles. Restore the full
  // UV hull to trace holes at the very poses used by the drawing surface.
  const mesh = triangulate(layer, image.data, width, height, joint.width);
  const front = new Uint8Array(mask.length);
  const owner = new Uint8Array(mask.length);
  const exposed = new Uint16Array(mask.length);
  const inks = new Map<Part, ImageData>();
  const { closed, end, retimed } = blinkTiming(motion);
  const times = motion.closedAtRest || retimed
    ? [...eyeTimes(motion), mouthReviewTime(motion), 1460, 2200]
    : [0, mouthReviewTime(motion), 775, eyeTimes(motion)[1], closed, end, 1030, 1460, 2200];

  for (const ms of times) {
    const pose = sample(motion, ms);
    const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    let x = Infinity,
      y = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    for (let i = 0; i < xy.length; i += 2) {
      x = Math.min(x, xy[i]);
      y = Math.min(y, xy[i + 1]);
      right = Math.max(right, xy[i]);
      bottom = Math.max(bottom, xy[i + 1]);
    }
    const region = { x, y, w: right - x, h: bottom - y };
    front.fill(0);
    for (const [k, p] of upper.entries()) {
      const at = poseMesh(p.mesh, p.layer, p.joint, pose, motion.leftCorrection);
      if (at.every((v, i) => i % 2 === 0 || v < y) || at.every((v, i) => i % 2 === 0 || v > bottom)) continue;
      let ink = inks.get(p);
      if (!ink) {
        ink = pixels(p.map);
        inks.set(p, ink);
      }
      rasterize({ image: ink, mesh: p.mesh, xy: at }, region, width, height, (index) => {
        front[index] = k + 1;
      });
    }
    rasterize(
      { image, mesh, xy },
      region,
      width,
      height,
      (index, source) => {
        if (!mask[source]) return;
        const top = front[index];
        if (!top) exposed[source] ||= ms + 1;
        else if (covers[top - 1] && (face || !ms)) owner[source] ||= top;
      },
      0,
    );
  }
  // A moving eyelid can keep a line covered throughout the sample. Once
  // that occluder exposes the substrate, complete the ink beneath it too.
  const moving = new Set<number>();
  for (let i = 0; i < owner.length; i++) {
    const index = owner[i];
    if (index && exposed[i] && (!requested || requested.includes(upper[index - 1].layer.id)))
      moving.add(index);
  }
  const seen = new Set<string>();
  let count = 0,
    ms = Infinity,
    left = width,
    right = 0,
    top = height,
    bottom = 0;
  for (let i = 0; i < mask.length; i++) {
    mask[i] = Number(!!owner[i] && moving.has(owner[i]));
    if (!mask[i]) continue;
    seen.add(upper[owner[i] - 1].layer.id);
    count++;
    if (exposed[i]) ms = Math.min(ms, exposed[i] - 1);
    const x = i % width,
      y = Math.floor(i / width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + 1);
    bottom = Math.max(bottom, y + 1);
  }
  if (!count) return;
  const sx = layer.w / width,
    sy = layer.h / height;
  const result: Underlap = {
    base: layer.id,
    covers: [...seen],
    pixels: count,
    ms,
    bounds: [layer.x + left * sx, layer.y + top * sy, (right - left) * sx, (bottom - top) * sy],
  };
  return { result, image, mask };
}

export function inspectUnderlap(figure: Figure): Underlap[] {
  return figure.parts.flatMap((part) => inspect(figure, part)?.result ?? []);
}

// Interpolate opposite banks of the same original layer in both axes.
// Do not borrow colours from an eyelid, clothing or a newly filled pixel.
function continuePaint({ data, width, height }: ImageData, mask: Uint8Array) {
  function span(lines: number, length: number, lineStep: number, step: number, second: boolean) {
    for (let line = 0; line < lines; line++) {
      let last = -1;
      for (let offset = 0; offset < length; offset++) {
        const i = line * lineStep + offset * step;
        if (mask[i] || data[4 * i + 3] < solid) continue;
        if (last >= 0)
          for (let k = last + step; k < i; k += step) {
            if (!mask[k]) continue;
            const ratio = (k - last) / (i - last);
            for (let c = 0; c < 3; c++) {
              const v = data[4 * last + c] * (1 - ratio) + data[4 * i + c] * ratio;
              data[4 * k + c] = second ? (data[4 * k + c] + v) / 2 : v;
            }
            data[4 * k + 3] = 255;
          }
        last = i;
      }
    }
  }
  span(height, width, width, 1, false);
  span(width, height, 1, width, true);
}

export async function completeUnderlap(figure: Figure, base: string, covers: string[]): Promise<Redraw> {
  const part = figure.parts.find((p) => p.layer.id === base);
  const settings = figure.structure.bindings.get(base);
  if (!part || !settings || !covers.length || new Set(covers).size !== covers.length)
    throw new Error('请选择需要补画的底层和遮挡它的图层。');
  const patch = inspect(figure, part, covers);
  if (!patch || patch.result.covers.length !== covers.length)
    throw new Error('未找到这些图层在动作中露出的封闭缺口，请重新检查遮挡。');
  continuePaint(patch.image, patch.mask);
  const texture = canvas(patch.image.width, patch.image.height);
  texture.getContext('2d')!.putImageData(patch.image, 0, 0);
  return makeRedraw({ ...part.layer, texture }, part.layer, settings, true, true);
}
