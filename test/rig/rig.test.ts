import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tint } from '../../src/rig/artwork';
import { edit, start, unpack, pack, matchBasis, type Basis } from '../../src/rig/document';
import { neckGap, type SeamLayer } from '../../src/rig/seam';
import {
  type Layer,
  type Box,
  type Page,
  type Edit,
  type Mesh,
  classify,
  structure,
  skeleton,
  triangulate,
  poseMesh,
  defaultMotion,
  duration,
  sample,
} from '../../src/rig/rig';

const face = { x: 38, y: 8, w: 24, h: 25 };
const torso = { x: 23, y: 29, w: 54, h: 44 };
const sleeve = { x: 72, y: 35, w: 22, h: 26 };
function layer(id: number, name: string, bounds: Box): Layer {
  return { id: 'p' + id, name, ...bounds, texture: {} as HTMLCanvasElement };
}
const page: Page = {
  w: 100,
  h: 150,
  warnings: [],
  layers: [
    layer(0, 'sleeve_L', sleeve),
    layer(1, 'sleeve_R', { ...sleeve, x: 6 }),
    layer(2, 'body_inner', torso),
    layer(3, 'face_base', face),
    layer(4, 'eye_L_sclera', { x: 53, y: 18, w: 6, h: 3 }),
    layer(5, 'eye_L_iris', { x: 54, y: 18, w: 3, h: 3 }),
    layer(6, 'eye_L_closed', { x: 53, y: 19, w: 6, h: 1 }),
  ],
};
const image = (w: number, h: number) => ({
  width: w,
  height: h,
  data: new Uint8ClampedArray(w * h * 4).fill(255),
});
const meshFor = (bounds: Box, scale = 1) =>
  triangulate(bounds, image(bounds.w, bounds.h).data, bounds.w, bounds.h, scale);

test('binding uses screen position after mirror and motion stays local through a sleeve rebind', () => {
  const changes: Edit[] = [{ kind: 'motion', motion: { ...defaultMotion, arm: 0.8, blinkMs: 215 } }];
  const a = structure(page, changes),
    before = skeleton(page, a);
  assert.equal(before.bind(page.layers[0]).dir, 1);
  assert.equal(before.bind(page.layers[1]).dir, -1);
  const b = structure(page, [
    ...changes,
    { kind: 'bind', layer: 'p0', settings: { role: 'sleeve', width: 1.45, pivot: [0.1, 0.2] } },
  ]);
  const after = skeleton(page, b);
  const sampleTime = 880;
  const execute = (binding: ReturnType<typeof skeleton>, l: Layer, mesh: Mesh) =>
    poseMesh(mesh, l, binding.bind(l), sample(b.motion, sampleTime), 0);
  assert.deepEqual(before.bind(page.layers[1]), after.bind(page.layers[1]));
  assert.equal(sample(b.motion, 1050).blink, 1);
  assert.deepEqual(b.motion, a.motion);
  const orig = meshFor(sleeve),
    wide = meshFor(sleeve, 1.45);
  assert.ok(Math.max(...wide.rest.filter((_, i) => i % 2 === 0)) > sleeve.x + sleeve.w);
  assert.notDeepEqual(execute(before, page.layers[0], orig), execute(after, page.layers[0], wide));
  const layer = page.layers[1],
    origRight = meshFor(layer);
  assert.deepEqual(execute(before, layer, origRight), execute(after, layer, origRight));
  assert.deepEqual(
    poseMesh(origRight, layer, after.bind(layer), sample(b.motion, duration), 0),
    new Float32Array(origRight.rest),
  );
  assert.throws(() => structure(page, [{ kind: 'bind', layer: 'p500', settings: { role: 'sleeve' } }]));
});

test('cross-layer tint preserves all alpha and skin outside the cloth sample', () => {
  const palette = new Uint8ClampedArray([223, 155, 128, 255, 168, 96, 6, 200, 134, 80, 3, 0, 165, 96, 5, 255]);
  const first = palette.slice(),
    second = palette.slice();
  const mask = {
    layers: ['p0', 'p2'],
    shade: 0.5,
    sample: { rgb: [0.65, 0.37, 0.02] as [number, number, number], tolerance: 0.05 },
  };
  for (const data of [first, second]) {
    assert.equal(tint(data, 2, 2, torso, page, mask), 2);
    assert.deepEqual([...data], [223, 155, 128, 255, 84, 48, 3, 200, 134, 80, 3, 0, 82, 48, 2, 255]);
  }
  assert.equal(tint(first, 2, 2, torso, page, { layers: ['p0'], shade: 0.5, rect: [0, 0, 0.5, 1] }), 1);
  assert.deepEqual(first.slice(4), second.slice(4));
});

test('the iris follows gaze, lids collapse at the hold, and a partial blink correction cannot open a locked full blink', () => {
  const joint = skeleton(page, structure(page, []));
  const white = page.layers[4],
    mesh = meshFor(white);
  const pose = (ms: number, correction: number) =>
    poseMesh(mesh, white, joint.bind(white), sample(defaultMotion, ms), correction);
  const live = pose(500, 0);
  assert.ok(live.some((x, i) => i % 2 === 0 && x !== mesh.rest[i]));
  assert.notDeepEqual(pose(807, 0), pose(807, 1));
  assert.deepEqual(pose(890, 1), pose(890, -1));
  assert.equal(new Set(pose(890, 1).filter((_, i) => i % 2 === 1)).size, 1);
  const closed = page.layers[6],
    closedMesh = meshFor(closed);
  const closure = poseMesh(closedMesh, closed, joint.bind(closed), sample(defaultMotion, 890), 0);
  assert.ok(new Set(closure.filter((_, i) => i % 2 === 1)).size > 1);
  assert.equal(classify('hair_side_L'), 'hair');
  assert.equal(classify('opaque.unspecified'), 'fixed');
});

test('alpha contact check detects a hole hidden inside geometrically overlapping layer bounds', () => {
  const crop = { x: 0, y: 0, w: 90, h: 100 };
  const body = { ...crop, y: 80 };
  const patch = (part: SeamLayer['part'], l: Box): SeamLayer => {
    const mesh = meshFor(l);
    return { part, mesh, xy: new Float32Array(mesh.rest), image: image(l.w, l.h) };
  };
  const cheek = patch('face', crop),
    shirt = patch('body', body);
  assert.equal(neckGap(crop, [cheek, shirt]), 0);
  shirt.image.data.fill(0, 0, 4 * body.w * 32);
  assert.ok(neckGap(crop, [cheek, shirt]) >= 10);
  const collar = patch('collar', { ...crop, y: 94, h: 20 });
  assert.equal(neckGap(crop, [cheek, shirt, collar]), 0);
});

test('a portable work resumes corrections, redo and hand timing, rejects damaged source', async () => {
  const work = await start(Uint8Array.of(1, 2, 3, 4), 'artwork.svg', 'svg');
  let doc = edit(work.doc, { kind: 'motion', motion: { ...defaultMotion, blinkMs: 180 } });
  doc = edit(doc, { kind: 'shade', stain: { layers: ['p0', 'p2'], shade: 0.6, rect: [0.5, 0.1, 0.8, 0.6] } });
  const basis: Basis = {
    motion: defaultMotion,
    layers: page.layers.map((l) => ({
      id: l.id,
      name: l.name,
      bounds: [l.x, l.y, l.w, l.h],
      binding: { role: classify(l.name) },
      mesh: meshFor(l),
    })),
  };
  const packed = pack({ ...work, basis, doc: edit(doc, 'undo') });
  const reopened = await unpack(packed);
  assert.equal(reopened.doc.id, doc.id);
  assert.deepEqual(reopened.basis.layers[0].mesh, basis.layers[0].mesh);
  const rig = matchBasis(page, reopened.basis);
  assert.equal(rig.bindings.get('p0')!.role, 'sleeve');
  assert.throws(() => matchBasis({ ...page, layers: [...page.layers].reverse() }, reopened.basis), /错位/);
  reopened.basis.layers[0].mesh.triangles[0] = 2 ** 20;
  await assert.rejects(unpack(pack(reopened)), /网格索引/);
  assert.equal(reopened.doc.revision, 4);
  assert.deepEqual(edit(reopened.doc, 'redo').past, doc.past);
  packed[packed.length - 1] ^= 1;
  await assert.rejects(unpack(packed), /原稿/);
  await assert.rejects(unpack(packed.slice(0, 3)));
});
