import { test } from 'node:test';
import assert from 'node:assert/strict';
import { edit, matchBasis, pack, start, unpack, type Basis } from '../../src/rig/document';
import { buildRevision } from '../../src/rig/project';
import { defaultMotion, neutral, poseMesh, slot, structure, triangulate, type Layer, type Page, type Redraw } from '../../src/rig/rig';
import { paintedTriangles } from '../../src/rig/seam';
import { folded } from '../../src/rig/crop';
import { buildFigure } from '../../src/rig/stage';

function drawing(edge: boolean, cutoff = 14, colour = 45, size = 16) {
  const width = size, height = size;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const alpha = x + y <= cutoff ? 255 : edge && x === 8 && y === 8 ? 64 : 0;
      data.set([colour, 0, 0, alpha], (y * width + x) * 4);
    }
  const texture = {
    width,
    height,
    getContext: () => ({ getImageData: () => ({ width, height, data: data.slice() }) }),
  } as unknown as HTMLCanvasElement;
  const layer: Layer = { id: 'p0', name: 'mark', x: 10, y: 10, w: width / 2, h: height / 2, texture };
  const page: Page = {
    layers: [layer, { ...layer, id: 'p1', name: 'cloth', x: 30 }],
    w: 60, h: 50, warnings: [],
  };
  return { page, image: { width, height, data }, texture };
}

const initial = drawing(true).page;
const saved = buildFigure(initial, structure(initial, [])).basis;
const restore = (page: Page, basis: Basis) =>
  buildFigure(page, structure(page, [], matchBasis(page, basis)), basis);

test('a full hull retains the authored grid while only painted triangles move and render', async () => {
  const { page, image } = drawing(false, 9, 45, 10);
  const current = buildFigure(page, structure(page, []));
  const source = structuredClone(current.basis);
  const grid = triangulate(page.layers[0], image.data, image.width, image.height);
  assert.ok(folded(grid, new Float32Array(grid.rest)));
  source.layers[0].mesh = grid;
  const file = await start(Uint8Array.of(2, 4), 'diagonal.svg', 'svg');
  const { basis, doc } = await unpack(pack({ ...file, basis: source }));
  const loaded = restore(page, basis);
  assert.deepEqual(loaded.parts[0].mesh, current.parts[0].mesh);
  assert.equal(loaded.parts[0].mesh.rest, basis.layers[0].mesh.rest);
  assert.equal(loaded.parts[0].mesh.uv, basis.layers[0].mesh.uv);
  const moved = edit(doc, { kind: 'motion', motion: { ...defaultMotion, turn: 0.3 } });
  const changed = buildRevision(loaded, moved.past, new Map());
  assert.equal(changed.structure.motion.turn, 0.3);
  assert.deepEqual(changed.parts[0].mesh, current.parts[0].mesh);
  const reopened = await unpack(pack({ ...file, doc: edit(moved, 'undo'), basis: changed.basis }));
  assert.deepEqual(reopened.basis, source);
  assert.deepEqual(restore(page, reopened.basis).parts[0].mesh, current.parts[0].mesh);
  const shifted = drawing(false, 4, 45, 10);
  assert.throws(() => restore(shifted.page, reopened.basis), /存档网格/);
});

test('a saved subset must cover the ink with unique ordered grid triangles', () => {
  const { page } = drawing(false, 32);
  const basis = buildFigure(page, structure(page, [])).basis;
  for (const damage of ['single', 'hole', 'duplicate', 'flipped', 'wrong point', 'shifted', 'coarse']) {
    const copy = structuredClone(basis);
    const { triangles: t, rest, uv } = copy.layers[0].mesh;
    if (damage === 'single') t.length = 3;
    if (damage === 'hole') t.splice(Math.floor(t.length / 6) * 3, 3);
    if (damage === 'duplicate') t.push(t[0], t[1], t[2]);
    if (damage === 'flipped') [t[1], t[2]] = [t[2], t[1]];
    if (damage === 'wrong point') {
      uv[0] += 1 / 16;
      rest[0] += 0.5;
    }
    if (damage === 'shifted') rest[0] += 0.125;
    if (damage === 'coarse') copy.layers[0].mesh = {
      uv: [0, 0, 1, 0, 0, 1, 1, 1],
      rest: [10, 10, 18, 10, 10, 18, 18, 18],
      triangles: [0, 2, 1, 2, 3, 1],
    };
    assert.throws(() => restore(page, copy), /存档网格/, damage);
  }
});

test('a new soft fringe must touch a covered edge and amount to less than one opaque texel', () => {
  const base = drawing(false).page;
  const basis = buildFigure(base, structure(base, [])).basis;
  const reopen = (samples: number[][]) => {
    const { page, image } = drawing(false);
    for (const [x, y, alpha] of samples) image.data[4 * (y * image.width + x) + 3] = alpha;
    return restore(page, basis);
  };
  assert.deepEqual(reopen([[8, 8, 128], [9, 8, 64]]).parts[0].mesh, basis.layers[0].mesh);
  assert.throws(() => reopen([[8, 8, 128], [9, 8, 128]]), /存档网格/);
  assert.throws(() => reopen([[14, 14, 1]]), /存档网格/);
});

test('an antialiased boundary moving by one texel preserves the saved triangles across motion edits', async () => {
  const { page, image } = drawing(false);
  const mesh = saved.layers[0].mesh;
  assert.ok(paintedTriangles(mesh, image).length < mesh.triangles.length);
  const work = await start(Uint8Array.of(9, 2, 5), 'drawing.svg', 'svg');
  const bytes = pack({ ...work, basis: saved });
  for (let i = 0; i < 2; i++) {
    const { basis } = await unpack(bytes);
    const loaded = restore(page, basis);
    const next = buildRevision(
      loaded,
      [{ kind: 'motion', motion: { ...defaultMotion, arm: 0.7 } }],
      new Map(),
    );
    assert.deepEqual(loaded.parts[0].mesh, mesh);
    assert.deepEqual(next.parts[0].mesh, mesh);
    assert.equal(image.data[4 * (8 * image.width + 8) + 3], 0);
  }
});

test('a displaced or empty surface and degenerate saved triangles still fail closed', () => {
  assert.throws(() => restore(drawing(false, 6).page, structuredClone(saved)), /存档网格/);
  assert.throws(() => restore(drawing(false, -1).page, structuredClone(saved)), /未覆盖可见图层/);
  for (const field of ['rest', 'uv'] as const) {
    const basis = structuredClone(saved);
    const mesh = basis.layers[0].mesh;
    const [a, b] = mesh.triangles;
    mesh[field][b * 2] = mesh[field][a * 2];
    mesh[field][b * 2 + 1] = mesh[field][a * 2 + 1];
    assert.throws(() => restore(initial, basis), /存档网格/);
  }
});

test('repainting the same contour retains the mesh while changing alpha rebuilds the affected layer only', () => {
  const figure = restore(initial, structuredClone(saved));
  const change: Redraw = {
    kind: 'redraw',
    layer: 'p0',
    sourceName: 'mark',
    generated: false,
    bounds: [10, 10, 8, 8],
    png: 'aQ==',
    digest: 'd'.repeat(64),
    settings: figure.basis.layers[0].binding,
    keepShade: true,
  };
  const revise = (texture: HTMLCanvasElement) =>
    buildRevision(figure, [change], new Map([[change.digest, texture]]));
  const shade = drawing(true, 14, 91);
  const coloured = revise(shade.texture);
  assert.equal(coloured.parts[0].map, shade.texture);
  assert.deepEqual(coloured.parts[0].mesh, figure.parts[0].mesh);
  const shorter = revise(drawing(false, 6).texture);
  assert.ok(shorter.parts[0].mesh.triangles.length < figure.parts[0].mesh.triangles.length);
  assert.deepEqual(shorter.parts[1].mesh, figure.parts[1].mesh);
});

function coat(edge: number, seamInset = 0, colour = 40): Page {
  const piece = (id: string, name: string, x: number, y: number, w: number, h: number): Layer => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const u = i % w;
      const alpha = id === 'p2' && u <= seamInset ? (u === seamInset ? edge : 0) : 255;
      data.set([colour, 42, 55, alpha], i * 4);
    }
    const texture = {
      width: w,
      height: h,
      getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
    } as unknown as HTMLCanvasElement;
    return { id, name, x, y, w, h, texture };
  };
  return {
    w: 170,
    h: 180,
    warnings: [],
    layers: [
      piece('p0', 'face', 65, 5, 40, 50),
      piece('p1', 'body', 40, 40, 90, 115),
      piece('p2', 'sleeve_L', 108, 50, 42, 99),
      piece('p3', 'sleeve_R', 20, 50, 43, 99),
    ],
  };
}

test('the authored seam survives a rasterizer crossing the 128 alpha boundary and motion-only edits', async () => {
  const original = coat(128);
  const created = buildFigure(original, structure(original, []));
  const work = await start(Uint8Array.of(3, 9), 'coat.svg', 'svg');
  const { basis } = await unpack(pack({ ...work, basis: created.basis }));
  const expected = created.parts[2].joint.seam!;
  assert.ok(expected.some((v) => v > 0 && v < 1));
  assert.deepEqual(basis.layers[2].seam, Array.from(expected));
  const page = coat(127);
  const imported = buildFigure(page, structure(page, []));
  assert.notDeepEqual(imported.parts[2].joint.seam, expected);
  const loaded = restore(page, basis);
  assert.deepEqual(loaded.parts[2].joint.seam, expected);
  const moved = buildRevision(
    loaded,
    [{ kind: 'motion', motion: { ...defaultMotion, turn: -0.5, arm: 0.8 } }],
    new Map(),
  );
  assert.deepEqual(moved.parts[2].joint.seam, expected);
  const without = structuredClone(basis);
  delete without.layers[2].seam;
  const measured = restore(page, without);
  assert.deepEqual(measured.parts[2].joint.seam, imported.parts[2].joint.seam);
  assert.equal(measured.basis.layers[2].seam, undefined);
});

test('pruning transparent faces leaves the sleeve seam on the authored vertices', () => {
  const page = coat(128);
  const sleeve = page.layers[2];
  const image = sleeve.texture.getContext('2d')!.getImageData(0, 0, sleeve.w, sleeve.h);
  for (let y = 30; y < 67; y++) {
    for (let x = 20; x < image.width; x++) image.data[(y * image.width + x) * 4 + 3] = 0;
  }
  Object.assign(sleeve.texture, { getContext: () => ({ getImageData: () => image }) });
  const { basis } = buildFigure(page, structure(page, []));
  const raw = triangulate(sleeve, image.data, image.width, image.height);
  const source = structuredClone(basis);
  source.layers[2].mesh = raw;
  const prior = source.layers[2].seam!;
  prior.fill(0.35);
  const loaded = restore(page, source);
  assert.ok(loaded.parts[2].mesh.triangles.length < raw.triangles.length);
  assert.deepEqual(loaded.parts[2].joint.seam, Float32Array.from(prior));
});

test('the selected arm keeps its side across the centreline, recuts, save and undo', async () => {
  const page = coat(255);
  const crossed = { ...page.layers[2], id: 'p4', name: 'arm_R', x: 95, y: 70 };
  page.layers.push(crossed);
  const base = buildFigure(page, structure(page, []));
  const work = await start(Uint8Array.of(4, 2, 8), 'crossed.svg', 'svg');
  const doc = edit(work.doc, { kind: 'bind', layer: 'p4', settings: { role: 'arm', side: 'right' } });
  const saved = await unpack(pack({ ...work, doc, basis: base.basis }));
  const restored = restore(page, saved.basis);
  const current = buildRevision(restored, saved.doc.past, new Map());
  assert.equal(base.parts[4].joint.dir, 1);
  assert.equal(current.parts[4].joint.dir, -1);
  assert.deepEqual(current.parts[4].joint.pivot, current.parts[3].joint.pivot);
  const position = (part: (typeof current.parts)[number], leftInward: number, rightInward: number) =>
    poseMesh(part.mesh, part.layer, part.joint, { ...neutral, leftInward, rightInward }, 0);
  for (const i of [3, 4]) {
    const p = current.parts[i];
    assert.deepEqual(position(p, 0.3, 0), position(p, 0, 0));
    assert.notDeepEqual(position(p, 0, 0.3), position(p, 0, 0));
  }
  assert.deepEqual(position(current.parts[2], 0, 0.3), position(current.parts[2], 0, 0));
  const mirrored = { ...page, layers: page.layers.map((p) => (p.id === 'p4' ? { ...p, x: 18 } : p)) };
  assert.equal(buildFigure(mirrored, structure(mirrored, saved.doc.past)).parts[4].joint.dir, -1);
  const without = edit(saved.doc, 'undo');
  assert.equal(buildRevision(restored, without.past, new Map()).parts[4].joint.dir, 1);
  assert.equal(buildRevision(restored, edit(without, 'redo').past, new Map()).parts[4].joint.dir, -1);
  const reset = edit(saved.doc, { kind: 'bind', layer: 'p4', settings: { role: 'fixed' } });
  assert.equal(buildRevision(restored, reset.past, new Map()).parts[4].joint.side, undefined);
  for (const bad of [
    { role: 'fixed', side: 'left' },
    { role: 'eye', side: 'right' },
    { role: 'arm', side: 'viewer-left' },
  ])
    assert.equal(slot.safeParse(bad).success, false);
  assert.throws(
    () => structure(page, [{ kind: 'bind', layer: 'p4', settings: { role: 'body', side: 'left' } }]),
    /左右侧/,
  );
});

test('a crossing leg keeps its selected anatomy through save and undo without moving the take', async () => {
  const page = coat(255);
  page.layers[0].x = 100;
  const leg = { ...page.layers[1], id: 'p4', name: 'leg', x: 67, y: 110, w: 30, h: 69 };
  page.layers.push(leg);
  const original = buildFigure(page, structure(page, []));
  const work = await start(Uint8Array.of(1, 7, 3), 'pose.svg', 'svg');
  assert.equal(original.parts[4].joint.dir, -1);
  const settings = slot.parse({ role: 'leg', side: 'left' });
  const doc = edit(work.doc, { kind: 'bind', layer: 'p4', settings });
  const saved = await unpack(pack({ ...work, doc, basis: original.basis }));
  const restored = restore(page, saved.basis);
  const take = buildRevision(restored, saved.doc.past, new Map());
  assert.equal(take.parts[4].joint.dir, 1);
  const pose = { ...neutral, turn: -0.7, arm: 0.6, leftInward: 0.35 };
  for (const [i, p] of original.parts.entries()) {
    const next = take.parts[i];
    assert.deepEqual(
      poseMesh(next.mesh, next.layer, next.joint, pose, 0),
      poseMesh(p.mesh, p.layer, p.joint, pose, 0),
    );
  }
  const undo = edit(saved.doc, 'undo');
  assert.equal(buildRevision(restored, undo.past, new Map()).parts[4].joint.dir, -1);
  assert.equal(buildRevision(restored, edit(undo, 'redo').past, new Map()).parts[4].joint.dir, 1);
  assert.throws(
    () =>
      structure(page, [
        { kind: 'bind', layer: 'p4', settings: { role: 'leg', side: 'left', cut: 'bottom' } },
      ]),
    /画面下缘/,
  );
});

test('changing the sleeve side recomputes only that shoulder and keeps the original basis intact', () => {
  const page = coat(255);
  const original = buildFigure(page, structure(page, []));
  const changed = buildRevision(
    original,
    [{ kind: 'bind', layer: 'p2', settings: { role: 'sleeve', side: 'right' } }],
    new Map(),
  );
  assert.notDeepEqual(changed.parts[2].joint.seam, original.parts[2].joint.seam);
  assert.deepEqual(changed.parts[3].joint.seam, original.parts[3].joint.seam);
  assert.equal(original.basis.layers[2].binding.side, undefined);
  assert.equal(changed.parts[2].joint.dir, -1);
});

test('sleeve colour keeps the binding, an actual recut or width edit solves the changed sleeve only', () => {
  const first = coat(128);
  const created = buildFigure(first, structure(first, []));
  const reopened = restore(coat(127), structuredClone(created.basis));
  const paint = (page: Page) => {
    const patch: Redraw = {
      kind: 'redraw',
      layer: 'p2',
      sourceName: 'sleeve_L',
      generated: false,
      bounds: [108, 50, 42, 99],
      png: 'aQ==',
      digest: '1'.repeat(64),
      settings: { role: 'sleeve' },
      keepShade: true,
    };
    return buildRevision(reopened, [patch], new Map([[patch.digest, page.layers[2].texture]]));
  };
  const original = created.parts[2].joint.seam;
  assert.deepEqual(paint(coat(127, 0, 170)).parts[2].joint.seam, original);
  const next = coat(127, 8);
  const recut = paint(next);
  assert.notDeepEqual(recut.parts[2].joint.seam, original);
  assert.deepEqual(recut.parts[2].joint.seam, buildFigure(next, structure(next, [])).parts[2].joint.seam);
  assert.deepEqual(recut.parts[3].joint.seam, created.parts[3].joint.seam);
  const wider = buildRevision(
    reopened,
    [{ kind: 'bind', layer: 'p2', settings: { role: 'sleeve', width: 1.4 } }],
    new Map(),
  );
  assert.notDeepEqual(wider.parts[2].joint.seam, original);
  assert.equal(wider.parts[2].joint.seam!.length * 2, wider.parts[2].mesh.rest.length);
  assert.deepEqual(wider.parts[3].joint.seam, created.parts[3].joint.seam);
});

test('portable seam weights must belong to this sleeve and match its mesh and range', async () => {
  const page = coat(128);
  const { basis } = buildFigure(page, structure(page, []));
  const work = await start(Uint8Array.of(1, 3), 'coat.svg', 'svg');
  for (const corrupted of ['short', 'long', 'negative', 'overflow', 'wrong layer']) {
    const copy = structuredClone(basis);
    const seam = copy.layers[2].seam!;
    if (corrupted === 'short') seam.pop();
    if (corrupted === 'long') seam.push(0.5);
    if (corrupted === 'negative') seam[0] = -0.01;
    if (corrupted === 'overflow') seam[0] = 1.01;
    if (corrupted === 'wrong layer') copy.layers[0].seam = copy.layers[0].mesh.rest.filter((_, i) => i % 2 === 0).fill(0.5);
    await assert.rejects(unpack(pack({ ...work, basis: copy })), corrupted);
  }
});

function portrait(alpha: number, line = 3): Page {
  const page = coat(128);
  for (const [i, name] of ['eye_L_lashes', 'eye_L_closed'].entries()) {
    const w = 14, h = 6;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let x = 0; x < w; x++) {
      data[4 * ((line - 1) * w + x) + 3] = alpha;
      data[4 * (line * w + x) + 3] = 255;
    }
    const texture = {
      width: w,
      height: h,
      getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
    } as unknown as HTMLCanvasElement;
    page.layers.push({ id: 'p' + (4 + i), name, x: 88, y: 20, w, h, texture });
  }
  return page;
}

test('reopened lashes follow the authored eyelid, and repainting the lid updates that curve', async () => {
  const page = portrait(64);
  const first = buildFigure(page, structure(page, []));
  const offsets = first.parts[4].joint.eyelid!;
  assert.equal(offsets.length, 14);
  assert.deepEqual(first.basis.layers[5].eyelid, Array.from(offsets));
  const work = await start(Uint8Array.of(1, 3), 'portrait.svg', 'svg');
  const { basis } = await unpack(pack({ ...work, basis: first.basis }));
  const different = portrait(125);
  const opened = restore(different, basis);
  assert.deepEqual(opened.parts[4].joint.eyelid, offsets);
  const unsaved = structuredClone(basis);
  delete unsaved.layers[5].eyelid;
  assert.notDeepEqual(restore(different, unsaved).parts[4].joint.eyelid, offsets);
  const patch: Redraw = {
    kind: 'redraw',
    layer: 'p5',
    sourceName: 'eye_L_closed',
    generated: false,
    bounds: [88, 20, 14, 6],
    png: 'aQ==',
    digest: '2'.repeat(64),
    settings: { role: 'blink' },
    keepShade: true,
  };
  const changed = portrait(125, 4);
  const painted = buildRevision(opened, [patch], new Map([[patch.digest, changed.layers[5].texture]]));
  assert.notDeepEqual(painted.parts[4].joint.eyelid, offsets);
  assert.deepEqual(painted.parts[4].joint.eyelid, buildFigure(changed, structure(changed, [])).parts[4].joint.eyelid);
  assert.deepEqual(painted.parts[2].joint.seam, opened.parts[2].joint.seam);
  const misplaced = structuredClone(basis);
  misplaced.layers[4].eyelid = Array.from(offsets);
  assert.throws(() => restore(different, misplaced), /闭眼曲线/);
  basis.layers[5].eyelid!.pop();
  assert.throws(() => restore(different, basis), /闭眼曲线/);
  basis.layers[5].eyelid!.push(0.6);
  await assert.rejects(unpack(pack({ ...work, basis })));
});
