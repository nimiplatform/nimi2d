import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, start, pack, unpack } from '../../src/rig/document';
import { buildRevision } from '../../src/rig/project';
import { paintEdit } from '../../src/rig/redraw';
import {
  defaultMotion,
  poseMesh,
  sample,
  structure,
  type Layer,
  type Page,
  type Binding,
} from '../../src/rig/rig';
import { buildFigure, type Figure } from '../../src/rig/stage';

function tile(id: string, name: string, x: number, y: number, w: number, h: number): Layer {
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
    toDataURL: () => 'data:image/png;base64,' + btoa([id, x, y, w, h].join(',')),
  } as unknown as HTMLCanvasElement;
  return { id, name, texture, x, y, w, h };
}

const sleeve = tile('p0', 'sleeve_L', 70, 30, 22, 48);
const page: Page = {
  w: 128,
  h: 144,
  warnings: [],
  layers: [
    sleeve,
    tile('p1', 'arm_L', 76, 39, 12, 45),
    tile('p2', 'sleeve_R', 10, 27, 21, 40),
    tile('p3', 'body', 36, 25, 40, 87),
    tile('p4', 'pin', 72, 36, 4, 6),
  ],
};
const frame: Binding = { role: 'sleeve', side: 'left', pivot: [0.2, 0.16], gain: 0.93 };
const origin = buildFigure(page, structure(page, []));

function checkPoses(before: Figure, after: Figure) {
  assert.deepEqual(before.structure.order, after.structure.order);
  for (const [index, a] of before.parts.entries()) {
    const b = after.parts[index];
    assert.equal(b.layer.id, a.layer.id);
    assert.deepEqual(b.joint.pivot, a.joint.pivot);
    for (const t of [0, 415, 890, 1460, 2200, 3200]) {
      const samplePart = (p: typeof a) =>
        poseMesh(p.mesh, p.layer, p.joint, sample(before.structure.motion, t), 0);
      const old = samplePart(a);
      assert.deepEqual(samplePart(b).slice(0, old.length), old);
    }
  }
}

test('an enlarged paint stroke retains the authored grid through a second stroke, width edits, undo and reopen', async () => {
  const work = await start(Uint8Array.of(4, 2, 1), '线轴', 'psd');
  const textures = new Map<string, HTMLCanvasElement>();
  const doc = edit(
    edit(edit(work.doc, { kind: 'bind', layer: sleeve.id, settings: frame }), {
      kind: 'bind',
      layer: 'p4',
      settings: { role: 'fixed', follow: sleeve.id },
    }),
    { kind: 'motion', motion: { ...defaultMotion, arm: 0.85, drag: 0.9, blinkMs: 270 } },
  );
  const first = tile('p0', sleeve.name, 67, 30, 25, 54);
  const patch = await paintEdit(first, sleeve, frame);
  assert.equal(patch.keepGrid, true);
  textures.set(patch.digest, first.texture);
  const next = edit(doc, patch);
  const latest = buildRevision(origin, next.past, textures).page.layers[0];
  const second = tile('p0', sleeve.name, 67, 28, 27, 56);
  const more = await paintEdit(second, latest, frame);
  textures.set(more.digest, second.texture);
  const reopened = await unpack(pack({ ...work, doc: edit(next, more), basis: origin.basis }));
  const base = buildRevision(origin, doc.past, textures);
  for (const d of [reopened.doc, edit(reopened.doc, 'undo'), edit(edit(reopened.doc, 'undo'), 'redo')]) {
    const current = buildRevision(origin, d.past, textures);
    assert.equal(current.page.layers[0].paintBase, sleeve);
    checkPoses(base, current);
    for (const width of [0.8, 1.2]) {
      const action = { kind: 'bind' as const, layer: sleeve.id, settings: { ...frame, width } };
      checkPoses(
        buildRevision(origin, edit(doc, action).past, textures),
        buildRevision(origin, edit(d, action).past, textures),
      );
    }
  }
});

test('a whole replacement resets the brush frame, and an inserted part cannot borrow one', async () => {
  const redrawn = tile('p0', sleeve.name, 65, 32, 25, 31);
  const extend = tile('p0', sleeve.name, 60, 32, 30, 41);
  const initial = await paintEdit(redrawn, sleeve, frame);
  delete initial.keepGrid;
  const overlay = await paintEdit(extend, redrawn, frame);
  const textures = new Map([
    [initial.digest, redrawn.texture],
    [overlay.digest, extend.texture],
  ]);
  const before = buildRevision(origin, [initial], textures);
  const added = buildRevision(origin, [initial, overlay], textures);
  assert.equal(added.page.layers[0].paintBase?.texture, redrawn.texture);
  checkPoses(before, added);
  const replacement = buildRevision(origin, [initial, overlay, initial], textures);
  assert.equal(replacement.page.layers[0].paintBase, undefined);
  assert.throws(
    () => structure(page, [{ ...overlay, layer: 'p5', insert: { anchor: sleeve.id, position: 'back' } }]),
    /局部补笔/,
  );
  assert.throws(() => structure(page, [{ ...overlay, settings: { role: 'face' } }]), /局部补笔/);
});
