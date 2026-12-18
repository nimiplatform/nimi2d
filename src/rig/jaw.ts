import { canvas, pixels } from './artwork';
import type { Joint, Layer, Mesh } from './rig';

type Part = { layer: Layer; mesh: Mesh; joint: Joint; map: HTMLCanvasElement };
const mismatch = '露齿选区与原画脸部或下颌轮廓不符，请重新圈选嘴唇。';
export const jawDepth = (width: number) => Math.max(1, Math.round(width * 0.11));

// Anchor both corners. Below the lip a strip of skin absorbs the travel
// before it reaches the chin. Even at full opening it cannot fold over.
export function jawColumn(x: number, width: number, gap: number) {
  const offset = (i: number) => (i === 0 || i === width ? 0 : gap * Math.sin((Math.PI * i) / width));
  const left = offset(x),
    right = offset(x + 1);
  const travel = Math.max(left, right);
  return { left, right, reach: Math.ceil(travel), taper: Math.ceil(2 * travel) };
}

export function mouthSupport(face: Layer) {
  if (
    face.w !== face.texture.width ||
    face.h !== face.texture.height ||
    !Number.isInteger(face.x) ||
    !Number.isInteger(face.y)
  )
    throw new Error(mismatch);
  const base = pixels(face.texture);
  const owns = (x: number, y: number) => {
    const u = x - face.x,
      v = y - face.y;
    return u >= 0 && v >= 0 && u < face.w && v < face.h && base.data[4 * (u + face.w * v) + 3] === 255;
  };
  return { base, owns };
}

function band(part: Part) {
  const { layer } = part;
  if (
    ![layer.x, layer.y, layer.w, layer.h].every(Number.isInteger) ||
    layer.w !== layer.texture.width ||
    layer.h !== layer.texture.height ||
    (part.joint.width ?? 1) !== 1
  )
    throw new Error(mismatch);
  const { data, width, height } = pixels(layer.texture);
  const mesh: Mesh = { rest: [], uv: [], triangles: [] };
  const jaw = { rest: [] as number[], travel: [] as number[] };
  part.mesh = mesh;
  part.joint.jaw = jaw;
  function range(x: number) {
    let first = -1,
      end = -1;
    for (let y = 0; y < height; y++) {
      const alpha = data[(x + width * y) * 4 + 3];
      if (!alpha) continue;
      if (alpha !== 255 || (first !== -1 && end !== y)) throw new Error(mismatch);
      if (first === -1) first = y;
      end = y + 1;
    }
    if (first === -1) throw new Error(mismatch);
    return [layer.y + first, layer.y + end];
  }
  // Each column keeps its own step in the drawn edge. The facing
  // vertices on both pieces use identical motion at their shared edge.
  function column(x: number, rows: number[], top: number, left: number, right: number) {
    for (const [i, y] of rows.entries()) {
      const n = mesh.rest.length / 2;
      for (const k of [0, 1]) {
        mesh.rest.push(layer.x + x + k, y);
        mesh.uv.push((x + k) / width, (y - layer.y) / height);
        jaw.rest.push(part.joint.role === 'mouth' ? top : y);
        const fixed = part.joint.role === 'mouth' ? i === 0 : i === rows.length - 1;
        jaw.travel.push(fixed ? 0 : k ? right : left);
      }
      if (i) mesh.triangles.push(n - 2, n, n - 1, n - 1, n, n + 1);
    }
  }
  return { column, range };
}

// Bilinear filtering samples outside the last opaque texel of the jaw.
// Pad the display texture only. The mesh and authored alpha stay exact.
function pad(part: Part, face: Part) {
  const { x, y, w, h } = part.layer;
  const image = pixels(part.map);
  const skin = face.map.getContext('2d')!.getImageData(x - face.layer.x, y - face.layer.y, w, h);
  for (let u = 0; u < w; u++) {
    let edge = u;
    while (edge < w * h && !image.data[4 * edge + 3]) edge += w;
    for (let i = u; i < w * h; i += w) {
      if (image.data[4 * i + 3]) edge = i;
      else if (part.joint.role === 'lips') image.data.set(skin.data.subarray(4 * i, 4 * i + 4), 4 * i);
      else image.data.copyWithin(4 * i, 4 * edge, 4 * edge + 4);
    }
  }
  part.map = canvas(w, h);
  part.map.getContext('2d')!.putImageData(image, 0, 0);
}

// The stored flag selects the deformation, not its shape or ownership.
// Rebuild both from the actual alpha cuts, including on archive reopen.
export function articulateJaw(lips: Part, mouth: Part, face: Part) {
  const { x, w, y } = lips.layer;
  if (w < 6 || mouth.layer.x !== x || mouth.layer.w !== w || y !== mouth.layer.y) throw new Error(mismatch);
  const lower = band(lips),
    cavity = band(mouth),
    { owns } = mouthSupport(face.layer);
  const [start, end] = cavity.range(0),
    gap = end - start;
  if (gap !== jawDepth(w)) throw new Error(mismatch);
  // The skin strip may end higher beside a raised mouth corner. Derive
  // the start of its taper from the actual ink in each column.
  let previous: number | undefined;
  for (let i = 0; i < w; i++) {
    const [top, bottom] = lower.range(i),
      [a, b] = cavity.range(i);
    const { left, right, reach, taper } = jawColumn(i, w, gap);
    const shoulder = bottom - taper;
    if (
      a !== top ||
      b !== top + gap ||
      b > bottom ||
      shoulder - top < reach ||
      (previous !== undefined && Math.abs(top - previous) > 1)
    )
      throw new Error(mismatch);
    previous = top;
    for (let v = top; v < bottom; v++) if (!owns(x + i, v)) throw new Error(mismatch);
    cavity.column(i, [a, b], top, left, right);
    lower.column(i, [top, shoulder, bottom], top, left, right);
  }
  lips.joint.gain = mouth.joint.gain = face.joint.gain;
  pad(lips, face);
  pad(mouth, face);
}
