import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addBackdrop, hasBackdrop } from '../../src/rig/backdrop';
import { edit, start } from '../../src/rig/document';
import { buildRevision } from '../../src/rig/project';
import { type Layer, type Redraw, structure } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

function tile(w: number, h: number, color: (x: number, y: number) => number[]) {
  const data = new Uint8ClampedArray(4 * w * h);
  for (let i = 0; i < w * h; i++) data.set(color(i % w, Math.floor(i / w)), 4 * i);
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
  } as unknown as HTMLCanvasElement;
  return { data, texture };
}

const paper = [178, 214, 230, 255],
  ink = [45, 20, 76, 255];

async function sample(background?: Layer) {
  const layers = [
    { id: 'p0', name: 'body', x: 8, y: 14, w: 16, h: 10, texture: tile(16, 10, () => ink).texture },
    { id: 'p1', name: 'face_base', x: 12, y: 3, w: 8, h: 12, texture: tile(8, 12, () => ink).texture },
  ];
  if (background) layers.unshift(background);
  const page = { layers, w: 32, h: 24, warnings: [] };
  const model = structure(
    page,
    background ? [{ kind: 'bind', layer: background.id, settings: { role: 'stationary' } }] : [],
  );
  const figure = buildFigure(page, model);
  return {
    ...(await start(Uint8Array.of(1, 2), '原画', 'psd')),
    figure,
    original: figure,
    basis: figure.basis,
    page,
    textures: new Map(),
  };
}

test('only a full opaque scene counts as the backdrop, regardless of its name', async () => {
  const prop = {
    id: 'p4',
    name: 'Door',
    x: 0,
    y: 0,
    w: 32,
    h: 24,
    texture: tile(32, 24, () => paper).texture,
  };
  const work = await sample(prop);
  assert.equal(hasBackdrop(work), true);
  await assert.rejects(addBackdrop(work, prop.texture), /已有背景/);
  assert.equal(hasBackdrop(await sample({ ...prop, w: 31 })), false);
  const open = tile(32, 24, (x) => (x === 12 ? [0, 0, 0, 0] : paper));
  assert.equal(hasBackdrop(await sample({ ...prop, texture: open.texture })), false);
});

test('an inserted background survives rebinding, while undo permits adding it again', async () => {
  const work = await sample();
  const patch: Redraw = {
    kind: 'redraw',
    layer: 'p2',
    sourceName: '旧名',
    generated: true,
    keepShade: true,
    bounds: [0, 0, 32, 24],
    digest: 'a'.repeat(64),
    png: 'AQID',
    insert: { anchor: 'p0', position: 'back' },
    settings: { role: 'stationary' },
  };
  const textures = new Map([[patch.digest, tile(32, 24, () => paper).texture]]);
  const doc = edit(edit(work.doc, patch), { kind: 'bind', layer: 'p2', settings: { role: 'fixed' } });
  const figure = buildRevision(work.original, doc.past, textures);
  assert.equal(figure.parts[0].joint.role, 'fixed');
  assert.equal(hasBackdrop({ ...work, doc, figure, textures }), true);
  const undone = edit(edit(doc, 'undo'), 'undo');
  const restored = buildRevision(work.original, undone.past, textures);
  assert.equal(hasBackdrop({ ...work, doc: undone, figure: restored, textures }), false);
});

test('reject incomplete, displaced, unrelated or fully covered source pages', async () => {
  const work = await sample();
  assert.equal(hasBackdrop(work), false);
  await assert.rejects(
    addBackdrop(work, tile(32, 24, (x) => (x === 11 ? [0, 0, 0, 254] : paper)).texture),
    /透明/,
  );
  await assert.rejects(addBackdrop(work, tile(31, 24, () => paper).texture), /画幅/);
  await assert.rejects(addBackdrop(work, tile(32, 24, () => paper).texture), /不符/);
  const covered = await sample({
    id: 'p7',
    name: 'room',
    x: 0,
    y: 0,
    w: 32,
    h: 24,
    texture: tile(32, 24, (x, y) => (x === 2 && y === 2 ? [0, 0, 0, 0] : paper)).texture,
  });
  await assert.rejects(addBackdrop(covered, tile(32, 24, () => paper).texture), /可见背景/);
  assert.equal(work.doc.past.length, 0);
});

test('extend real background colour over the original cut without repainting visible pixels or mutating on encoding failure', async () => {
  const work = await sample();
  const source = tile(32, 24, (x, y) =>
    x === 0 && y === 0
      ? [0, 128, 255, 255]
      : (x >= 12 && x < 20 && y >= 3 && y < 15) || (x >= 8 && x < 24 && y >= 14)
        ? ink
        : paper,
  );
  const before = source.data.slice();
  let layer: ImageData | undefined;
  const failed = new Error('PNG encoding interrupted');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => ({
        getContext: () => ({
          putImageData: (data: ImageData) => {
            layer = data;
          },
        }),
        toDataURL() {
          throw failed;
        },
      }),
    },
  });
  try {
    await assert.rejects(addBackdrop(work, source.texture), failed);
    assert.ok(layer);
    assert.deepEqual([...layer.data.subarray(0, 4)], [0, 128, 255, 255]);
    for (let p = 1; p < 32 * 24; p++) assert.deepEqual([...layer.data.subarray(4 * p, 4 * p + 4)], paper);
    assert.deepEqual(source.data, before);
    assert.equal(work.doc.revision, 1);
    assert.equal(hasBackdrop(work), false);
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
});
