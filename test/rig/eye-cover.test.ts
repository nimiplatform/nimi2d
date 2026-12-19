import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, matchBasis, pack, start, unpack } from '../../src/rig/document';
import { checkCoverAtRest, profileMark } from '../../src/rig/eye-cover';
import { buildFigure, exportGLB } from '../../src/rig/stage';
import {
  defaultMotion,
  poseMesh,
  sample,
  structure,
  type Binding,
  type CoveredEye,
  type Edit,
  type Layer,
  type Page,
} from '../../src/rig/rig';
import { reviewFigure } from '../../src/rig/visibility';

// Only the lens composite needs a canvas here. The iris is painted on
// the opaque white rectangle at native resolution.
function texture(w = 0, h = 0, grey = 0, alpha = (x: number, y: number) => 255) {
  let data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) data.set([grey, grey, grey, alpha(x, y)], 4 * (x + y * w));
  const image = {
    width: w,
    height: h,
    getContext: () => ({
      getImageData: () => ({ width: image.width, height: image.height, data: data.slice() }),
      scale: () => {},
      drawImage: (other: HTMLCanvasElement, left: number, top: number) => {
        if (!data.length) data = new Uint8ClampedArray(image.width * image.height * 4);
        const ink = other.getContext('2d')!.getImageData(0, 0, other.width, other.height).data;
        for (let y = 0; y < other.height; y++)
          for (let x = 0; x < other.width; x++) {
            if (left + x < 0 || top + y < 0 || left + x >= image.width || top + y >= image.height) continue;
            const i = 4 * (x + y * other.width);
            if (ink[i + 3]) data.set(ink.subarray(i, i + 4), 4 * (left + x + (top + y) * image.width));
          }
      },
    }),
  };
  return image as unknown as HTMLCanvasElement;
}
test.before(() =>
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => texture() },
  }),
);
test.after(() => Reflect.deleteProperty(globalThis, 'document'));

const bind = (layer: string, settings: Binding): Edit => ({ kind: 'bind', layer, settings });
function portrait(mirror = false) {
  const layers: Layer[] = [];
  function add(name: string, x: number, y: number, w: number, h: number, color = 100) {
    const l = {
      id: 'p' + layers.length,
      name,
      x: mirror ? 200 - x - w : x,
      y,
      w,
      h,
      texture: texture(w, h, color),
    };
    layers.push(l);
    return l;
  }
  const side = mirror ? 'R' : 'L';
  add('body', 50, 100, 100, 94);
  const face = add('face', 50, 10, 100, 100);
  const white = add('eye_' + side + '_sclera', 115, 46, 20, 12, 245);
  const pupil = add('eye_' + side + '_iris', 121, 46, 8, 12, 32);
  const lid = add('eye_' + side + '_closed', 115, 51, 20, 2, 32);
  const lips = add('mouth_closed', 89, 82, 22, 3, 80);
  const mouth = add('mouth_open', 89, 81, 22, 10, 50);
  const object = add('object', 54, 38, 42, 28, 196);
  add('arm_R', 37, 110, 20, 49);
  const page: Page = { w: 200, h: 200, warnings: [], layers };
  const cover: CoveredEye = {
    side: mirror ? 'left' : 'right',
    layer: object.id,
    center: [mirror ? 125 : 75, 52],
  };
  const edits = [bind(face.id, { role: 'face', coveredEye: cover }), bind(object.id, { role: 'stationary' })];
  const figure = (history: Edit[] = edits) => buildFigure(page, structure(page, history));
  return { page, face, white, pupil, lid, lips, mouth, object, cover, edits, figure };
}

test('one real eye can blink on either side of an independently covered socket, with a required author review', () => {
  for (const mirror of [false, true]) {
    const p = portrait(mirror);
    const f = p.figure();
    assert.deepEqual(f.issues, []);
    const notes = reviewFigure(f).join();
    assert.match(notes, mirror ? /左眼.*遮挡/ : /右眼.*遮挡/);
    assert.doesNotMatch(notes, mirror ? /左眼高光未单独分层|左眼虹膜/ : /右眼高光未单独分层|右眼虹膜/);
    assert.match(notes, /未识别角色.臂/);
    const part = f.parts.find((q) => q.layer === p.white)!;
    const opening = (t: number) => poseMesh(part.mesh, part.layer, part.joint, sample(defaultMotion, t), 0);
    assert.notDeepEqual(opening(0), opening(890));
    assert.deepEqual(opening(0), opening(3200));
    assert.match(p.figure([p.edits[1]]).issues.join(), /缺少/);
  }
});
test('a profile uses the painted outer contour, never a fictitious foreground or second eye', async () => {
  for (const mirror of [false, true]) {
    const p = portrait(mirror);
    p.page.layers = p.page.layers.filter((l) => l !== p.object);
    const side = mirror ? 'right' : 'left';
    const mark = { x: mirror ? 47 : 145, y: 47, w: 9, h: 11 };
    const center = profileMark(p.figure([]), side, mark);
    const profile = { side, profile: true, center } satisfies CoveredEye;
    const f = p.figure([bind(p.face.id, { role: 'face', coveredEye: profile })]);
    assert.deepEqual(f.issues, []);
    assert.match(reviewFigure(f).join(), /侧脸/);
    const work = await start(new Uint8Array([71, 82, 30]), 'profile', 'psd');
    const doc = edit(work.doc, bind(p.face.id, { role: 'face', coveredEye: profile }));
    const saved = await unpack(pack({ ...work, basis: p.figure([]).basis, doc }));
    const reopened = p.figure(saved.doc.past);
    assert.deepEqual(reopened.structure.bindings.get(p.face.id)?.coveredEye, profile);
    assert.deepEqual(reopened.issues, []);
    p.face.texture = texture(100, 100, 100, (x, y) => (x < 2 || x >= 98 ? 0 : 255));
    assert.match(p.figure(saved.doc.past).issues.join(), /轮廓/);
    p.face.texture = texture(100, 100, 100);
    assert.throws(() => profileMark(f, side, { ...mark, x: 98 }), /轮廓/);
    assert.throws(() => checkCoverAtRest(f, { ...profile, center: [100, 52] }, p.white), /轮廓/);
    assert.throws(() => checkCoverAtRest(f, profile, { ...p.white, x: mirror ? 115 : 65 }), /侧脸/);
    assert.throws(() =>
      p.figure([
        bind(p.face.id, {
          role: 'face',
          coveredEye: { ...profile, layer: 'p0' },
        }),
      ]),
    );
    p.page.layers = p.page.layers.filter((l) => l !== p.lid);
    assert.match(p.figure([bind(p.face.id, { role: 'face', coveredEye: profile })]).issues.join(), /闭眼线/);
  }
});
test('a face declaration cannot replace a real socket or a complete opaque occluder', () => {
  const p = portrait();
  const check = (c: CoveredEye = p.cover) => checkCoverAtRest(p.figure([]), c, p.white);
  check();
  assert.throws(() => check({ ...p.cover, side: 'left' }));
  assert.throws(() => check({ ...p.cover, center: [125, 52] }));
  assert.throws(() => check({ ...p.cover, center: [71, 3] }));
  assert.throws(() => check({ ...p.cover, layer: p.face.id }));
  assert.throws(() => check({ ...p.cover, layer: p.lid.id }));
  assert.throws(() => p.figure([...p.edits, bind(p.object.id, { role: 'stationary', coveredEye: p.cover })]));
  assert.throws(() =>
    p.figure([...p.edits, bind(p.face.id, { role: 'face', coveredEye: { ...p.cover, layer: 'p99' } })]),
  );
  for (const value of [254, 0]) {
    p.object.texture = texture(42, 28, 196, (x, y) => (x === 13 && y === 10 ? value : 255));
    assert.throws(check, /完整盖住/);
    assert.match(p.figure().issues.join(), /完整盖住/);
  }
  p.page.layers = p.page.layers.map((l) =>
    l === p.object ? { ...l, w: 94, texture: texture(94, 28, 196) } : l,
  );
  assert.throws(check, /另一只眼睛/);
});
test('a real foreground prop can be inspected before binding, but motion that uncovers the socket cannot ship', async () => {
  const p = portrait();
  p.object.x = 64;
  p.object.w = 22;
  p.object.texture = texture(22, 28, 196);
  const unbound = p.figure([p.edits[0]]);
  checkCoverAtRest(unbound, p.cover, p.white);
  assert.match(unbound.issues.join(), /未绑定/);
  const revealed = p.figure();
  assert.match(revealed.issues.join(), /露出眼睛/);
  await assert.rejects(exportGLB(revealed), /露出眼睛/);
  const local = (yaw: number) => p.figure([
    ...p.edits,
    { kind: 'motion', motion: { ...defaultMotion, turn: 0, yaw } },
  ]);
  assert.deepEqual(local(0).issues, []);
  const turned = local(1);
  assert.match(turned.issues.join(), /露出眼睛/);
  await assert.rejects(exportGLB(turned), /露出眼睛/);
  const behind = p.figure([...p.edits, { kind: 'stack', layer: p.object.id, inFrontOf: 'p0' }]);
  assert.match(behind.issues.join(), /脸部前面/);
});
test('the working eye, lid and mouth cannot be hidden, lost or substituted by the prop', () => {
  for (const key of ['pupil', 'white', 'lid', 'lips', 'mouth'] as const) {
    const p = portrait();
    p.page.layers = p.page.layers.filter((l) => l !== p[key]);
    assert.ok(p.figure().issues.length, key);
  }
  const p = portrait();
  p.pupil.texture = texture(8, 12, 245);
  assert.match(p.figure().issues.join(), /虹膜/);
  const q = portrait();
  const under = (layer: Layer) => q.figure([...q.edits, { kind: 'stack', layer: layer.id, inFrontOf: 'p0' }]);
  assert.match(under(q.lid).issues.join(), /闭眼线/);
  assert.match(under(q.mouth).issues.join(), /张口/);
  const still: Edit = { kind: 'motion', motion: { ...defaultMotion, mouth: 0, blink: 0 } };
  for (const fail of [q.lid, q.mouth]) {
    const invalid = q.figure([...q.edits, { kind: 'stack', layer: fail.id, inFrontOf: 'p0' }, still]);
    assert.match(invalid.issues.join(), /闭眼线|张口/);
  }
  assert.deepEqual(q.figure([...q.edits, still]).issues, []);
  assert.match(q.figure([...q.edits, bind(q.white.id, { role: 'white', gain: 0 })]).issues.join(), /注视/);
});
test('a saved single-eye project retains the exact occluder and rechecks it on reopen, undo and redo', async () => {
  const p = portrait();
  const work = await start(new Uint8Array([19, 82, 30]), 'portrait', 'psd');
  const basis = p.figure([]).basis;
  const doc = [p.edits[1], p.edits[0]].reduce((d, op) => edit(d, op), work.doc);
  const saved = await unpack(pack({ ...work, basis, doc }));
  const read = (d: typeof doc) =>
    buildFigure(p.page, structure(p.page, d.past, matchBasis(p.page, saved.basis)), saved.basis);
  assert.deepEqual(read(saved.doc).structure.bindings.get('p1')?.coveredEye, p.cover);
  assert.deepEqual(read(saved.doc).issues, []);
  const undo = edit(saved.doc, 'undo');
  assert.match(read(undo).issues.join(), /缺少/);
  assert.deepEqual(read(edit(undo, 'redo')).issues, []);
  p.object.texture = texture(42, 28, 10, () => 237);
  assert.match(read(saved.doc).issues.join(), /完整盖住/);
});
