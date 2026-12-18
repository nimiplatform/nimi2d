import { checkExtent, pixels } from './artwork';
import { gridStep, restU, type Layer, type Mesh } from './rig';
import { paintedTriangles } from './seam';

const invalid = '原图层的绑定网格不规则，无法保持原动作扩展笔触。';
const tooLarge = '补笔范围过大，超出单层网格上限。请缩小范围。';
const mismatch = '补笔图层的尺寸或位置与原贴图不匹配。';
const equal = (a: number, b: number) => Math.abs(a - b) < 1e-6;

function texel(n: number) {
  const i = Math.round(n);
  if (!equal(n, i)) throw new Error(mismatch);
  return i;
}

// A previous brush may have stopped midway through a cell. Keep those
// cuts on the same lattice without regenerating a mesh for each stroke.
function ticks(start: number, end: number, size: number, step: number, history: number[][]) {
  const edges = new Set([0, size, start, end]);
  for (let p = start - step; p > 0; p -= step) edges.add(p);
  for (let p = start + step; p < end; p += step) edges.add(p);
  for (let p = end + step; p < size; p += step) edges.add(p);
  for (const [a, b] of history) {
    if (a < 0 || a > start || b < end || b > size) throw new Error(mismatch);
    start = a;
    end = b;
    edges.add(a);
    edges.add(b);
  }
  return [...edges].sort((a, b) => a - b);
}

// Only the texture coordinates move. Motion, seam weights and authored
// width use the old frame, even for vertices outside its original bounds.
export function extendMesh(
  base: Layer,
  mesh: Mesh,
  layer: Layer,
  breadth: number,
): { mesh: Mesh; localUV: number[] } {
  const { width: w, height: h } = base.texture;
  const { width, height } = layer.texture;
  checkExtent(w, h);
  checkExtent(width, height);
  const sx = w / base.w,
    sy = h / base.h;
  const left = texel((base.x - layer.x) * sx),
    top = texel((base.y - layer.y) * sy);
  if (
    base.id !== layer.id ||
    !(sx > 0 && sy > 0) ||
    !equal(layer.w * sx, width) ||
    !equal(layer.h * sy, height) ||
    left < 0 ||
    top < 0 ||
    left + w > width ||
    top + h > height
  )
    throw new Error(mismatch);

  const step = gridStep(w, h, breadth);
  const rest: number[] = [],
    uv: number[] = [];
  const triangles = mesh.triangles.slice();
  const localUV: number[] = [];
  const indices = new Map<number, number>();
  const key = (x: number, y: number) => y * (width + 1) + x;
  function add(x: number, y: number) {
    const k = key(x, y);
    const prior = indices.get(k);
    if (prior !== undefined) return prior;
    // Use the same vertex and index budgets as a saved layer.
    if (indices.size >= 1024) throw new Error(tooLarge);
    const i = indices.size;
    indices.set(k, i);
    const u = (x - left) / w,
      v = (y - top) / h;
    localUV.push(u, v);
    uv.push(x / width, y / height);
    rest.push(base.x + base.w * restU(u, v, breadth), base.y + base.h * v);
    return i;
  }
  if (
    !(breadth > 0) ||
    !Number.isFinite(step) ||
    mesh.rest.length !== mesh.uv.length ||
    mesh.uv.length % 2 ||
    !triangles.length ||
    triangles.length % 3 ||
    triangles.length > 6144
  )
    throw new Error(invalid);
  const grid = (u: number, n: number) => {
    const x = Math.round(u * n);
    if (!equal(u * n, x) || x < 0 || x > n || (x !== n && x % step)) throw new Error(invalid);
    return x;
  };
  for (let i = 0; i < mesh.uv.length; i += 2) {
    const x = left + grid(mesh.uv[i], w),
      y = top + grid(mesh.uv[i + 1], h);
    if (add(x, y) !== i / 2 || !equal(rest[i], mesh.rest[i]) || !equal(rest[i + 1], mesh.rest[i + 1]))
      throw new Error(invalid);
  }

  // Each occupied source cell had four corners. Delaunay chose a diagonal
  // and the visibility pass may have removed one half. Reusing that edge
  // avoids flipping unrelated diagonals when a single new point appears.
  const missing = new Map<number, number>();
  for (let i = 0; i < triangles.length; i += 3) {
    const ids = triangles.slice(i, i + 3);
    const x = Math.min(...ids.map((j) => Math.round(uv[j * 2] * width)));
    const y = Math.min(...ids.map((j) => Math.round(uv[j * 2 + 1] * height)));
    const right = Math.min(x + step, left + w),
      bottom = Math.min(y + step, top + h);
    const corners = [key(x, y), key(x, bottom), key(right, bottom), key(right, y)].map((k) => indices.get(k));
    if (new Set(ids).size !== 3 || !ids.every((j) => Number.isInteger(j) && corners.includes(j)))
      throw new Error(invalid);
    const k = key(x, y),
      prior = missing.get(k);
    const gap = corners.findIndex((j) => j === undefined || !ids.includes(j));
    // The two triangles in a full cell omit opposite corners.
    if (prior !== undefined && (prior < 0 || Math.abs(prior - gap) !== 2)) throw new Error(invalid);
    missing.set(k, prior === undefined ? gap : -1);
  }
  const history = layer.paintEdges ?? [];
  const xs = ticks(
    left,
    left + w,
    width,
    step,
    history.map((b) => [texel((b.x - layer.x) * sx), texel((b.x + b.w - layer.x) * sx)]),
  );
  const ys = ticks(
    top,
    top + h,
    height,
    step,
    history.map((b) => [texel((b.y - layer.y) * sy), texel((b.y + b.h - layer.y) * sy)]),
  );
  const image = pixels(layer.texture);
  for (let j = 1; j < ys.length; j++)
    for (let i = 1; i < xs.length; i++) {
      const x = xs[i - 1],
        y = ys[j - 1],
        right = xs[i],
        bottom = ys[j];
      const gap = missing.get(key(x, y));
      if (gap === -1) continue;
      let visible = false;
      for (let v = y; v < bottom && !visible; v++)
        for (let u = x; u < right; u++) {
          if (image.data[4 * (v * width + u) + 3]) {
            visible = true;
            break;
          }
        }
      if (!visible) continue;
      const corners = [add(x, y), add(x, bottom), add(right, bottom), add(right, y)];
      if (gap === undefined)
        triangles.push(corners[0], corners[1], corners[2], corners[2], corners[3], corners[0]);
      else triangles.push(corners[(gap + 3) % 4], corners[gap], corners[(gap + 1) % 4]);
      if (triangles.length > 6144) throw new Error(tooLarge);
    }
  const painted = paintedTriangles({ rest, uv, triangles }, image);
  if (!painted.length) throw new Error('补笔后图层中没有可见像素。');
  return { mesh: { rest, uv, triangles: painted }, localUV };
}
