import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSVG, svgLayerBounds } from '../../src/rig/artwork';
import { pack, start, unpack, matchBasis, type Basis } from '../../src/rig/document';
import { defaultMotion, triangulate, type Page } from '../../src/rig/rig';
import { paintedTriangles } from '../../src/rig/seam';

function drawing() {
  const width = 32,
    height = 24;
  const image = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  const expected = { x: 10, y: 4, w: 16, h: 16 };
  const ink = (x: number, y: number, alpha: number) => (image.data[(y * width + x) * 4 + 3] = alpha);
  for (let y = 4; y < 20; y++) for (let x = 10; x < 26; x++) ink(x, y, 255);
  const tile = { width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4).fill(255) };
  const mesh = triangulate({ x: 5, y: 2, w: 8, h: 8 }, tile.data, 16, 16);
  mesh.triangles = paintedTriangles(mesh, tile);
  const saved: Basis['layers'][number] = {
    id: 'p0',
    name: 'face',
    bounds: [5, 2, 8, 8],
    binding: { role: 'face' },
    mesh,
  };
  return { image, saved, expected, ink };
}

test('a translucent tip stays linked to the original pixel grid without expanding the saved crop', () => {
  const { image, saved, expected, ink } = drawing();
  // A very thin diagonal can skip individual texels at twice the source density.
  ink(8, 10, 12);
  ink(7, 9, 7);
  ink(5, 7, 3);
  ink(4, 6, 1);
  const original = image.data.slice(),
    before = structuredClone(saved);
  assert.equal(svgLayerBounds(image, 2)!.x, 4);
  assert.deepEqual(svgLayerBounds(image, 2, saved), expected);
  assert.deepEqual(image.data, original);
  assert.deepEqual(saved, before);

  const moved = structuredClone(saved);
  moved.mesh.rest[0] += 0.5;
  assert.throws(() => svgLayerBounds(image, 2, moved), /错位/);
  const displacedUV = structuredClone(saved);
  displacedUV.mesh.uv[0] += 0.015625;
  displacedUV.mesh.rest[0] += 0.125;
  assert.throws(() => svgLayerBounds(image, 2, displacedUV), /错位/);
  const missingFace = structuredClone(saved);
  missingFace.mesh.triangles.splice(0, 3);
  assert.throws(() => svgLayerBounds(image, 2, missingFace), /错位/);
  for (let y = 4; y < 20; y++) for (let x = 10; x < 26; x++) ink(x, y, 1);
  assert.deepEqual(svgLayerBounds(image, 2, saved), expected);
  assert.throws(() => svgLayerBounds(image, 2, missingFace), /错位/);
  const foreignFace = structuredClone(saved);
  foreignFace.mesh.triangles.push(...foreignFace.mesh.triangles.slice(0, 3));
  assert.throws(() => svgLayerBounds(image, 2, foreignFace), /错位/);
});

test('isolated ink, clipped solid samples and unsupported or shifted crops are not antialiasing', () => {
  const { image, saved, ink } = drawing();
  const check = () => svgLayerBounds(image, 2, saved);
  ink(1, 9, 1);
  assert.throws(check, /错位/);
  ink(1, 9, 0);
  ink(9, 12, 100);
  assert.throws(check, /错位/);
  ink(9, 12, 40);
  ink(7, 12, 60);
  assert.throws(check, /错位/);
  ink(9, 12, 0);
  ink(7, 12, 0);
  const shifted = structuredClone(saved);
  shifted.bounds[0] -= 0.5;
  assert.throws(() => svgLayerBounds(image, 2, shifted), /错位/);
  for (let y = 4; y < 20; y++) for (let x = 10; x < 15; x++) ink(x, y, 0);
  assert.throws(check, /错位/);
});

test('stored source bytes, layer order and layer names remain mandatory for a matching crop', async () => {
  const { saved } = drawing();
  const second = { ...saved, id: 'p1', name: 'body' };
  const basis = { motion: defaultMotion, layers: [saved, second] };
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 12"><rect id="face" x="5" y="2" width="8" height="8"/><rect id="body" x="5" y="2" width="8" height="8"/></svg>';
  const work = await start(new TextEncoder().encode(svg), 'drawn', 'svg');
  const bytes = pack({ ...work, basis });
  assert.deepEqual((await unpack(bytes)).basis, basis);
  const layers = basis.layers.map(({ name, id }) => ({
    name,
    id,
    x: 5,
    y: 2,
    w: 8,
    h: 8,
    texture: {} as HTMLCanvasElement,
  }));
  const page: Page = { w: 16, h: 12, warnings: [], layers };
  assert.equal(matchBasis(page, basis).bindings.size, 2);
  assert.throws(() => matchBasis({ ...page, layers: [...layers].reverse() }, basis), /错位/);
  assert.throws(
    () => matchBasis({ ...page, layers: [{ ...layers[0], name: 'other' }, layers[1]] }, basis),
    /错位/,
  );
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(unpack(bytes), /原稿发生变化/);
  assert.throws(() => parseSVG('<!DOCTYPE svg><svg/>'), /静态 SVG/);
});
