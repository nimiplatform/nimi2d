import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { applyChoices, propose } from '../../src/rig/agent/reconcile';
import { sourceStroke } from '../../src/rig/agent/source-stroke';
import { paintOwners } from '../../src/rig/agent/paint-owners';
import { addAccessory, addBackdrop, addScenePiece, hasBackdrop, propContact } from '../../src/rig/backdrop';
import { edit, pack, start, unpack } from '../../src/rig/document';
import { pixels } from '../../src/rig/artwork';
import { buildRevision, revise } from '../../src/rig/project';
import { makeRedraw, readRedraws } from '../../src/rig/redraw';
import { poseMesh, sample, structure, type Layer } from '../../src/rig/rig';
import { buildFigure, type Figure } from '../../src/rig/stage';

// Node supplies the mask and pixel codec. The application crops, binds,
// archives and replays the resulting material.
const width = 80,
  height = 64;
type Ink = (x: number, y: number) => number[];
const transparent = [0, 0, 0, 0],
  skin = [186, 152, 100, 255],
  metal = [31, 30, 36, 255];
class Sheet {
  data = new Uint8ClampedArray();
  constructor(
    public width = 0,
    public height = 0,
  ) {}
  paint(fn: Ink) {
    this.data = new Uint8ClampedArray(this.width * this.height * 4);
    for (let i = 0; i < this.width * this.height; i++)
      this.data.set(fn(i % this.width, Math.floor(i / this.width)), 4 * i);
    return this as unknown as HTMLCanvasElement;
  }
  getContext() {
    return {
      getImageData: () => ({ width: this.width, height: this.height, data: this.data.slice() }),
      putImageData: (src: ImageData, x: number, y: number) => {
        this.paint((u, v) => {
          const i = 4 * ((v - y) * src.width + u - x);
          return [...src.data.slice(i, i + 4)];
        });
      },
      drawImage: (image: Sheet) => {
        this.data = image.data.slice();
      },
      fill: (_: unknown, rule: string) => {
        assert.equal(rule, 'evenodd');
        this.paint(selection);
      },
    };
  }
  toDataURL() {
    const bytes = Buffer.alloc(32 + this.data.length);
    bytes.set(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
    bytes.writeUInt32BE(this.width, 16);
    bytes.writeUInt32BE(this.height, 20);
    bytes.set(this.data, 32);
    return 'data:image/png;base64,' + bytes.toString('base64');
  }
}

const rim: Ink = (x, y) =>
  x >= 36 && x < 60 && y >= 12 && y < 27 && (x < 43 || x >= 59 || y === 12 || y === 26) ? metal : transparent;
let selection = rim;
test.before(() => {
  Object.assign(globalThis, {
    CSS: { supports: () => true },
    Path2D: class {},
    document: { createElement: () => new Sheet() },
    Image: class extends Sheet {
      src = '';
      get naturalWidth() {
        return this.width;
      }
      get naturalHeight() {
        return this.height;
      }
      async decode() {
        const buffer = await resolveObjectURL(this.src)!.arrayBuffer(),
          view = new DataView(buffer);
        this.width = view.getUint32(16);
        this.height = view.getUint32(20);
        this.data = new Uint8ClampedArray(buffer, 32);
      }
    },
  });
});
test.after(() => {
  for (const key of ['CSS', 'Path2D', 'document', 'Image']) Reflect.deleteProperty(globalThis, key);
});
const path = 'M36 12H60V27H36Z M43 13H59V26H43Z';
async function setup(prop = rim, hand = false) {
  const layer = (id: string, name: string, x: number, y: number, w: number, h: number): Layer => ({
    id,
    name,
    x,
    y,
    w,
    h,
    texture: new Sheet(w, h).paint(() => skin),
  });
  const page = {
    w: width,
    h: height,
    layers: [layer('p0', 'body', 12, 31, 28, 26), layer('p1', 'face', 16, 5, 25, 28)],
    warnings: [],
  };
  if (hand) page.layers.push(layer('p2', 'hand_L', 42, 31, 8, 23));
  const original = buildFigure(page, structure(page, []));
  const source = new Sheet(width, height).paint((x, y) =>
    page.layers.some((l) => x >= l.x && x < l.x + l.w && y >= l.y && y < l.y + l.h)
      ? skin
      : prop(x, y)[3]
        ? metal
        : [65, 82, 100, 255],
  );
  const work = {
    ...(await start(Uint8Array.of(1, 2), 'portrait', 'psd', true)),
    page,
    basis: original.basis,
    original,
    figure: original,
    textures: new Map(),
  };
  return { work, source };
}
const at = (f: Figure, id: string, t: number) => {
  const p = f.parts.find((p) => p.layer.id === id)!;
  return poseMesh(p.mesh, p.layer, p.joint, sample(f.structure.motion, t), 0);
};

function owners(figure: Figure, ms: number) {
  const { labels } = paintOwners(figure, ms, { x: 0, y: 0, w: width, h: height }, width, height);
  return (x: number, y: number) => figure.parts[labels[y * width + x] - 1]?.layer.id;
}

test('a foreground rail stops the torso crossing its rim and exposes the retreating edge for review', async (t) => {
  selection = (x, y) => (x >= 3 && x < 59 && y >= 34 && y < 45 ? metal : transparent);
  t.after(() => {
    selection = rim;
  });
  const { work, source } = await setup(selection);
  const outline = 'M3 34H59V45H3Z';
  const behind = await addScenePiece(work, source, 'rail', outline);
  const next = await addScenePiece(work, source, 'rail', outline, 'p0');
  assert.deepEqual(next.figure.structure.order, ['p0', 'p2', 'p1']);
  const review = propContact(next.figure, 'p2', [60, 950, 1460, 2200]);
  assert.ok(review.gapPx > 0 && review.retreatPx >= review.gapPx);
  assert.deepEqual(review.vacatedBy, ['p0']);
  assert.ok(review.behindPx > 0);
  assert.equal(review.overPx, 0);
  const old = owners(behind.figure, review.ms),
    moved = owners(next.figure, review.ms);
  const rest = owners(next.figure, 0);
  const [x, y] = review.xy!;
  assert.equal(rest(x, y), 'p0');
  assert.equal(moved(x, y), undefined);
  let stopped = 0;
  for (let v = 34; v < 45; v++)
    for (let u = 3; u < 59; u++) {
      if (old(u, v) === 'p0' && moved(u, v) === 'p2') stopped++;
      assert.equal(rest(u, v), u >= 12 && u < 40 ? 'p0' : 'p2');
    }
  assert.equal(stopped, review.behindPx);
  await assert.rejects(addScenePiece(work, source, 'rail', outline, 'p9'), /现有图层/);
  const saved = await unpack(pack(next));
  const textures = await readRedraws(work.page, saved.doc.past);
  const undo = edit(saved.doc, 'undo');
  assert.deepEqual(buildRevision(work.original, undo.past, textures).structure.order, ['p0', 'p1']);
  const again = buildRevision(work.original, edit(undo, 'redo').past, textures);
  assert.deepEqual(again.structure.order, next.figure.structure.order);
  assert.deepEqual(propContact(again, 'p2', review.sampledMs), review);
  const [choice] = propose(work, next, work).choices;
  const kept = await applyChoices(work, next, work, [choice.id]);
  assert.deepEqual(kept.figure.structure.order, next.figure.structure.order);
});

test('a body dividing a foreground stroke cannot strand its far edge or donate skin', async (t) => {
  t.after(() => {
    selection = rim;
  });
  selection = (x, y) => x >= 4 && x <= 40 && y >= 36 && y < 40 ? metal : transparent;
  const { work, source } = await setup(selection);
  const next = await addScenePiece(work, source, 'rail', 'M4 36H41V40H4Z', 'p0');
  const { layer } = next.figure.parts.find((p) => p.layer.id === 'p2')!;
  const data = pixels(layer.texture);
  const at = (x: number) => {
    const i = 4 * ((37 - layer.y) * data.width + x - layer.x);
    return [...data.data.slice(i, i + 4)];
  };
  assert.deepEqual(at(40), metal);
  assert.deepEqual(at(5), metal);
  for (let x = 12; x < 40; x++) assert.deepEqual(at(x), transparent);
  // An actual cut in the drawing still blocks colour propagation.
  selection = (x, y) => ((x >= 4 && x < 15) || x === 40) && y >= 36 && y < 40 ? metal : transparent;
  await assert.rejects(
    addScenePiece(work, source, 'two rails', 'M4 36H15V40H4Z M40 36H41V40H40Z', 'p0'),
    /缺少可见笔触/,
  );
});

test('a support behind a moving hand fills only its own paint and keeps a real opening', async (t) => {
  selection = (x, y) =>
    ((x >= 35 && x < 68 && y >= 40 && y < 49) || (x >= 38 && x < 47 && y >= 16 && y < 40)) &&
    !(x >= 57 && x < 61 && y >= 43 && y < 46)
      ? metal
      : transparent;
  t.after(() => {
    selection = rim;
  });
  const { work, source } = await setup(selection, true);
  const original = pack(work),
    before = pixels(source).data;
  const outline = 'M35 40H38V16H47V40H68V49H35Z M57 43H61V46H57Z';
  const next = await addScenePiece(work, source, 'handle', outline, 'p0');
  assert.deepEqual(next.figure.structure.order, ['p0', 'p3', 'p1', 'p2']);
  const rest = owners(next.figure, 0);
  assert.equal(rest(39, 24), 'p1');
  assert.equal(rest(45, 44), 'p2');
  assert.equal(rest(58, 44), undefined);
  const review = propContact(next.figure, 'p3', [60, 950, 1460, 2200]);
  assert.ok(review.overPx > 0 && review.revealedPx > 0);
  const moved = owners(next.figure, review.ms);
  assert.equal(moved(58, 44), undefined);
  const piece = next.figure.parts[1].layer,
    data = pixels(piece.texture).data;
  for (let i = 0; i < data.length; i += 4)
    if (data[i + 3]) assert.deepEqual([...data.subarray(i, i + 4)], metal);
  for (const ms of review.sampledMs)
    for (const layer of work.page.layers)
      assert.deepEqual(at(next.figure, layer.id, ms), at(work.figure, layer.id, ms));
  assert.deepEqual(pack(work), original);
  assert.deepEqual(pixels(source).data, before);
});
test('the author can restore a separate background without disturbing later motion edits', async () => {
  const { work, source } = await setup();
  const before = pixels(source).data;
  const next = await addBackdrop(work, source);
  assert.equal(hasBackdrop(work), false);
  assert.equal(hasBackdrop(next), true);
  await assert.rejects(addBackdrop(next, source), /已有背景/);
  const timed = await revise(work, [
    { kind: 'motion', motion: { ...work.figure.structure.motion, blinkMs: 230 } },
  ]);
  const [scene] = propose(work, next, timed).choices;
  assert.equal(scene.label, '原画背景');
  assert.equal(scene.conflict, false);
  const accepted = await applyChoices(work, next, timed, [scene.id]);
  assert.deepEqual(accepted.figure.structure.motion, timed.figure.structure.motion);
  assert.deepEqual(accepted.figure.structure.order, ['p2', 'p0', 'p1']);
  for (const id of ['p0', 'p1'])
    assert.deepEqual(at(accepted.figure, id, 1460), at(timed.figure, id, 1460));
  assert.deepEqual(at(accepted.figure, 'p2', 0), at(accepted.figure, 'p2', 1460));
  const saved = await unpack(pack(accepted));
  const textures = await readRedraws(work.page, saved.doc.past);
  const undo = edit(saved.doc, 'undo');
  const prior = buildRevision(work.original, undo.past, textures);
  assert.deepEqual(prior.structure.order, timed.figure.structure.order);
  const reopened = buildRevision(work.original, edit(undo, 'redo').past, textures);
  assert.deepEqual(reopened.structure.order, accepted.figure.structure.order);
  assert.deepEqual(reopened.structure.motion, timed.figure.structure.motion);
  assert.deepEqual(pixels(source).data, before);
  const rearranged = await revise(work, [{ kind: 'stack', layer: 'p0', inFrontOf: 'p1' }]);
  await assert.rejects(applyChoices(work, next, rearranged, [scene.id]), /底层/);
  // The proposal may itself have moved the old bottom before adding the scene.
  const both = await addBackdrop(rearranged, source);
  await assert.rejects(applyChoices(work, both, work, [scene.id]), /画序/);
  const all = propose(work, both, work).choices.map((c) => c.id);
  const kept = await applyChoices(work, both, work, all);
  assert.deepEqual(kept.figure.structure.order, ['p2', 'p1', 'p0']);
});

test('a recovered moving contour cannot also appear on the restored backdrop', async () => {
  const { work, source } = await setup((x, y) =>
    (x === 40 && y >= 36 && y <= 54) || y === 50 ? metal : transparent,
  );
  const body = work.page.layers[0];
  const texture = new Sheet(29, 26).paint((x, y) => {
    if (x < 28) return x === 27 && y === 10 ? transparent : skin;
    if (y >= 5 && y <= 14) return metal;
    if (y === 15) return [...metal.slice(0, 3), 240];
    return y === 16 ? skin : transparent;
  });
  const recovered = await revise(work, [
    await makeRedraw({ ...body, w: 29, texture }, body, { role: 'body' }, true, true),
  ]);
  const before = pack(recovered);
  const next = await addBackdrop(recovered, source);
  const decisions = propose(work, next, work).choices;
  assert.equal(decisions.length, 1, 'the new backing depends on the recovered edge');
  assert.match(decisions[0].label, /原画背景/);
  const applied = await applyChoices(work, next, work, [decisions[0].id]);
  assert.deepEqual(pixels(applied.page.layers.find(l => l.id === body.id)!.texture).data, pixels(texture).data);
  assert.ok(hasBackdrop(applied));
  const saved = await unpack(pack(next));
  const updated = {
    ...next,
    doc: saved.doc,
    figure: buildRevision(work.original, saved.doc.past, await readRedraws(work.page, saved.doc.past)),
  };
  assert.deepEqual(propose(work, updated, work).choices, decisions);
  const repaint = await revise(work, [
    await makeRedraw({ ...body, texture: new Sheet(body.w, body.h).paint(() => metal) },
      body, { role: 'body' }, true, true),
  ]);
  assert.equal(propose(work, next, repaint).choices[0].conflict, true);
  const data = pixels(next.figure.parts[0].map).data;
  const atPixel = (x: number, y: number) => {
    const i = 4 * (y * width + x);
    return [...data.subarray(i, i + 4)];
  };
  // The earlier contour still needs a backing, even if later shortened.
  assert.notDeepEqual(atPixel(39, 41), skin);
  assert.notDeepEqual(atPixel(40, 41), metal);
  // A partial edge, a different brush colour and a crossing line on the
  // stationary sheet are not proof of recovered opaque foreground ink.
  for (const y of [46, 47, 48, 54]) assert.deepEqual(atPixel(40, y), metal);
  for (let x = 40; x < width; x++) assert.deepEqual(atPixel(x, 50), metal);
  assert.deepEqual(at(next.figure, body.id, 1460), at(recovered.figure, body.id, 1460));
  assert.deepEqual(pack(recovered), before);
  const prop = await revise(recovered, [{ kind: 'bind', layer: body.id, settings: { role: 'stationary' } }]);
  const still = await addBackdrop(prop, source);
  const i = 4 * (41 * width + 40);
  assert.deepEqual([...pixels(still.figure.parts[0].map).data.subarray(i, i + 4)], metal);
});

test('a one-pixel hollow frame follows the face without duplicating visible skin', async () => {
  const { work, source } = await setup();
  const original = pack(work);
  const next = await addAccessory(work, source, 'frame', path, 'p1');
  const saved = await unpack(pack(next));
  const textures = await readRedraws(work.page, saved.doc.past);
  const reopened = buildRevision(work.original, saved.doc.past, textures);
  const layer = reopened.parts[0].layer;
  assert.equal(layer.id, 'p2');
  assert.equal(reopened.structure.bindings.get(layer.id)?.follow, 'p1');
  const cut = pixels(layer.texture);
  const rgba = (x: number, y: number) => {
    const i = 4 * ((y - layer.y) * cut.width + x - layer.x);
    return [...cut.data.slice(i, i + 4)];
  };
  assert.equal(layer.x, 41);
  assert.deepEqual(rgba(52, 20), transparent);
  assert.deepEqual(rgba(59, 20), metal);
  assert.deepEqual(rgba(47, 12), metal);
  for (const time of [0, 720, 1460, 2300, 3200]) {
    for (const id of ['p0', 'p1']) assert.deepEqual(at(reopened, id, time), at(work.figure, id, time));
    assert.deepEqual(at(reopened, layer.id, time), at(next.figure, layer.id, time));
  }
  assert.notDeepEqual(at(reopened, layer.id, 0), at(reopened, layer.id, 1460));
  assert.deepEqual(at(reopened, layer.id, 0), at(reopened, layer.id, 3200));
  const undo = edit(saved.doc, 'undo');
  assert.equal(buildRevision(work.original, undo.past, textures).parts.length, 2);
  assert.equal(edit(undo, 'redo').past.length, saved.doc.past.length);
  assert.deepEqual(pack(work), original);
  await assert.rejects(addAccessory(next, source, 'again', path, 'p1'));
});

test('the original cut and later edits both protect ink when an accessory moves', async () => {
  const { work, source } = await setup();
  const face = work.page.layers[1];
  const texture = new Sheet(38, face.h).paint((u, v) => {
    if (u === 23 && v === 10) return transparent;
    if (u === 32 && v === 7) return [175, 30, 25, 255];
    return u < face.w ? skin : transparent;
  });
  const repair = await makeRedraw({ ...face, w: 38, texture }, face, { role: 'face' }, false, true);
  const edited = await revise(work, [repair]);
  const next = await addAccessory(edited, source, 'frame', path, 'p1');
  const cut = next.figure.parts[0].layer;
  assert.equal(cut.x, 41);
  const alpha = (x: number, y: number) => pixels(cut.texture).data[4 * ((y - cut.y) * cut.w + x - cut.x) + 3];
  assert.equal(alpha(47, 12), 255);
  assert.equal(alpha(48, 12), 0);
  assert.equal(alpha(49, 12), 255);
  const retained = next.page.layers[1];
  assert.deepEqual(pixels(retained.texture).data, pixels(texture).data);
});

test('the selected artwork and the actual parent must agree for every piece', async () => {
  const { work, source } = await setup();
  for (const target of ['p0', 'p3', ''])
    await assert.rejects(addAccessory(work, source, 'rim', path, target));
  const wrong = new Sheet(width, height).paint(() => metal);
  const manual = { ...work, doc: { ...work.doc, generated: false } };
  const paired = await addAccessory(manual, source, 'rim', path, 'p1');
  assert.equal(paired.figure.parts[0].joint.follow, 'p1');
  await assert.rejects(addAccessory(manual, wrong, 'rim', path, 'p1'));
  const stationary = await revise(work, [{ kind: 'bind', layer: 'p1', settings: { role: 'stationary' } }]);
  await assert.rejects(addAccessory(stationary, source, 'rim', path, 'p1'));
  await assert.rejects(
    addAccessory(
      work,
      new Sheet(width - 1, height).paint(() => skin),
      'rim',
      path,
      'p1',
    ),
  );
  await assert.rejects(addAccessory(work, wrong, 'rim', path, 'p1'));
  await assert.rejects(addAccessory(work, source, 'rim', 'M1 1', 'p1'));
  selection = (x, y) => (x < 4 && y < 4 ? metal : rim(x, y));
  try {
    await assert.rejects(addAccessory(work, source, 'rim', path, 'p1'));
  } finally {
    selection = rim;
  }
});

test('the fitted rim projects with the cheeks while independent rigid bindings keep their own motion', async () => {
  const { work, source } = await setup();
  const next = await addAccessory(work, source, 'rim', path, 'p1');
  const original = next.doc.past.at(-1)!;
  assert.ok(original.kind === 'redraw');
  const { accessory, ...rigid } = original;
  assert.equal(accessory, true);
  const asProp = buildRevision(work.original, [rigid], next.textures);
  const rebind = (role: 'fixed' | 'stationary', follow?: string) =>
    buildRevision(
      work.original,
      [original, { kind: 'bind', layer: original.layer, settings: { role, follow } }],
      next.textures,
    );
  const body = rebind('fixed', 'p0'),
    released = rebind('stationary');
  const part = next.figure.parts[0],
    face = next.figure.parts.find((p) => p.layer.id === 'p1')!;
  for (const t of [0, 620, 910, 1460, 2200, 3200]) {
    const pose = sample(next.figure.structure.motion, t);
    const projected = poseMesh(part.mesh, part.layer, face.joint, pose, 0);
    assert.deepEqual(at(next.figure, original.layer, t), projected);
    assert.deepEqual(at(released, original.layer, t), at(released, original.layer, 0));
  }
  assert.notDeepEqual(at(asProp, original.layer, 1460), at(next.figure, original.layer, 1460));
  assert.notDeepEqual(at(body, original.layer, 1460), at(next.figure, original.layer, 1460));
  assert.throws(() =>
    buildRevision(work.original, [{ ...original, settings: { role: 'stationary' } }], next.textures),
  );
});

test('a proposed accessory stays separate from timing and needs review after a change to its parent', async () => {
  const { work, source } = await setup();
  const fitted = await addAccessory(work, source, '镜框', path, 'p1');
  const proposed = await revise(fitted, [
    { kind: 'motion', motion: { ...work.figure.structure.motion, blinkMs: 270 } },
  ]);
  const author = await revise(work, [
    { kind: 'motion', motion: { ...work.figure.structure.motion, blinkMs: 180 } },
  ]);
  const edits = propose(work, proposed, author).choices;
  const ink = edits.find((c) => c.id.startsWith('art.'))!;
  assert.equal(ink.conflict, false);
  assert.match(ink.label, /镜框.*跟随face/);
  assert.equal(edits.find((c) => c.id === 'motion.blinkMs')!.conflict, true);
  const result = await applyChoices(work, proposed, author, [ink.id]);
  assert.equal(result.figure.structure.motion.blinkMs, 180);
  assert.equal(result.figure.structure.additions.get('p2')?.accessory, true);
  assert.equal(result.figure.structure.bindings.get('p2')?.follow, 'p1');
  assert.equal(await applyChoices(work, proposed, result, [ink.id]), result);
  const altered = await revise(work, [{ kind: 'bind', layer: 'p1', settings: { role: 'face', gain: 0.8 } }]);
  const changed = propose(work, proposed, altered).choices.find((c) => c.id === ink.id)!;
  assert.equal(changed.conflict, true);
});

test('a reference stroke moves from an accepted backdrop in one reversible edit and respects later paint', async (t) => {
  const mark = (x: number, y: number) => x === 40 && y >= 36 && y < 46;
  // Supply the same rasterized path to the canvas boundary in each case.
  // The two opaque patches have disjoint support and integer origins.
  class Brush extends Sheet {
    getContext() {
      return {
        ...super.getContext(),
        fill: () => this.paint((x, y) => mark(x, y) ? metal : transparent),
        createImageData: (w: number, h: number) =>
          ({ width: w, height: h, data: new Uint8ClampedArray(4 * w * h) }),
        drawImage: (src: Sheet, left = 0, top = 0) => {
          if (!this.data.length) this.paint(() => transparent);
          for (let p = 0; p < src.width * src.height; p++) {
            if (!src.data[4 * p + 3]) continue;
            const i = left + p % src.width + (top + Math.floor(p / src.width)) * this.width;
            this.data.set(src.data.subarray(4 * p, 4 * p + 4), 4 * i);
          }
        },
      };
    }
  }
  const { createElement } = document;
  t.after(() => { Object.assign(document, { createElement }); });
  Object.assign(document, { createElement: () => new Brush() });
  const { work, source } = await setup((x, y) => mark(x, y) || x === 47 ? metal : transparent);
  const scene = await addBackdrop(work, source);
  const back = scene.figure.parts[0].layer;
  const move = (input = scene, image = source, id = 'p0') =>
    sourceStroke(input, input.page.layers.find((l) => l.id === id)!, image, 'M40 36H41V46H40Z', []);
  const before = pack(scene);
  const next = await move();
  const row = next.doc.past.at(-1)!;
  assert.ok(row.kind === 'group');
  assert.deepEqual(row.changes.map((op) => op.kind === 'redraw' && [op.layer, op.outlineFrom]), [
    ['p0', back.id], [back.id, undefined],
  ]);
  const saved = await unpack(pack(next));
  const textures = await readRedraws(work.page, saved.doc.past);
  const reopened = buildRevision(work.original, saved.doc.past, textures);
  const paint = pixels(reopened.parts[0].map).data;
  const prior = pixels(back.texture).data;
  for (let p = 0; p < width * height; p++) {
    const sample = paint.subarray(4 * p, 4 * p + 4);
    if (mark(p % width, Math.floor(p / width))) assert.deepEqual([...sample], [65, 82, 100, 255]);
    else assert.deepEqual(sample, prior.subarray(4 * p, 4 * p + 4));
  }
  const body = reopened.parts.find((part) => part.layer.id === 'p0')!.layer;
  const i = 4 * (40 - body.x + (40 - body.y) * body.w);
  assert.deepEqual([...pixels(body.texture).data.subarray(i, i + 4)], metal);
  assert.deepEqual(edit(saved.doc, 'undo').past, scene.doc.past);
  assert.deepEqual(pack(scene), before);
  assert.equal(propose(scene, next, scene).choices.length, 1);
  await assert.rejects(move(next), /原画笔触/);
  for (const id of [back.id, 'p0']) {
    const shaded = await revise(scene, [{ kind: 'shade', stain: { layers: [id], shade: 0.8 } }]);
    await assert.rejects(move(shaded), /调色/);
  }
  const retouch = new Sheet(width, height).paint((x, y) => {
    const p = 4 * (x + y * width);
    return x === 40 && y === 43 ? skin : [...prior.subarray(p, p + 4)];
  });
  const painted = await revise(scene, [
    await makeRedraw({ ...back, texture: retouch }, back, { role: 'stationary' }, false, true),
  ]);
  await assert.rejects(move(painted), /已修改/);
  await assert.rejects(move(scene, new Sheet(width, height).paint(() => skin)), /原画笔触/);
  await assert.rejects(move(scene, new Sheet(width, height).paint(() => transparent)), /透明/);
  await assert.rejects(move(scene, source, 'p1'), /分区/);
});
