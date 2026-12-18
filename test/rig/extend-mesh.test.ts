import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extendMesh } from '../../src/rig/extend-mesh';
import { pixels } from '../../src/rig/artwork';
import { paintedTriangles, rasterize } from '../../src/rig/seam';
import { triangulate, type Layer, type Mesh } from '../../src/rig/rig';

function texture(width: number, height: number, ink = (_x: number, _y: number) => true) {
  const data = new Uint8ClampedArray(4 * width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) if (ink(x, y)) data[(y * width + x) * 4 + 3] = 255;
  return {
    width,
    height,
    getContext: () => ({ getImageData: () => ({ data, width, height }) }),
  } as unknown as HTMLCanvasElement;
}

const layer: Layer = {
  id: 'p1',
  name: '左袖',
  x: 12.5,
  y: 19,
  w: 19.5,
  h: 19,
  texture: texture(39, 57),
};

function binding(base: Layer, breadth = 1) {
  const ink = pixels(base.texture);
  const mesh = triangulate(base, ink.data, ink.width, ink.height, breadth);
  mesh.triangles = paintedTriangles(mesh, ink);
  return mesh;
}

function coverage(mesh: Mesh, layer: Layer) {
  const image = pixels(layer.texture);
  const { width, height } = image;
  const counts = new Uint8Array(width * height);
  const xy = Float32Array.from(mesh.uv, (v, i) => v * (i % 2 ? height : width));
  rasterize({ mesh, xy, image }, { x: 0, y: 0, w: width, h: height }, width, height, (p) => counts[p]++, 1);
  return counts;
}

test('growing a sleeve in all directions preserves old faces, motion UVs and authored width', () => {
  const wider = { ...layer, x: 9, y: 17, w: 25, h: 24, texture: texture(50, 72) };
  for (const breadth of [0.8, 1, 1.2]) {
    const original = binding(layer, breadth);
    const input = structuredClone(original);
    const { mesh, localUV } = extendMesh(layer, original, wider, breadth);
    assert.deepEqual(original, input);
    assert.deepEqual(mesh.rest.slice(0, original.rest.length), original.rest);
    assert.deepEqual(mesh.triangles.slice(0, original.triangles.length), original.triangles);
    assert.deepEqual(localUV.slice(0, original.uv.length), original.uv);
    assert.equal(mesh.uv.length, localUV.length);
    for (const [i, uv] of mesh.uv.entries()) {
      const current = i % 2 ? wider.y + wider.h * uv : wider.x + wider.w * uv;
      const old = i % 2 ? layer.y + layer.h * localUV[i] : layer.x + layer.w * localUV[i];
      assert.ok(Math.abs(current - old) < 1e-9);
    }
    assert.ok(coverage(mesh, wider).every((n) => n > 0));
    assert.equal(
      mesh.uv.length,
      new Set(mesh.uv.flatMap((v, i) => (i % 2 ? [] : [v + ',' + mesh.uv[i + 1]]))).size * 2,
    );
  }
});

const small: Layer = {
  ...layer,
  x: 0,
  y: 0,
  w: 4,
  h: 4,
  texture: texture(4, 4, (x, y) => x === 0 && y === 1),
};
const half: Mesh = {
  rest: [0, 0, 0, 2, 2, 2, 2, 0],
  uv: [0, 0, 0, 0.5, 0.5, 0.5, 0.5, 0],
  triangles: [0, 1, 2],
};

test('a missing half-cell keeps its diagonal and erasure removes only unused faces', () => {
  const target = { ...small, w: 6, texture: texture(6, 4, (x, y) => x + y === 1) };
  const { mesh } = extendMesh(small, half, target, 1);
  assert.deepEqual(mesh.triangles, [0, 1, 2, 2, 3, 0]);
  const erased = { ...target, texture: texture(6, 4, (x, y) => x === 1 && y === 0) };
  assert.deepEqual(extendMesh(small, half, erased, 1).mesh.triangles, [2, 3, 0]);
  assert.throws(() => extendMesh(small, half, { ...target, texture: texture(6, 4, () => false) }, 1), /可见/);
});

test('misaligned, shrinking and resampled extensions cannot silently reset the binding', () => {
  const base = binding(layer);
  for (const change of [
    { id: 'p2' },
    { x: 12 },
    { y: 19.25 },
    { w: 23 },
    { texture: texture(39, 58) },
    { w: 18, texture: texture(36, 57) },
  ]) {
    assert.throws(() => extendMesh(layer, base, { ...layer, ...change }, 1), /不匹配/);
  }
  assert.throws(() => extendMesh(layer, base, layer, 1.2), /不规则/);
});

test('irregular grid points, invalid indices and overlapping triangles are refused', () => {
  for (const change of [
    { rest: [1, ...half.rest.slice(1)] },
    { uv: [0.25, ...half.uv.slice(1)] },
    { uv: [0, 0, 0, 0.5, 1, 0.5, 1, 0], rest: [0, 0, 0, 2, 4, 2, 4, 0] },
    { triangles: [0, 1, 4] },
    { triangles: [1, 2, 2] },
    { triangles: [0, 1, 2, 2, 1, 0] },
    { triangles: [0, 1, 2, 0, 1, 3] },
    { triangles: [0, 1, 2, 2, 3, 0, 1, 2, 3] },
  ])
    assert.throws(() => extendMesh(small, { ...half, ...change }, small, 1), /不规则/);
});

test('the layer budget counts occupied cells, not the empty space around a brush', () => {
  const sparse = {
    ...small,
    w: 128,
    h: 128,
    texture: texture(128, 128, (x, y) => x + y === 1 || x + y === 254),
  };
  const result = extendMesh(small, half, sparse, 1);
  assert.equal(result.mesh.rest.length, 16);
  assert.ok(coverage(result.mesh, sparse).at(-1)! > 0);
  assert.throws(() => extendMesh(small, half, { ...sparse, texture: texture(128, 128) }, 1), /上限/);
});

test('repeated extensions preserve the previous short cells on all four sides', () => {
  const base = binding(layer);
  const first = { ...layer, x: 12, y: 18, w: 21, h: 21, texture: texture(42, 63) };
  const next = { ...layer, x: 9, y: 17, w: 25, h: 24, texture: texture(50, 72), paintEdges: [first, first] };
  const faces = (mesh: Mesh) => {
    const points = mesh.triangles.map((i) => mesh.rest.slice(i * 2, i * 2 + 2).join(','));
    const keys = new Set<string>();
    for (let i = 0; i < points.length; i += 3)
      keys.add(
        points
          .slice(i, i + 3)
          .sort()
          .join('/'),
      );
    return keys;
  };
  const original = faces(extendMesh(layer, base, first, 1).mesh);
  const grown = extendMesh(layer, base, next, 1).mesh;
  const kept = faces(grown);
  for (const f of original) assert.ok(kept.has(f), f);
  assert.equal(kept.size * 3, grown.triangles.length);
  assert.ok(coverage(grown, next).every((n) => n > 0));
  for (const paintEdges of [
    [next, first],
    [{ ...first, y: 17.9 }],
    [{ ...first, x: 8 }],
    [{ ...first, w: 10 }],
  ])
    assert.throws(() => extendMesh(layer, base, { ...next, paintEdges }, 1), /不匹配/);
});
