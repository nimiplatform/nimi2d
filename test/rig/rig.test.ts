import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wholeTakeSpan } from '../../src/rig/stage';
import { svgLayerBounds, tint } from '../../src/rig/artwork';
import { edit, start, unpack, pack, matchBasis, type Basis } from '../../src/rig/document';
import { neckGap, sleeveWeights, paintedTriangles, rasterize, type SeamLayer } from '../../src/rig/seam';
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

test('turned faces pair lids and irises by eye geometry, independently of the head silhouette', () => {
  const layers = [
    ...page.layers,
    layer(7, 'eye_R_sclera', { x: 41, y: 19, w: 7, h: 4 }),
    layer(8, 'eye_R_iris', { x: 44, y: 19, w: 3, h: 3 }),
    layer(9, 'eye_R_closed', { x: 41, y: 20, w: 7, h: 1 }),
  ];
  for (const x of [23, 29, 35]) {
    const profile = { ...page, layers: layers.map((l) => (l.id === 'p3' ? { ...l, x, w: 40 } : l)) };
    const { bind, issues } = skeleton(profile, structure(profile, []));
    for (const part of layers.slice(4, 7)) {
      assert.equal(bind(part).dir, 1);
      assert.equal(bind(part).white?.id, 'p4');
    }
    for (const part of layers.slice(7)) {
      assert.equal(bind(part).dir, -1);
      assert.equal(bind(part).white?.id, 'p7');
      assert.equal(bind(part).closed?.id, 'p9');
    }
    assert.equal(
      issues.some((s) => s.includes('眼')),
      false,
    );
  }
});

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
  const palette = new Uint8ClampedArray([
    223, 155, 128, 255, 168, 96, 6, 200, 134, 80, 3, 0, 165, 96, 5, 255,
  ]);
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
  assert.equal(neckGap(crop, [cheek, shirt]).rows, 0);
  shirt.image.data.fill(0, 0, 4 * body.w * 32);
  assert.ok(neckGap(crop, [cheek, shirt]).rows >= 10);
  const collar = patch('collar', { ...crop, y: 94, h: 20 });
  assert.equal(neckGap(crop, [cheek, shirt, collar]).rows, 0);
});

test('a portable work resumes corrections, redo and hand timing, rejects damaged source', async () => {
  const work = await start(Uint8Array.of(1, 2, 3, 4), 'artwork.svg', 'svg');
  let doc = edit(work.doc, {
    kind: 'motion',
    motion: { ...defaultMotion, blinkMs: 180, reduceLipOverlap: true },
  });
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
  const active = structure(page, reopened.doc.past, rig);
  assert.equal(active.motion.reduceLipOverlap, true);
  assert.equal(active.motion.blinkMs, 180);
  const previous = edit(reopened.doc, 'undo');
  assert.deepEqual(structure(page, previous.past, rig).motion, defaultMotion);
  assert.deepEqual(structure(page, edit(previous, 'redo').past, rig).motion, active.motion);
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

test('an attached seam follows the torso while the cuff swings, with no pin when artwork has no overlap', () => {
  const l = page.layers[0],
    mesh = meshFor(l);
  const fabric = { layer: l, image: image(l.w, l.h) };
  const trunk = { layer: { ...torso, w: 55 }, image: image(55, torso.h) };
  const seam = sleeveWeights(fabric, [trunk], mesh, 1);
  const joint = { ...skeleton(page, structure(page, [])).bind(l), seam };
  const pose = sample({ ...defaultMotion, turn: 0 }, 1200);
  const xy = poseMesh(mesh, l, joint, pose, 0);
  const free = poseMesh(mesh, l, { ...joint, attachment: 0 }, pose, 0);
  const root = seam.findIndex((v, i) => v === 1 && mesh.uv[i * 2 + 1] > 0.4);
  assert.ok(root >= 0);
  assert.equal(xy[root * 2], mesh.rest[root * 2]);
  assert.notEqual(free[root * 2], mesh.rest[root * 2]);
  const cuff = seam.findIndex((v, i) => v === 0 && mesh.uv[i * 2 + 1] === 1);
  assert.ok(cuff >= 0);
  assert.equal(xy[cuff * 2], free[cuff * 2]);
  assert.notEqual(xy[cuff * 2], mesh.rest[cuff * 2]);
  assert.ok(sleeveWeights(fabric, [], mesh, 1).every((x) => x === 0));
  const fringe = { layer: { ...torso, w: 68 }, image: image(68, torso.h) };
  for (let i = 0; i < fringe.image.width * torso.h; i++) {
    const x = torso.x + (i % fringe.image.width);
    if (x >= l.x && x < l.x + 0.75 * l.w) fringe.image.data[i * 4 + 3] = 0;
  }
  assert.ok(sleeveWeights(fabric, [fringe], mesh, 1).every((x) => x === 0));
});

test('a raised sleeve keeps its tapered underarm sewn while the cuff moves', () => {
  const cloth = layer(0, 'sleeve_L', { x: 170, y: 60, w: 100, h: 150 });
  const body = layer(1, 'body', { x: 50, y: 60, w: 170, h: 180 });
  const art = { w: 300, h: 250, layers: [cloth, body, layer(2, 'face', face)], warnings: [] };
  const ink = image(cloth.w, cloth.h);
  for (let y = 0; y < cloth.h; y++) {
    const inset = Math.max(0, Math.floor((y - 75) * 0.6));
    for (let x = 0; x < inset; x++) {
      ink.data[(y * cloth.w + x) * 4 + 3] = 0;
      ink.data[((y + 1) * cloth.w - 1 - x) * 4 + 3] = 0;
    }
  }
  const mesh = triangulate(cloth, ink.data, cloth.w, cloth.h);
  const trunk = { layer: body, image: image(body.w, body.h) };
  const seam = sleeveWeights({ layer: cloth, image: ink }, [trunk], mesh, 1);
  const joint = { ...skeleton(art, structure(art, [])).bind(cloth), seam };
  const area = { x: 0, y: 0, w: art.w, h: art.h };
  const cuff = mesh.uv.findIndex((u, i) => i % 2 === 0 && u === 1 && mesh.uv[i + 1] > 0.3);
  assert.ok(cuff >= 0);
  for (const t of [0, 720, 1460, 1920, duration]) {
    const pose = sample({ ...defaultMotion, turn: 0 }, t);
    const xy = poseMesh(mesh, cloth, joint, pose, 0);
    const free = poseMesh(mesh, cloth, { ...joint, attachment: 0 }, pose, 0);
    assert.equal(xy[cuff], free[cuff]);
    if (t === 1460) assert.notEqual(xy[cuff], mesh.rest[cuff]);
    const rows = new Uint8Array(art.h);
    rasterize({ mesh, xy, image: ink }, area, art.w, art.h, (i) => {
      rows[Math.floor(i / art.w)] |= i % art.w < body.x + body.w ? 1 : 2;
    });
    assert.ok(!rows.includes(2), 'a row of fabric detached from the shirt at ' + t);
  }

  // A wrist with an explicit grip has its own constraint.
  const held = sleeveWeights({ layer: cloth, image: ink }, [trunk], mesh, 1, true);
  assert.ok(held.every((weight, i) => mesh.uv[2 * i + 1] < 1 || weight === 0));
  // A flared cuff turns back across the shirt before it narrows.
  const flare = { ...ink, data: ink.data.slice() };
  flare.data.fill(255, 4 * cloth.w * 125, 4 * cloth.w * 130);
  assert.deepEqual(sleeveWeights({ layer: cloth, image: flare }, [trunk], mesh, 1), held);
  // A forearm crossing the torso after a break is free to move over it.
  trunk.image.data.fill(0, 4 * body.w * 110, 4 * body.w * 125);
  const loose = sleeveWeights({ layer: cloth, image: ink }, [trunk], mesh, 1);
  assert.deepEqual(loose, held);
});

test('a drape over a slanted sleeve cannot pin the elbow or pull cloth off the moving arm', () => {
  for (const dir of [-1, 1]) {
    const side = (x: number, w: number) => (dir > 0 ? x : 300 - x - w);
    const make = (i: number, name: string, x: number, y: number, w: number, h: number) =>
      layer(i, name, { x: side(x, w), y, w, h });
    const cloth = make(0, 'sleeve', 176, 76, 70, 130);
    const skin = make(1, 'arm', 176, 76, 70, 160);
    const body = make(2, 'body', 101, 52, 98, 140);
    const drape = make(3, 'coat', 168, 72, 74, 100);
    const layers = [cloth, skin, body, drape, make(4, 'face', 120, 5, 60, 60)];
    const area = { x: 0, y: 0, w: 300, h: 260 };
    const art = { ...area, layers, warnings: [] };
    const { bind } = skeleton(art, structure(art, []));
    const surface = (l: Layer, inset?: number) => {
      const ink = image(l.w, l.h);
      if (inset !== undefined) {
        for (let y = 0; y < l.h; y++) {
          const left = Math.floor(Math.min(y, cloth.h) / 3);
          for (let x = 0; x < l.w; x++) {
            const u = dir > 0 ? x : l.w - x - 1;
            if (u < left + inset || u >= left + 26 - inset) ink.data[4 * (y * l.w + x) + 3] = 0;
          }
        }
      }
      return { layer: l, image: ink, mesh: triangulate(l, ink.data, l.w, l.h) };
    };
    const sleeve = surface(cloth, 0),
      arm = surface(skin, 3),
      trunk = surface(body);
    const seam = sleeveWeights(sleeve, [trunk, surface(drape)], sleeve.mesh, dir);
    assert.ok(seam.some((lock) => lock === 1));
    for (const t of [0, 810, 1460, 2200, duration]) {
      const pose = sample({ ...defaultMotion, arm: 1, drag: 1 }, t);
      const cover = new Uint8Array(art.w * art.h);
      const xy = poseMesh(sleeve.mesh, cloth, { ...bind(cloth), seam }, pose, 0);
      rasterize({ ...sleeve, xy }, area, art.w, art.h, (i) => {
        cover[i] = 1;
      });
      const hand = poseMesh(arm.mesh, skin, bind(skin), pose, 0);
      let wrist = 0,
        uncovered = 0;
      rasterize({ ...arm, xy: hand }, area, art.w, art.h, (i, pixel) => {
        if (cover[i]) return;
        const row = Math.floor(pixel / skin.w);
        if (row > cloth.h + 2) wrist++;
        if (row < cloth.h - 2) uncovered++;
      });
      assert.equal(uncovered, 0, 'exposed skin above the cuff at ' + t);
      assert.ok(wrist > 400);
      if (t === duration) assert.deepEqual(xy, new Float32Array(sleeve.mesh.rest));
    }
    assert.deepEqual(seam, sleeveWeights(sleeve, [trunk], sleeve.mesh, dir));
  }
});

test('inertial motion responds independently to body and arm movement and settles exactly on seek', () => {
  const hand = sample({ ...defaultMotion, turn: 0 }, 730);
  assert.equal(hand.sway, 0);
  assert.ok(hand.cloth < 0);
  const head = sample({ ...defaultMotion, arm: 0 }, 470);
  assert.equal(head.cloth, 0);
  assert.ok(head.sway < 0);
  assert.equal(sample(defaultMotion, 3200).sway, 0);
  assert.equal(sample(defaultMotion, 3200).cloth, 0);
  assert.equal(sample({ ...defaultMotion, drag: 0 }, 470).sway, 0);
});

test('empty hull faces and collinear UVs never enter the drawable index buffer', () => {
  const imageData = image(10, 10);
  imageData.data.fill(0);
  imageData.data[3] = 255;
  const mesh = { rest: [], uv: [0, 0, 1, 0, 0, 1, 1, 1, 0.5, 0.5], triangles: [0, 1, 2, 1, 2, 3, 0, 3, 4] };
  assert.deepEqual(paintedTriangles(mesh, imageData), [0, 1, 2]);
});

test('the saved SVG crop stays in source pixel space across antialiasing changes', () => {
  const surface = image(14, 12);
  const saved = {
    id: 'p0',
    name: 'eye_L_lashes',
    binding: { role: 'lash' as const },
    bounds: [1, 1, 5, 4] as [number, number, number, number],
    mesh: meshFor({ x: 1, y: 1, w: 5, h: 4 }),
  };
  const pixel = (x: number, y: number, alpha: number) =>
    (surface.data[(y * surface.width + x) * 4 + 3] = alpha);
  surface.data.fill(0);
  for (let y = 2; y < 10; y++) for (let x = 2; x < 12; x++) pixel(x, y, 255);
  pixel(0, 6, 84);
  pixel(11, 1, 30);
  assert.deepEqual(svgLayerBounds(surface, 2), { x: 0, y: 1, w: 12, h: 9 });
  assert.deepEqual(svgLayerBounds(surface, 2, saved), { x: 2, y: 2, w: 10, h: 8 });
  pixel(0, 6, 255);
  assert.throws(() => svgLayerBounds(surface, 2, saved), /错位/);
  assert.throws(() => svgLayerBounds(surface, 2, { ...saved, bounds: [-2, 0, 4, 6] }), /边界无效/);
  surface.data.fill(0);
  pixel(4, 4, 255);
  assert.throws(() => svgLayerBounds(surface, 2, { ...saved, bounds: [0, 0, 7, 6] }), /错位/);
  surface.data.fill(0);
  assert.equal(svgLayerBounds(surface, 2, saved), null);
});

test('a narrow neck remains attached at either turn extreme while a real gap is still reported', () => {
  const head = { x: 0, y: 0, w: 200, h: 160 };
  const neck = { x: 83, y: 146, w: 34, h: 80 };
  const torso = { x: 26, y: 172, w: 148, h: 114 };
  const model: Page = {
    w: 200,
    h: 320,
    warnings: [],
    layers: [layer(0, 'face_base', head), layer(1, 'neck', neck), layer(2, 'shirt', torso)],
  };
  const rig = skeleton(model, structure(model, []));
  for (const turn of [-1, 1]) {
    const pose = sample({ ...defaultMotion, arm: 1, turn }, 1200);
    const patches = model.layers.map((l, i): SeamLayer => {
      const mesh = meshFor(l);
      return {
        part: i === 0 ? 'face' : 'body',
        mesh,
        image: image(l.w, l.h),
        xy: poseMesh(mesh, l, rig.bind(l), pose, 0),
      };
    });
    assert.equal(neckGap(head, patches, pose).rows, 0);
    patches[1].image.data.fill(0, 0, 4 * neck.w * 26);
    assert.ok(neckGap(head, patches, pose).rows > 4);
  }
});

test('whole-take camera includes a lifting sleeve without changing authored coordinates', () => {
  const sleeve = layer(1, 'sleeve_L', { x: 79, y: 30, w: 19, h: 60 });
  const model: Page = { w: 100, h: 150, warnings: [], layers: [page.layers[3], page.layers[2], sleeve] };
  const settings = structure(model, [
    { kind: 'motion', motion: { ...defaultMotion, arm: 1, turn: 1, drag: 1 } },
  ]);
  const mesh = meshFor(sleeve);
  const rest = mesh.rest.slice();
  const joint = skeleton(model, settings).bind(sleeve);
  const span = wholeTakeSpan({
    page: model,
    parts: [{ mesh, joint, layer: sleeve, map: sleeve.texture }],
    structure: settings,
  });
  assert.ok(span > 1);
  for (let ms = 0; ms <= duration; ms += 20) {
    const xy = poseMesh(mesh, sleeve, joint, sample(settings.motion, ms), 0);
    for (let i = 0; i < xy.length; i += 2) {
      assert.ok(Math.abs(xy[i] / model.w - 0.5) <= span / 2);
      assert.ok(Math.abs(xy[i + 1] / model.h - 0.5) <= span / 2);
    }
  }
  assert.deepEqual(mesh.rest, rest);
});

test('high-gain iris and lash contours stay aligned through partial closure without folding the eye edge', () => {
  const white = page.layers[4];
  const lash = layer(7, 'eye_L_lashes', white);
  const model: Page = {
    ...page,
    layers: [
      ...page.layers,
      lash,
      layer(8, 'eye_R_sclera', { x: 41, y: 18, w: 6, h: 3 }),
      layer(9, 'eye_R_lashes', { x: 41, y: 18, w: 6, h: 3 }),
    ],
  };
  const initial = skeleton(model, structure(model, []));
  const adjusted = skeleton(
    model,
    structure(model, [{ kind: 'bind', layer: white.id, settings: { role: 'white', gain: 1.5 } }]),
  );
  const right = model.layers.at(-1)!;
  assert.deepEqual(initial.bind(right), adjusted.bind(right));
  const xs = Array.from({ length: 81 }, (_, i) => white.x + (white.w * i) / 80);
  const contour = { rest: xs.flatMap((x) => [x, white.y]), uv: [], triangles: [] };
  for (const turn of [-1, 1])
    for (const gaze of [-1, 1]) {
      const pose = sample({ ...defaultMotion, turn, gaze, arm: 1 }, 807);
      const surface = poseMesh(contour, white, adjusted.bind(white), pose, 1);
      const border = poseMesh(contour, lash, adjusted.bind(lash), pose, 1);
      assert.deepEqual(border, surface);
      for (let k = 2; k < surface.length; k += 2) assert.ok(surface[k] > surface[k - 2]);
    }
});

test('inward reach follows one arm and its sleeve, preserves the other side and returns at the authored time', async () => {
  const left = layer(10, 'arm_L', { x: 71, y: 36, w: 24, h: 66 });
  const right = layer(11, 'arm_R', { x: 5, y: 36, w: 24, h: 66 });
  const art = { ...page, layers: [right, left, ...page.layers] };
  const stroke = { ...defaultMotion, leftInward: 1, blinkMs: 305, drag: 0 };
  const edits: Edit[] = [{ kind: 'motion', motion: stroke }];
  const painter = skeleton(art, structure(art, edits));
  const point = (l: Layer, t: number, folded: boolean, lock = false) => {
    const joint = painter.bind(l);
    const mesh = { rest: [85, 73], triangles: [], uv: [0.5, 0.8] };
    return poseMesh(
      mesh,
      l,
      lock ? { ...joint, gain: 0 } : joint,
      sample(folded ? stroke : defaultMotion, t),
      0,
    );
  };
  const cuff = art.layers[2];
  for (const t of [0, 200, 690, 1030, 1460, 2180, 3200]) {
    assert.deepEqual(point(right, t, true), point(right, t, false));
    assert.deepEqual(point(left, t, true, true), point(left, t, false, true));
    assert.deepEqual(point(left, t, true), point(cuff, t, true));
    if (!t || t === duration) assert.deepEqual(point(left, t, true), point(left, t, false));
  }
  assert.ok(point(left, 1460, true)[0] < point(left, 1460, false)[0] - 20);
  const mirror = sample({ ...defaultMotion, rightInward: 1 }, 1460);
  assert.deepEqual(
    poseMesh({ rest: [85, 73], triangles: [], uv: [0.5, 0.8] }, left, painter.bind(left), mirror, 0),
    point(left, 1460, false),
  );
  const stack: Edit = { kind: 'stack', layer: left.id, together: [cuff.id], inFrontOf: 'p2' };
  const w = await start(Uint8Array.of(1), 'Arm', 'svg');
  const reached = edit(w.doc, edits[0]);
  const onTop = edit(reached, stack);
  const state = structure(art, onTop.past);
  assert.deepEqual(state.order.slice(state.order.indexOf('p2') + 1, state.order.indexOf('p2') + 3), [
    left.id,
    cuff.id,
  ]);
  assert.deepEqual(state.motion, stroke);
  assert.deepEqual(structure(art, edit(onTop, 'undo').past), structure(art, reached.past));
  assert.throws(() => structure(art, [{ ...stack, together: [left.id] }]), /画序/);
  assert.throws(() => structure(art, [{ ...stack, together: ['p999'] }]), /画序/);
  assert.throws(() => edit(w.doc, { kind: 'motion', motion: { ...stroke, leftInward: 1.2 } }));
});
