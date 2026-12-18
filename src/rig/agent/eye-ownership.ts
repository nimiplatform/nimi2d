import { canvas, pixels } from '../artwork';
import type { Active } from '../project';
import { classify, type Layer } from '../rig';

type Piece = Omit<Layer, 'id'>;
const outside = '无法分清眼睛与遮挡物或背景。请把眼孔与虹膜框收回到可见的脸部。';
const line = '无法分清瞳孔与眼睑。请框住完整睁眼；原画闭眼时请单独补绘睁眼。';

// Test the ink itself, not its bounding box. A sloping eyelid can trace a
// wide band through neighbouring skin, yet only its leading edge is dark.
function hasPupil({ width, height, data }: ImageData) {
  const value = (i: number) => data[i] + 2 * data[i + 1] + data[i + 2];
  let low = Infinity,
    high = -Infinity;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    low = Math.min(low, value(i));
    high = Math.max(high, value(i));
  }
  let previous = false;
  for (let x = 0; x < width; x++) {
    let edge = true,
      depth = false;
    for (let y = 0; y < height; y++) {
      const i = 4 * (y * width + x);
      if (data[i + 3] < 128) continue;
      if (!edge && value(i) <= (low + high) / 2) {
        if (previous) return true;
        depth = true;
        break;
      }
      edge = false;
    }
    previous = depth;
  }
  return false;
}

/** Check one extracted eye before it can change the face underneath. */
export function assertEyeOwnership(work: Active, layers: readonly Piece[]): void {
  const white = layers.find((p) => classify(p.name) === 'white');
  const iris = layers.find((p) => classify(p.name) === 'iris');
  const { parts } = work.figure;
  const index = parts.findIndex((p) => p.joint.role === 'face');
  const face = parts[index];
  const original = work.original.page.layers.find((p) => p.id === face?.layer.id);
  if (!white || !iris || !face || !original) throw new Error(outside);
  const { x, y, w, h } = white;
  const crop = canvas(w, h),
    ctx = crop.getContext('2d')!;
  const draw = (part: Layer, map: HTMLCanvasElement) => {
    ctx.drawImage(map, part.x - x, part.y - y, part.w, part.h);
  };
  draw(original, original.texture);
  const prior = pixels(crop).data;
  ctx.clearRect(0, 0, w, h);
  draw(face.layer, face.map);
  const current = pixels(crop).data;
  ctx.clearRect(0, 0, w, h);
  const dir = iris.name.startsWith('eye_L_') ? 1 : -1;
  for (const { layer, map, joint } of parts.slice(index + 1)) {
    // A correction sees its own previously selected eye above the face.
    if (joint.dir === dir && ['white', 'eye', 'iris', 'light', 'lash', 'blink'].includes(joint.role))
      continue;
    draw(layer, map);
  }
  const front = pixels(crop).data;
  function check(part: Piece) {
    const image = pixels(part.texture);
    let visible = 0,
      total = 0;
    for (let v = 0; v < part.h; v++)
      for (let u = 0; u < part.w; u++) {
        const alpha = image.data[4 * (v * part.w + u) + 3];
        if (!alpha) continue;
        const col = part.x + u - x,
          row = part.y + v - y;
        if (col < 0 || row < 0 || col >= w || row >= h) throw new Error(outside);
        const j = 4 * (row * w + col) + 3;
        const support = Math.min(prior[j], current[j]) * (1 - front[j] / 255);
        // Allow feathering and clipped corners on the opening. Solid iris
        // pigment must never be borrowed from outside the face.
        if (part === iris && alpha >= 128 && !support) throw new Error(outside);
        visible += alpha * support;
        total += alpha;
      }
    if (visible * 2 <= total * 255) throw new Error(outside);
    return image;
  }
  check(white);
  if (!hasPupil(check(iris))) throw new Error(line);
}
