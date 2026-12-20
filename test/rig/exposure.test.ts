import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectExposure } from '../../src/rig/agent/exposure';
import { motionDetails } from '../../src/rig/agent/frames';
import { inspectTrails, trailSites, trailPaint } from '../../src/rig/agent/trail';
import { protectInk } from '../../src/rig/agent/patch';
import { hiddenPixels } from '../../src/rig/agent/hidden-paint';
import { paintOwners } from '../../src/rig/agent/paint-owners';
import { edit, pack, start, unpack } from '../../src/rig/document';
import { sourceReview } from '../../src/rig/project';
import { defaultMotion, neutral, poseMesh, structure, type Layer } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

function sheet(id: string, x: number, y: number, w: number, h: number, alpha = (_x: number) => 255): Layer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([61, 40, 30, alpha(i % w)], i * 4);
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data }) }),
  } as unknown as HTMLCanvasElement;
  return { id, name: id, x, y, w, h, texture };
}

async function drawing(layers: Layer[], w = 180, h = 110) {
  const page = { layers, w, h, warnings: [] };
  const figure = buildFigure(page, structure(page, []));
  return {
    ...(await start(Uint8Array.of(1), '层叠', 'psd')),
    figure,
    original: figure,
    basis: figure.basis,
    textures: new Map(),
    page,
  };
}

// Translate known rectangles by exact board pixels. Like two-handed grips,
// the rig can return the same stored vertex array on a second observation.
function slide(figure: ReturnType<typeof buildFigure>, distances: number[]) {
  return figure.parts.map(({ mesh, layer, joint }, k) => {
    const rest = poseMesh(mesh, layer, joint, neutral, 0);
    const away = rest.map((v, i) => (i % 2 ? v : v + distances[k]));
    joint.held = (pose) => (pose.arm ? away : rest);
    return { rest, away };
  });
}

test('the same spot may show another layer after the arm moves; map to paint coordinates, not screen coordinates', async () => {
  const { figure } = await drawing([
    sheet('p0', 8, 15, 60, 40),
    sheet('p1', 15, 20, 20, 20),
    sheet('p2', 35, 20, 20, 20),
  ]);
  const vertices = slide(figure, [6, 70, 70]);
  const crop = { x: 16, y: 22, w: 24, h: 12 };
  const rest = paintOwners(figure, 0, crop, 24, 12);
  assert.equal(rest.labels[0], 2);
  assert.equal(rest.labels[22], 3);
  assert.deepEqual(Array.from(rest.source.keys()), [2, 3]);
  const after = paintOwners(figure, 1460, crop, 48, 24);
  assert.ok(after.labels.every((k) => k === 1));
  assert.deepEqual(after.source.get(1), { count: 48 * 24, left: 10, top: 22, right: 34, bottom: 34 });
  assert.deepEqual(paintOwners(figure, 0, crop, 24, 12), rest);
  assert.notDeepEqual(vertices[0].rest, vertices[0].away);
});

test('a translucent overlap is not attributed to either opaque layer, even at identical colour', async () => {
  const { figure } = await drawing([sheet('p0', 8, 15, 60, 40), sheet('p1', 15, 20, 20, 20, () => 180)]);
  const crop = { x: 10, y: 22, w: 30, h: 12 };
  const owners = paintOwners(figure, 0, crop, 30, 12);
  assert.equal(owners.labels[0], 1);
  assert.equal(owners.labels[13], 0);
  assert.equal(owners.labels[27], 1);
  assert.equal(owners.source.has(2), false);
});

async function repairedSeam(retouch: 'line' | 'dot' | false = false, supported = true) {
  const base = sheet('p0', 0, 0, 80, 80),
    hand = sheet('p1', 20, 12, 34, 56, (x) => (x < 8 ? 0 : 255));
  const paint = (layer: Layer, color: (x: number, y: number) => number) => {
    const ctx = layer.texture.getContext('2d')!;
    const pixels = ctx.getImageData(0, 0, layer.w, layer.h);
    for (let i = 0; i < layer.w * layer.h; i++)
      pixels.data.fill(color(i % layer.w, Math.floor(i / layer.w)), 4 * i, 4 * i + 3);
    if (supported && layer === hand) {
      // A curved hand includes empty pixels between its two protruding
      // edges. The straight version ends at the last painted column.
      for (let y = 0; y < layer.h; y++) if (y % 6 === 0) pixels.data[4 * (y * layer.w + 6) + 3] = 255;
    }
    // Like a real 2D context, return a new RGBA buffer for each read.
    Object.assign(layer.texture, {
      getContext: () => ({ getImageData: () => ({ ...pixels, data: pixels.data.slice() }) }),
    });
  };
  const initial = (x: number) => (x >= 27 && x <= 30 ? 18 : 74);
  paint(base, initial);
  paint(hand, () => 190);
  const original = await drawing([base, hand], 80, 80);
  const layer = sheet('p0', 0, 0, 80, 80);
  paint(layer, (x, y) =>
    retouch && x === 27 && (retouch === 'line' || y !== 40)
      ? 9
      : x >= 31 && x <= 33 && y > 16 && y < 64
        ? 121
        : initial(x),
  );
  const work = await drawing([layer, hand], 80, 80);
  work.original = original.figure;
  work.doc.generated = true;
  work.figure.structure.redraws.set(layer.id, {
    kind: 'redraw',
    layer: layer.id,
    sourceName: layer.name,
    generated: true,
    bounds: [0, 0, 80, 80],
    png: '',
    digest: '0'.repeat(64),
    settings: { role: 'fixed' },
    keepShade: true,
  });
  slide(work.figure, [0, 20]);
  return work;
}

test('a moving repair has separate close-up and paint numbers, and a pose can remove it', async () => {
  const work = await repairedSeam();
  work.figure.parts[1].joint.role = 'arm';
  const source = work.original.page.layers[0].texture;
  const { revealed, contacts } = motionDetails(work, source);
  const trail = revealed.find((area) => area.repairedUnder?.includes('p1'))!;
  assert.equal(trail.reveal, 1);
  assert.ok(trail.detail > trail.reveal);
  assert.equal(contacts[trail.detail - 1], trail);
  assert.equal(revealed[trail.reveal - 1], trail);
  slide(work.figure, [0, 0]);
  assert.deepEqual(motionDetails(work, source).revealed, []);
});

test('only a revealed inner edge takes the local repair by default, leaving the filtering rim and the rest of the patch alone', async () => {
  const work = await repairedSeam();
  const [site] = trailSites(work, 'p0');
  assert.equal(site.cover, 'p1');
  const changes = trailPaint(work, site, false);
  assert.equal(changes.length, 1);
  const at = (x: number) => changes[0].image.data[4 * (80 * 40 + x)];
  assert.deepEqual([27, 28, 29, 30, 31, 32, 33, 34, 48].map(at), [18, 18, 121, 121, 121, 121, 121, 74, 74]);
  assert.throws(() => trailPaint({ ...work, figure: { ...work.figure } }, site, false), /已改变/);
  work.doc.generated = false;
  assert.deepEqual(trailSites(work, 'p0'), []);
});

test('a separate two-layer choice carries a dark original stroke, never an authored change', async () => {
  const work = await repairedSeam();
  const [lower, upper] = trailPaint(work, trailSites(work, 'p0')[0], true);
  const stroke = 4 * (34 * 28 + 7);
  const line = (x: number) => lower.image.data[4 * (80 * 40 + x)];
  // Feather only the band, preserving the visible cloth and the repair.
  assert.equal(line(26), 74);
  assert.ok(18 < line(27) && line(27) < line(28) && line(28) < line(31));
  assert.equal(line(31), 121);
  assert.deepEqual([...upper.image.data.slice(stroke, stroke + 4)], [18, 18, 18, 255]);
  assert.equal(upper.image.data[stroke + 4], 190);
  assert.equal(upper.layer.texture.getContext('2d')!.getImageData(0, 0, 34, 56).data[stroke + 3], 0);
  for (const change of ['line', 'dot'] as const) {
    const altered = await repairedSeam(change);
    assert.throws(() => trailPaint(altered, trailSites(altered, 'p0')[0], true), /轮廓/);
  }
});

test('carrying a stroke after an inner repair leaves the accepted colours intact', async () => {
  const work = await repairedSeam();
  assert.deepEqual(inspectTrails(work).revealed[0].repairedUnder, ['p1']);
  const [inner] = trailPaint(work, trailSites(work, 'p0')[0], false);
  Object.assign(inner.layer.texture, {
    getContext: () => ({ getImageData: () => ({ ...inner.image, data: inner.image.data.slice() }) }),
  });
  const site = trailSites(work, 'p0')[0];
  assert.throws(() => trailPaint(work, site, false), /下层已有补色/);
  const [available] = inspectTrails(work).revealed;
  assert.equal(available.repairedUnder, undefined);
  assert.deepEqual(available.outlineTo, ['p1']);
  const [base, hand] = trailPaint(work, site, true);
  assert.equal(hand.image.data[4 * (34 * 28 + 7) + 3], 255);
  assert.notEqual(base.image.data[4 * (80 * 40 + 27)], 18);
  assert.equal(base.image.data[4 * (80 * 40 + 29)], 121);
  assert.equal(base.image.data[4 * (80 * 40 + 30)], 121);
});

test('an outline transfer proposed by the assistant stays under review until its grouped change is undone', async () => {
  const work = await repairedSeam();
  const layer = work.figure.structure.redraws.get('p0')!;
  const doc = edit(work.doc, {
    kind: 'group',
    changes: [layer, { ...layer, layer: 'p1', sourceName: '前景', outlineFrom: layer.layer }],
  });
  const restored = await unpack(pack({ ...work, doc }));
  const notes = sourceReview({ ...work, doc: restored.doc });
  assert.match(notes.join(), /「p0」.*「前景」/);
  const undo = edit(restored.doc, 'undo');
  assert.deepEqual(sourceReview({ ...work, doc: undo }), []);
  assert.deepEqual(sourceReview({ ...work, doc: edit(undo, 'redo') }), notes);
});

test('a transparent margin in the PNG outside the actual foreground mesh cannot carry a stroke', async () => {
  const work = await repairedSeam(false, false);
  const [site] = trailSites(work, 'p0');
  assert.throws(() => trailPaint(work, site, true), /轮廓/);
  assert.equal(trailPaint(work, site, false).length, 1);
});

function trim(work: Awaited<ReturnType<typeof drawing>>, layer: Layer) {
  work.doc.generated = true;
  const before = layer.texture.getContext('2d')!.getImageData(0, 0, layer.w, layer.h);
  const after = { ...before, data: new Uint8ClampedArray(before.data.length) } as ImageData;
  protectInk(work, layer, before, after);
  return (x: number, y = 20) => [
    ...after.data.slice(4 * (y * before.width + x), 4 * (y * before.width + x + 1)),
  ];
}

test('a wide erase over a moving seam can only cut covered padding, keeping translucent ink and the filtering edge', async () => {
  const arm = sheet('p0', 0, 0, 80, 80, (x) => (x === 8 ? 130 : 255));
  const work = await drawing(
    [arm, sheet('p1', 10, 0, 26, 60), sheet('p2', 36, 0, 18, 60, (x) => (x === 11 ? 254 : 255))],
    80,
    80,
  );
  const at = trim(work, arm);
  assert.deepEqual(at(8), [61, 40, 30, 130]);
  for (const x of [9, 10, 35, 36, 46, 47, 48, 53, 54]) assert.deepEqual(at(x), [61, 40, 30, 255]);
  for (const x of [12, 20, 34, 38, 45, 49]) assert.deepEqual(at(x), [0, 0, 0, 0]);
  assert.deepEqual(at(20, 59), [61, 40, 30, 255]);
});

test('a transparent neighbour does not leave a ring of padding around a moving silhouette', async () => {
  const base = sheet('p0', 0, 0, 80, 80, (x) => (x >= 12 && x < 58 ? 255 : 0));
  const cover = sheet('p1', 12, 0, 23, 80);
  const work = await drawing([base, cover], 80, 80);
  const at = trim(work, base);
  // The outer edge is pure underlap. Only the far side borders the original arm.
  assert.equal(at(12)[3], 0);
  assert.equal(at(33)[3], 0);
  assert.equal(at(34)[3], 255);
  assert.equal(at(35)[3], 255);
});

test('an eraser can still remove added paint outside the original cut', async () => {
  const blank = sheet('p0', 8, 4, 40, 50, (x) => (x < 7 ? 0 : 255));
  const old = await drawing([blank]);
  const touched = sheet('p0', 8, 4, 40, 50);
  const work = await drawing([touched]);
  work.original = old.figure;
  const at = trim(work, touched);
  assert.equal(at(6)[3], 0);
  assert.equal(at(7)[3], 255);
});

test('tracks a moving base under two adjacent covers and uses the real mask, not the bounding box', async () => {
  const work = await drawing([
    sheet('p0', 8, 15, 60, 40),
    sheet('p1', 15, 20, 20, 20),
    sheet('p2', 35, 20, 20, 20),
  ]);
  slide(work.figure, [6, 70, 70]);
  const mask = hiddenPixels(work, 'p0', ['p1', 'p2']);
  assert.equal(mask[30 * work.page.w + 34], 0);
  const result = inspectExposure(work);
  assert.deepEqual(result, [
    {
      base: 'p0',
      covers: ['p1', 'p2'],
      ms: 1460,
      bounds: [21, 20, 40, 20],
      restBounds: [15, 20, 40, 20],
      pixels: 800,
      writablePixels: mask.reduce((sum, v) => sum + v, 0),
      writableBounds: [17, 22, 36, 16],
    },
  ]);
  assert.equal(result[0].writablePixels, 512);
  assert.deepEqual(inspectExposure(work), result);
});

test('keeps distinct patches from the same pair separate and reports an unwritable narrow contact', async () => {
  const work = await drawing([
    sheet('p0', 8, 15, 70, 40),
    sheet('p1', 15, 20, 60, 20, (x) => (x < 16 || x >= 57 ? 255 : 0)),
  ]);
  slide(work.figure, [0, 90]);
  const hits = inspectExposure(work);
  assert.deepEqual(
    hits.map((p) => p.bounds),
    [
      [15, 20, 16, 20],
      [72, 20, 3, 20],
    ],
  );
  assert.ok(hits[0].writablePixels > 0);
  assert.equal(hits[1].writablePixels, 0);
  assert.equal(hits[1].writableBounds, undefined);
});

test('an opaque layer between two moving sheets owns the reveal while the base stays covered', async () => {
  const work = await drawing([
    sheet('p0', 8, 15, 70, 40),
    sheet('p1', 15, 20, 20, 20),
    sheet('p2', 15, 20, 20, 20),
    sheet('p3', 48, 20, 20, 20, () => 80),
  ]);
  slide(work.figure, [12, 12, 12, 12]);
  assert.deepEqual(inspectExposure(work), []);
  const second = await drawing(work.page.layers);
  slide(second.figure, [0, 80, 0, 80]);
  const hits = inspectExposure(second);
  assert.deepEqual(
    hits.map(({ base, covers }) => [base, covers]),
    [['p1', ['p2']]],
  );
  assert.deepEqual(hits[0].bounds, [95, 20, 20, 20]);
});

test('the original arm motion uncovers a painted torso without changing the source or inferring a defect', async () => {
  const work = await drawing(
    [sheet('p0', 62, 5, 43, 42), sheet('p1', 26, 30, 94, 120), sheet('p2', 108, 40, 28, 142)],
    180,
    210,
  );
  const { page } = work;
  const figure = buildFigure(
    page,
    structure(page, [
      { kind: 'bind', layer: 'p0', settings: { role: 'face' } },
      { kind: 'bind', layer: 'p1', settings: { role: 'body' } },
      { kind: 'bind', layer: 'p2', settings: { role: 'arm' } },
      { kind: 'motion', motion: { ...defaultMotion, arm: 1, turn: 0, drag: 0 } },
    ]),
  );
  const [hit] = inspectExposure({ ...work, figure });
  assert.equal(hit.base, 'p1');
  assert.deepEqual(hit.covers, ['p2']);
  assert.ok(hit.writablePixels > 0 && hit.writablePixels < hit.pixels);
  assert.equal(hit.restBounds[0], 108);
  assert.equal(hit.restBounds[2], 12);
});

test('downsampling a wide drawing does not rescale shared neutral and motion buffers', async () => {
  const work = await drawing([sheet('p0', 600, 150, 160, 90), sheet('p1', 660, 180, 60, 45)], 1800, 1000);
  const held = slide(work.figure, [0, 110]);
  const original = structuredClone(held);
  const first = inspectExposure(work);
  assert.equal(first.length, 1);
  assert.ok(first[0].writablePixels > 0);
  assert.deepEqual(held, original);
  assert.deepEqual(inspectExposure(work), first);
});

test('a thin stroke and a translucent cover leave no fully hidden region', async () => {
  const work = await drawing([
    sheet('p0', 8, 15, 70, 40),
    sheet('p1', 15, 20, 55, 20, (x) => (x === 0 ? 255 : 145)),
  ]);
  slide(work.figure, [0, 90]);
  assert.deepEqual(inspectExposure(work), []);
});

test('the largest distinct reveals take precedence over repeated small ones', async () => {
  const islands = Array.from({ length: 8 }, (_, i) => sheet('p' + (i + 1), 10 + i * 20, 20, 5 + i, 12));
  const work = await drawing([sheet('p0', 5, 10, 175, 40), ...islands], 370);
  slide(work.figure, [0, ...islands.map(() => 180)]);
  const hits = inspectExposure(work);
  assert.deepEqual(
    hits.map((p) => p.pixels),
    [144, 132, 120, 108, 96, 84],
  );
  assert.deepEqual(
    hits.map((p) => p.covers[0]),
    ['p8', 'p7', 'p6', 'p5', 'p4', 'p3'],
  );
});

async function automaticSeam(
  mode?: 'thin' | 'glint' | 'edited' | 'faded' | 'dot' | 'third' | 'mixed' | 'blocked' | 'tint',
) {
  const page = (current: boolean) => {
    const base = sheet('p0', 0, 0, 80, 80);
    const upper = sheet('p1', 18, 12, 34, 56);
    for (const layer of [base, upper]) {
      const image = layer.texture.getContext('2d')!.getImageData(0, 0, layer.w, layer.h);
      for (let i = 0; i < layer.w * layer.h; i++) {
        const x = layer.x + i % layer.w;
        const y = layer.y + Math.floor(i / layer.w);
        const ridge = 27 <= x && x <= (mode === 'thin' ? 27 : 29) && (mode !== 'dot' || y === 40);
        const stroke = mode === 'glint' ? 250 : 18;
        if (layer === base) {
          image.data.fill(ridge ? stroke : 74, 4 * i, 4 * i + 3);
          if (current && mode === 'edited' && x === 27) image.data[i * 4] = 17;
          if (current && mode === 'tint' && x === 25) image.data[i * 4] = 73;
        } else if (x < 28) image.data.fill(0, 4 * i, 4 * i + 4);
        else if (mode === 'faded' && x === 28) image.data[i * 4 + 3] = 254;
        else if (mode === 'mixed' && current && x === 28) image.data[i * 4] = 70;
      }
      Object.assign(layer.texture, {
        getContext: () => ({ getImageData: () => ({ ...image, data: image.data.slice() }) }),
      });
    }
    const layers = [base, upper];
    if (mode === 'third') layers.push(sheet('p2', 27, 0, 1, 80, () => 150));
    if (mode === 'blocked') layers.push(sheet('p2', 25, 0, 1, 80));
    return drawing(layers, 80, 80);
  };
  const original = await page(false), work = await page(true);
  work.original = original.figure;
  work.doc.generated = true;
  slide(work.figure, [0, 2, 0]);
  return work;
}

test('a duplicated contour can travel with its occluder without a prior paid fill', async () => {
  const work = await automaticSeam();
  const { sites, revealed } = inspectTrails(work);
  assert.equal(sites.length, 1);
  const site = sites[0];
  assert.ok(site.requiresOutline);
  assert.equal(site.writable.length, 0);
  assert.deepEqual(revealed[0].outlineTo, ['p1']);
  assert.equal(revealed[0].repairedUnder, undefined);
  assert.throws(() => trailPaint(work, site, false), /轮廓/);
  const [under, top] = trailPaint(work, site, true);
  const before = [under, top].map(({ layer }) =>
    layer.texture.getContext('2d')!.getImageData(0, 0, layer.w, layer.h).data);
  const at = (x: number, y = 40) => 4 * (y * 80 + x);
  const hand = (x: number, y = 40) => 4 * ((y - 12) * 34 + x - 18);
  assert.equal(top.image.data[hand(27) + 3], 255);
  assert.equal(top.image.data[hand(27)], 18);
  assert.equal(before[1][hand(27) + 3], 0);
  for (const x of [27, 28, 29]) {
    assert.equal(under.image.data[at(x)], 74);
    assert.equal(before[0][at(x)], 18);
  }
  assert.equal(under.image.data[at(30)], 74);
  for (let y = 12; y < 68; y++) for (let x = 18; x < 52; x++) {
    const i = at(x, y), j = hand(x, y);
    const original = before[1][j + 3] ? before[1][j] : before[0][i];
    const displayed = top.image.data[j + 3] ? top.image.data[j] : under.image.data[i];
    assert.equal(displayed, original);
  }
  work.doc.generated = false;
  assert.equal(trailSites(work, 'p0').length, 0);
});

test('a missing copy, edited pigment, glint or obstructed bank cannot seed an outline move', async () => {
  for (const choice of ['thin', 'edited', 'tint', 'glint', 'faded', 'dot', 'mixed', 'third', 'blocked'] as const) {
    const work = await automaticSeam(choice);
    const before = work.figure.parts[0].map.getContext('2d')!.getImageData(0, 0, 80, 80);
    assert.equal(trailSites(work, 'p0').length, 0, choice);
    assert.deepEqual(work.figure.parts[0].map.getContext('2d')!.getImageData(0, 0, 80, 80).data, before.data);
  }
});
