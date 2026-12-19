import { canvas, checkExtent, pixels } from './artwork';
import { extendInk } from './occlusion';
import type { Layer, Mesh } from './rig';
import type { Figure } from './stage';

type Part = Figure['parts'][number];

// Keep the resting mesh and paint exactly as drawn. Each column of the
// visible opening provides its own vertical range. The lid edges stay
// fixed, and the peak stays below a quarter-span so vertices cannot pass
// each other. A sliding pupil needs the range at both ends of its path.
export function verticalReach({ layer, joint, mesh }: Part) {
  const gain = Math.min(1, joint.gain ?? 1);
  if (!gain) return;
  const { width, height, data } = pixels(layer.texture);
  const top = new Int32Array(width).fill(height), bottom = new Int32Array(width);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[4 * (y * width + x) + 3] < 128) continue;
    top[x] = Math.min(top[x], y);
    bottom[x] = y + 1;
  }
  const reach = (x: number, y: number) => {
    const col = Math.min(width - 1, Math.max(0, Math.floor((x - layer.x) * width / layer.w)));
    const span = bottom[col] - top[col];
    if (span <= 0) return 0;
    const v = ((y - layer.y) * height / layer.h - top[col]) / span;
    if (v <= 0 || v >= 1) return 0;
    return 0.24 * gain * 4 * v * (1 - v) * span * layer.h / height;
  };
  const { pupil } = joint;
  const result = new Float32Array(mesh.rest.length);
  for (let i = pupil?.start ?? 0; i < result.length; i += 2) {
    const x = mesh.rest[i], y = mesh.rest[i + 1];
    result[i] = reach(x, y);
    result[i + 1] = pupil
      ? reach(x + pupil.travel[i - pupil.start], y + pupil.travel[i - pupil.start + 1])
      : result[i];
  }
  if (result.some(v => v > 0)) return result;
}

// Keep the backing and sliding paint in the same GLB draw call. The
// transparent gutter separates their texture samples at the eyelids.
export function lensPaint(
  layer: Layer,
  backing: HTMLCanvasElement | undefined,
  children: Part[],
  sliding: boolean,
  inferred = false,
) {
  const { width, height } = layer.texture;
  const offset = sliding ? height + 4 : 0;
  checkExtent(width, height + offset);
  const lens = canvas(width, height + offset);
  const g = lens.getContext('2d')!;
  if (backing) g.drawImage(backing, 0, 0);
  if (!sliding && backing) g.globalCompositeOperation = 'source-atop';
  if (offset) g.translate(0, offset);
  g.scale(width / layer.w, height / layer.h);
  for (const child of children) {
    const { x, y, w, h } = child.layer;
    g.drawImage(child.map, x - layer.x, y - layer.y, w, h);
  }
  if (sliding || !backing) {
    g.resetTransform();
    if (offset) {
      g.beginPath();
      g.rect(0, offset, width, height);
      g.clip();
    }
    g.globalCompositeOperation = 'destination-in';
    g.drawImage(layer.texture, 0, offset);
  }
  if (offset && inferred && backing) {
    const image = g.getImageData(0, 0, width, height);
    shadeUnderIris(image, g.getImageData(0, offset, width, height).data);
    g.putImageData(image, 0, 0);
  }
  return lens;
}

// A single-image cut uses an exposed light sample under the pupil.
// Continue the nearby shading under that opaque ink so its old silhouette
// does not become a bright patch. Never retouch hand-painted backings.
export function shadeUnderIris(image: ImageData, iris: Uint8ClampedArray) {
  const { data, width: w, height: h } = image;
  const distance = new Int16Array(w * h).fill(-1);
  const queue = new Uint32Array(w * h);
  let end = 0;
  for (let i = 0; i < distance.length; i++) {
    if (data[i * 4 + 3] !== 255 || iris[i * 4 + 3]) continue;
    distance[i] = 0;
    queue[end++] = i;
  }
  const start = end;
  for (let i = 0; i < end; i++) {
    const p = queue[i];
    for (const q of [p - w, p + w, p - 1, p + 1]) {
      if (distance[q] !== -1 || Math.abs((p % w) - (q % w)) > 1) continue;
      if (iris[q * 4 + 3] !== 255 || data[q * 4 + 3] !== 255) continue;
      distance[q] = distance[p] + 1;
      queue[end++] = q;
    }
  }
  const hidden = queue.subarray(start, end);
  const shade = data.slice();
  extendInk({ width: w, data: shade }, distance, hidden);
  for (const p of hidden) {
    for (let c = p * 4; c < p * 4 + 3; c++) data[c] = (data[c] + shade[c]) / 2;
  }
}

// A pupil touching the corner has no white pixels to stretch behind it.
// Move its ink and reflection together over the actual painted sclera.
// Preserve the author's white mesh and derive only the moving insert.
export function bindPupil({ map, layer, mesh, joint }: Part) {
  const { width: w, height: h } = layer.texture;
  const offset = map.height - h;
  const { data } = pixels(map);
  const top = new Int32Array(w).fill(h);
  const bottom = new Int32Array(w);
  let n = 0, sumX = 0, sumY = 0, xx = 0, xy = 0;
  let ink = 0, center = 0, left = w, right = 0;
  let x0 = w, y0 = h, x1 = 0, y1 = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const pixel = 4 * (y * w + x) + 3;
    const alpha = data[pixel + 4 * offset * w];
    if (alpha) {
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
    }
    if (data[pixel] < 128) continue;
    top[x] = Math.min(top[x], y);
    bottom[x] = Math.max(bottom[x], y + 1);
    left = Math.min(left, x);
    right = Math.max(right, x + 1);
    n++;
    sumX += x;
    sumY += y;
    xx += x * x;
    xy += x * y;
    ink += alpha;
    center += (x + 0.5) * alpha;
  }
  const variance = n * xx - sumX * sumX;
  if (!ink || !variance) return;
  const dx = ((left + right) / 2 - center / ink) * Math.min(1, joint.gain ?? 1);
  if (!dx) return;
  const dy = dx * (n * xy - sumX * sumY) / variance;

  const next: Mesh = {
    rest: mesh.rest.slice(),
    uv: mesh.uv.map((value, k) => k % 2 ? (value * h) / map.height : value),
    triangles: mesh.triangles.slice(),
  };
  // Shared columns keep the displacement monotone as the iris moves
  // along the slant of the eye. Clip it at the target lid in each column.
  const cols = Math.min(x1 - x0, 32), rows = Math.min(y1 - y0, 16);
  const travel = new Float32Array((cols + 1) * (rows + 1) * 2);
  let k = 0;
  for (let i = 0; i <= cols; i++) {
    const x = x0 + ((x1 - x0) * i) / cols;
    const to = Math.max(left, Math.min(right, x + dx));
    const column = Math.min(right - 1, Math.floor(to));
    for (let j = 0; j <= rows; j++) {
      const y = y0 + ((y1 - y0) * j) / rows;
      const v = next.rest.length / 2;
      next.rest.push(layer.x + layer.w * (x / w), layer.y + layer.h * (y / h));
      next.uv.push(x / w, (y + offset) / map.height);
      const clipped = Math.max(top[column], Math.min(bottom[column], y + dy));
      travel[k++] = (to - x) * layer.w / w;
      travel[k++] = (clipped - y) * layer.h / h;
      if (i && j) {
        const a = v - rows - 1;
        next.triangles.push(a - 1, a, v - 1, a, v, v - 1);
      }
    }
  }
  return { mesh: next, pupil: { start: mesh.rest.length, travel } };
}
