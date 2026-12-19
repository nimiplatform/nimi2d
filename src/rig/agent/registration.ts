import { canvas, pixels } from '../artwork';
import { subjectPixels } from '../foreground';
import { restPose, poseMesh } from '../rig';
import { rasterize } from '../seam';
import type { Figure } from '../stage';
import { comparePixels } from '../visibility';

export type Placement = { x: number; y: number; width: number; height: number };
export function dimensions(source: Pick<HTMLCanvasElement, 'width' | 'height'>) {
  const scale = Math.min(1, 1536 / Math.max(source.width, source.height));
  return { w: Math.round(source.width * scale), h: Math.round(source.height * scale) };
}

type Ink = Pick<ImageData, 'width' | 'height' | 'data'>;

function size(w: number, h: number) {
  const scale = Math.min(1, 1152 / Math.max(w, h));
  return { width: Math.round(w * scale), height: Math.round(h * scale) };
}

function composite({ page, parts, structure }: Figure): Ink {
  const { width, height } = size(page.w, page.h);
  const data = new Uint8ClampedArray(width * height * 4);
  for (const { joint, mesh, layer, map } of parts) {
    if (joint.role === 'blink' || joint.role === 'mouth') continue;
    const xy = poseMesh(mesh, layer, joint, restPose(structure.motion), structure.motion.leftCorrection);
    const image = pixels(map);
    rasterize(
      { xy, mesh, image },
      { x: 0, y: 0, w: page.w, h: page.h },
      width,
      height,
      (p, q) => {
        for (let c = 0; c < 4; c++) data[4 * p + c] = image.data[4 * q + c];
      },
      128,
    );
  }
  return { width, height, data };
}

// Moments estimate translation and scale without relying on extrema such
// as stray ink, a single fingertip or a loose strand of hair.
function shape({ width, height, data }: Ink) {
  const points: number[] = [];
  let x = 0,
    y = 0,
    xx = 0,
    yy = 0;
  let left = width,
    top = height,
    right = 0,
    bottom = 0;
  for (let p = 0; p < data.length / 4; p++) {
    if (data[p * 4 + 3] < 128) continue;
    const u = (p % width) + 0.5,
      v = Math.floor(p / width) + 0.5;
    left = Math.min(left, u);
    right = Math.max(right, u);
    top = Math.min(top, v);
    bottom = Math.max(bottom, v);
    points.push(p);
    x += u;
    y += v;
    xx += u * u;
    yy += v * v;
  }
  const n = points.length;
  if (!n) return;
  x /= n;
  y /= n;
  const dx = Math.sqrt(xx / n - x * x),
    dy = Math.sqrt(yy / n - y * y);
  if (!(dx > 0 && dy > 0)) return;
  return {
    points,
    n,
    x,
    y,
    dx,
    dy,
    horizontal: { mid: (left + right) / 2, length: right - left + 1 },
    vertical: { mid: (top + bottom) / 2, length: bottom - top + 1 },
  };
}

export function recommendPlacement(source: HTMLCanvasElement, guide: Figure): Placement | undefined {
  const target = dimensions(source);
  const { width, height } = size(target.w, target.h);
  if (!width || !height) return;
  const plate = source.width === width && source.height === height ? source : canvas(width, height);
  if (plate !== source) plate.getContext('2d')!.drawImage(source, 0, 0, width, height);
  const data = subjectPixels(pixels(plate));
  if (!data) return;
  const ink = composite(guide);
  const a = shape({ data, width, height }),
    b = shape(ink);
  if (!a || !b) return;

  // Search around the mapped centre of mass. Bilinear sampling keeps the
  // score continuous between pixels. Count off-canvas ink against the fit.
  const similarity = (i: number, x: number, y: number) => {
    if (x < 0 || y < 0 || x >= ink.width || y >= ink.height) return 0;
    const j = (y * ink.width + x) * 4;
    if (ink.data[j + 3] < 128) return 0;
    const error = Math.max(
      Math.abs(data[i] - ink.data[j]),
      Math.abs(data[i + 1] - ink.data[j + 1]),
      Math.abs(data[i + 2] - ink.data[j + 2]),
    );
    return 1 - error / 255;
  };
  const samples = Math.min(a.n, 20000);
  const score = (box: Placement, mirror = false) => {
    const sx = box.width / ink.width,
      sy = box.height / ink.height;
    let common = 0;
    for (let k = 0; k < samples; k++) {
      const p = a.points[Math.floor(((k + 0.5) * a.n) / samples)];
      const x = b.x - 0.5 + ((p % width) + 0.5 - box.x) / (mirror ? -sx : sx);
      const y = b.y - 0.5 + (Math.floor(p / width) + 0.5 - box.y) / sy;
      const u = Math.floor(x),
        v = Math.floor(y),
        fx = x - u,
        fy = y - v;
      const i = 4 * p;
      common +=
        (1 - fy) * ((1 - fx) * similarity(i, u, v) + fx * similarity(i, u + 1, v)) +
        fy * ((1 - fx) * similarity(i, u, v + 1) + fx * similarity(i, u + 1, v + 1));
    }
    return (2 * common * a.n) / (samples * (a.n + b.n * sx * sy));
  };
  const fit = (start: Placement, uniform: boolean) => {
    let box = start,
      value = score(start);
    const tryBox = (next: Placement) => {
      const nextValue = score(next);
      if (nextValue > value) {
        box = next;
        value = nextValue;
      }
    };
    for (let step = 1 / 16; step >= 1 / 2048; step /= 2) {
      for (const delta of [-step, step]) {
        tryBox({ ...box, x: box.x + delta * width });
        tryBox({ ...box, y: box.y + delta * height });
        const w = box.width * (1 + delta),
          h = box.height * (1 + delta);
        if (uniform) tryBox({ ...box, width: w, height: h });
        else {
          tryBox({ ...box, width: w });
          tryBox({ ...box, height: h });
        }
      }
    }
    return { box, value };
  };

  const ratio = ((guide.page.w / guide.page.h) * width * target.h) / (height * target.w);
  const h = Math.sqrt((a.n * ink.width * ink.height) / (b.n * ratio));
  const uniform = fit({ x: a.x, y: a.y, width: h * ratio, height: h }, true);
  const axes = fit(
    { x: a.x, y: a.y, width: (ink.width * a.dx) / b.dx, height: (ink.height * a.dy) / b.dy },
    false,
  );
  // Prefer the original proportions. Require a measurable gain in visible
  // agreement before suggesting a stretch, and never suggest reflection.
  const distortion = Math.abs(Math.log(axes.box.width / axes.box.height / ratio));
  let best = axes.value > uniform.value + 0.01 + 0.05 * distortion ? axes : uniform;
  // Near-equal scores favour aligned outer edges and the original framing.
  // Shaded regions inside the tracing can pull a pure colour fit off centre.
  const fitWidth = (ink.width * a.horizontal.length) / b.horizontal.length;
  const fitHeight = (ink.height * a.vertical.length) / b.vertical.length;
  const byHeight = a.vertical.length > a.horizontal.length;
  const edges = (w: number, h: number) => ({
    x: a.horizontal.mid + ((b.x - b.horizontal.mid) * w) / ink.width,
    y: a.vertical.mid + ((b.y - b.vertical.mid) * h) / ink.height,
    width: w,
    height: h,
  });
  const candidates = [
    edges(
      best === axes || !byHeight ? fitWidth : fitHeight * ratio,
      best === axes || byHeight ? fitHeight : fitWidth / ratio,
    ),
  ];
  if (Math.abs(width / height / ratio - 1) < 0.001) {
    candidates.push(edges(width, height), {
      x: (b.x * width) / ink.width,
      y: (b.y * height) / ink.height,
      width,
      height,
    });
  }
  const floor = best.value - 0.005;
  for (const box of candidates) {
    const value = score(box);
    if (value >= floor) best = { box, value };
  }
  const flipped = { ...best.box, x: best.box.x + ((ink.width - 2 * b.x) * best.box.width) / ink.width };
  if (score(flipped, true) > best.value + 0.01) return;
  const sx = best.box.width / ink.width,
    sy = best.box.height / ink.height;
  const x = best.box.x - b.x * sx,
    y = best.box.y - b.y * sy;
  const aligned = new Uint8ClampedArray(data.length);
  for (let p = 0; p < width * height; p++) {
    const u = Math.floor(((p % width) + 0.5 - x) / sx);
    const v = Math.floor((Math.floor(p / width) + 0.5 - y) / sy);
    if (u < 0 || v < 0 || u >= ink.width || v >= ink.height) continue;
    const q = v * ink.width + u;
    for (let c = 0; c < 4; c++) aligned[4 * p + c] = ink.data[4 * q + c];
  }
  const head = guide.parts.find((p) => p.joint.role === 'face')?.layer;
  const dx = best.box.width / guide.page.w,
    dy = best.box.height / guide.page.h;
  const face = head && { x: x + head.x * dx, y: y + head.y * dy, w: head.w * dx, h: head.h * dy };
  if (comparePixels({ data, width, height }, { data: aligned, width, height }, face).length) return;
  const box = {
    x: Math.round((x * target.w) / width),
    y: Math.round((y * target.h) / height),
    width: Math.round((best.box.width * target.w) / width),
    height: Math.round((best.box.height * target.h) / height),
  };
  if (box.width > 0 && box.height > 0 && Math.max(box.width, box.height) <= 4096) return box;
}
