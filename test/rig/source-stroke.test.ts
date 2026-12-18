import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strokeOwners } from '../../src/rig/agent/source-stroke';
import { buildFigure } from '../../src/rig/stage';
import { structure, type Layer, type Page } from '../../src/rig/rig';
import type { Active } from '../../src/rig/project';

function surface(w: number, h: number, alpha: (x: number, y: number) => number) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data[4 * i + 3] = alpha(i % w, Math.floor(i / w));
  const frame = { width: w, height: h, data } as ImageData;
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ ...frame, data: data.slice() }) }),
  } as unknown as HTMLCanvasElement;
  return { texture, frame };
}

function scene() {
  const part = (id: string, x: number, y: number, a: (x: number, y: number) => number): Layer => ({
    id,
    name: id,
    x,
    y,
    w: 10,
    h: 12,
    texture: surface(10, 12, a).texture,
  });
  const under = part('p0', 3, 2, (x, y) => (y === 0 && x === 7 ? 255 : 0));
  const layer = part('p1', 3, 3, (x, y) => (y >= 7 ? 255 : y === 6 ? 128 : 0));
  const cover = part('p2', 3, 2, (_, y) => (y < 5 ? 255 : 0));
  const other = part('p3', 3, 2, (x, y) => (x === 4 && y <= 7 ? 1 : 0));
  const page: Page = { w: 18, h: 16, warnings: [], layers: [under, layer, cover, other] };
  const figure = buildFigure(
    page,
    structure(
      page,
      page.layers.map((l) => ({
        kind: 'bind' as const,
        layer: l.id,
        settings: { role: 'stationary' as const },
      })),
    ),
  );
  const work = { doc: { kind: 'psd', generated: true }, figure, original: figure, page } as Active;
  const brush = surface(18, 16, (x, y) => (x >= 3 && x < 13 && y >= 2 && y <= 10 ? 255 : 0)).frame;
  const source = surface(18, 16, (x, y) => (x === 11 && y === 8 ? 0 : 255)).frame;
  return { work, layer, source, brush };
}

test('a source stroke samples empty paper only and extends behind named foreground with its own paint', () => {
  const { work, layer, source, brush } = scene();
  const map = strokeOwners(work, layer, source, brush, ['p2']);
  const at = (x: number, y: number) => map[x + y * 18];
  assert.equal(at(6, 8), 1);
  assert.equal(at(6, 9), 1);
  assert.equal(at(6, 10), 0);
  assert.equal(at(7, 5), 0);
  assert.equal(at(7, 8), 0);
  assert.equal(at(11, 8), 0);
  assert.equal(at(6, 5), 2);
  assert.equal(at(10, 2), 0);
  assert.equal(at(2, 8), 0);
  assert.equal(strokeOwners(work, layer, source, brush, [])[6 + 5 * 18], 0);
});

test('a retouched edge, an erased stroke or a different drawing cannot be filled from the reference', () => {
  const { work, layer, source, brush } = scene();
  const prior = { ...layer, texture: surface(10, 12, (x, y) => (x === 3 ? 255 : y === 6 ? 128 : 0)).texture };
  work.original = { ...work.original, page: { ...work.page, layers: [prior] } };
  const map = strokeOwners(work, layer, source, brush, []);
  assert.equal(map[6 + 8 * 18], 0);
  assert.equal(map[6 + 9 * 18], 0);
  for (const ids of [['p0'], ['p1'], ['p2', 'p2'], ['missing']])
    assert.throws(() => strokeOwners(work, layer, source, brush, ids));
  assert.throws(() => strokeOwners(work, layer, { ...source, width: 17 }, brush, []));
  work.doc.generated = false;
  assert.throws(() => strokeOwners(work, layer, source, brush, []));
});
