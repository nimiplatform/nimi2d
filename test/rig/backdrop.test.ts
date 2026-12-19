import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addBackdrop, addScenePiece, hasBackdrop } from '../../src/rig/backdrop';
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

// Supply the rasterized selection at the Node canvas boundary. Capture the
// crop before encoding. The native SVG parser and PNG round trip run in Chromium.
test('a clipped support borrows paint only from its own visible islands and keeps holes clear', async (t) => {
  const work = await sample();
  const seat = [170, 67, 42, 255],
    slat = [11, 144, 23, 255];
  const belongs = (x: number, y: number) =>
    (y >= 3 && y < 15 && x >= 12 && x < 20) || (y >= 14 && x >= 8 && x < 24);
  const area = (x: number, y: number) =>
    x >= 2 && x < 29 && ((y >= 6 && y < 9) || (y >= 16 && y < 21)) && !(x === 4 && y === 18);
  const source = tile(32, 24, (x, y) => (belongs(x, y) ? ink : area(x, y) ? (y < 10 ? slat : seat) : paper));
  const before = source.data.slice();
  const hand = 'M2 6h27v3H2Z M2 16h27v5H2Z M4 18h1v1H4Z';
  let selected = area;
  const stop = new Error('end at PNG capture');
  let capture: ImageData | undefined,
    bounds: number[] = [];
  const fake = (key: string, value: unknown) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  fake('CSS', { supports: () => true });
  fake('Path2D', class {});
  fake('document', {
    createElement() {
      const frame = {
        width: 0,
        height: 0,
        getContext: () => ({
          fill: (_path: unknown, rule: string) => assert.equal(rule, 'evenodd'),
          getImageData: () =>
            tile(32, 24, (x, y) => [0, 0, 0, selected(x, y) ? 255 : 0])
              .texture.getContext('2d')!
              .getImageData(0, 0, 32, 24),
          putImageData: (image: ImageData, x: number, y: number) => {
            capture = image;
            bounds = [-x, -y, frame.width, frame.height];
          },
        }),
        toDataURL() {
          throw stop;
        },
      };
      return frame;
    },
  });
  const run = () => addScenePiece(work, source.texture, '座椅', hand);
  await assert.rejects(run, stop);
  assert.ok(capture);
  assert.deepEqual(bounds, [2, 6, 27, 15]);
  for (let i = 0; i < 32 * 24; i++) {
    const x = i % 32,
      y = Math.floor(i / 32);
    const expected = area(x, y) ? (y < 10 ? slat : seat) : [0, 0, 0, 0];
    assert.deepEqual(Array.from(capture.data.subarray(4 * i, 4 * i + 4)), expected);
  }
  selected = () => true;
  await assert.rejects(run, /整幅原画/);
  selected = (x, y) => x >= 13 && x <= 16 && y >= 4 && y <= 8;
  await assert.rejects(run, /挡住/);
  selected = (x, y) => area(x, y) || (x < 3 && y < 2);
  await assert.rejects(run, /未接触/);
  selected = (x, y) => x >= 8 && x < 12 && y >= 6 && y < 9;
  await assert.rejects(run, stop);
  selected = () => false;
  await assert.rejects(run, /可见/);
  assert.deepEqual(source.data, before);
  assert.equal(work.doc.past.length, 0);
});

test('each scene contour must close and belong to this artwork', async () => {
  const work = await sample(),
    source = tile(32, 24, () => paper).texture;
  for (const path of ['', 'M0 0 L2 1', 'M0 0H9M2 2V4Z', 'M0 0H9Z X8Z', 'M0 0Z M4 4H5']) {
    await assert.rejects(addScenePiece(work, source, '椅面', path), /闭合/);
  }
  await assert.rejects(addScenePiece(work, source, ' ', 'M0 0H8V3Z'), /名称/);
  await assert.rejects(addScenePiece(work, tile(33, 24, () => paper).texture, '椅面', 'M0 0H8V3Z'), /画幅/);
});
