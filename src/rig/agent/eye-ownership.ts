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

// Never extend the face into a hole. Colour can travel under a feathered
// edge to reach an interior pixel, but the edge itself stays as drawn.
export function protectFaceFill(level: Int32Array, ink: Uint8ClampedArray) {
  const rgba = new Uint32Array(ink.buffer, ink.byteOffset, level.length);
  const edge = new Map<number, number>();
  for (let i = 0; i < level.length; i++) {
    if (level[i] >= 0) continue;
    const alpha = ink[4 * i + 3];
    if (!alpha) level[i] = 0;
    else if (alpha !== 255) edge.set(i, rgba[i]);
  }
  return () => {
    for (const [i, pixel] of edge) rgba[i] = pixel;
  };
}

/** Check the complete cut before narrowing any paint to the face. */
export function assertEyeOwnership(work: Active, layers: readonly Piece[]): Piece[] {
  const white = layers.find((p) => classify(p.name) === 'white');
  const iris = layers.find((p) => classify(p.name) === 'iris');
  const { parts } = work.figure;
  const index = parts.findIndex((p) => p.joint.role === 'face');
  const face = parts[index];
  const original = work.original.page.layers.find((p) => p.id === face?.layer.id);
  if (!white || !iris || !face || !original) throw new Error(outside);
  const x = Math.min(...layers.map((p) => p.x)),
    y = Math.min(...layers.map((p) => p.y)),
    w = Math.max(...layers.map((p) => p.x + p.w)) - x,
    h = Math.max(...layers.map((p) => p.y + p.h)) - y;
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
  const aperture = pixels(white.texture),
    pupil = pixels(iris.texture);
  function sample(part: Piece, u: number, v: number) {
    u -= part.x;
    v -= part.y;
    return u < 0 || v < 0 || u >= part.w || v >= part.h ? -1 : 4 * (u + v * part.w);
  }
  const check = (part: Piece) => {
    const image = part === white ? aperture : part === iris ? pupil : pixels(part.texture);
    const pigment = part === iris || classify(part.name) === 'light';
    let visible = 0,
      total = 0,
      clipped = false,
      donor = -1;
    const lightness = (i: number) => image.data[i] + 2 * image.data[i + 1] + image.data[i + 2];
    for (let v = 0; v < part.h; v++)
      for (let u = 0; u < part.w; u++) {
        const i = 4 * (v * part.w + u);
        const alpha = image.data[i + 3];
        if (!alpha) continue;
        const a = part.x + u,
          b = part.y + v;
        const j = 4 * ((b - y) * w + a - x) + 3;
        const support = front[j] ? 0 : Math.min(prior[j], current[j]);
        visible += alpha * support;
        total += alpha;
        if (pigment) {
          const at = sample(white, a, b);
          if (at < 0 || !aperture.data[at + 3] || !support) throw new Error(outside);
          continue;
        }
        if (alpha > support) {
          image.data[i + 3] = support;
          clipped = true;
        }
        if (part !== white || support !== 255 || alpha !== 255) continue;
        const k = sample(iris, a, b);
        if ((k < 0 || !pupil.data[k + 3]) && (donor < 0 || lightness(i) > lightness(donor))) donor = i;
      }
    if (visible * 2 <= total * 255) throw new Error(outside);
    if (!clipped) return part;
    if (part === white) {
      // A formerly brightest sample can be outside the clipped opening.
      // Rebuild only the covered backing from this eye's remaining white.
      if (donor < 0) throw new Error(outside);
      for (let i = 0; i < pupil.width * pupil.height; i++) {
        if (pupil.data[4 * i + 3] !== 255) continue;
        const k = sample(white, iris.x + (i % iris.w), iris.y + Math.floor(i / iris.w));
        if (k >= 0) image.data.copyWithin(k, donor, donor + 3);
      }
    }
    const texture = canvas(image.width, image.height);
    texture.getContext('2d')!.putImageData(image, 0, 0);
    return { ...part, texture };
  };
  const result = layers.map(check);
  if (!hasPupil(pupil)) throw new Error(line);
  return result;
}
