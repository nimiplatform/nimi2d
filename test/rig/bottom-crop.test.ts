import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bottomCrop } from '../../src/rig/crop';
import { edit, matchBasis, pack, start, unpack } from '../../src/rig/document';
import {
  defaultMotion,
  poseMesh,
  sample,
  structure,
  type Edit,
  type Layer,
  type Page,
} from '../../src/rig/rig';
import { rasterize } from '../../src/rig/seam';
import { buildFigure, type Figure } from '../../src/rig/stage';
import { reviewFigure } from '../../src/rig/visibility';

function portrait() {
  const layers: Layer[] = [];
  const paint = (name: string, x: number, y: number, w: number, h: number) => {
    const data = new Uint8ClampedArray(4 * w * h).fill(255);
    const texture = {
      width: w,
      height: h,
      getContext: () => ({ getImageData: () => ({ width: w, height: h, data }) }),
    } as unknown as HTMLCanvasElement;
    layers.push({ id: 'p' + layers.length, name, x, y, w, h, texture });
    return data;
  };
  paint('face', 56, 8, 54, 52);
  const body = paint('body', 44, 52, 86, 128);
  // The trunk is not a single silhouette. The hand covers a horizontal gap
  // in its pigment and two independent pieces of clothing share the cut.
  body.fill(0, 4 * 86 * 80, 4 * 86 * 85);
  paint('sleeve_R', 21, 75, 50, 105);
  paint('arm_L', 114, 106, 54, 74);
  paint('hand', 42, 126, 94, 14);
  return { w: 180, h: 180, layers, warnings: [] } as Page;
}

const pin: Edit = {
  kind: 'group',
  changes: [
    { kind: 'bind', layer: 'p2', settings: { role: 'sleeve', cut: 'bottom' } },
    { kind: 'bind', layer: 'p3', settings: { role: 'arm', cut: 'bottom' } },
  ],
};

function pose(f: Figure, id: string, ms: number) {
  const { layer, mesh, joint } = f.parts.find((p) => p.layer.id === id)!;
  const m = f.structure.motion;
  return poseMesh(mesh, layer, joint, sample(m, ms), m.leftCorrection);
}

test('only a connected, visibly cropped torso can suggest a shared lower cut', () => {
  const page = portrait();
  const original = buildFigure(page, structure(page, []));
  assert.deepEqual(bottomCrop(original), ['p2', 'p3']);
  assert.doesNotMatch(reviewFigure(original).join(), /腿/);
  assert.ok(original.parts.every((p) => !p.joint.hem));
  const broken = portrait();
  broken.layers.pop();
  assert.deepEqual(bottomCrop(buildFigure(broken, structure(broken, []))), []);
  for (const variant of [
    { ...page, h: 181 },
    { ...page, layers: [...page.layers, { ...page.layers[0], id: 'p5', name: 'leg_L' }] },
  ])
    assert.deepEqual(bottomCrop(buildFigure(variant, structure(variant, []))), []);
  assert.throws(
    () => structure(page, [{ kind: 'bind', layer: 'p1', settings: { role: 'body', cut: 'bottom' } }]),
    /下缘/,
  );
});

test('a backdrop stored last only blocks the bottom constraint when it is actually in front', () => {
  const page = portrait();
  page.layers.push({ ...page.layers[1], id: 'p5', name: 'backdrop' });
  const scene: Edit = { kind: 'bind', layer: 'p5', settings: { role: 'stationary' } };
  const cover = buildFigure(page, structure(page, [scene, pin]));
  assert.match(cover.issues.join(), /离开画面下缘/);
  const behind: Edit = { kind: 'stack', layer: 'p5', inFrontOf: 'p0' };
  const visible = buildFigure(page, structure(page, [scene, pin, behind]));
  assert.doesNotMatch(visible.issues.join(), /离开画面下缘/);
  assert.deepEqual(bottomCrop(visible), ['p2', 'p3']);
  assert.deepEqual(
    visible.parts.filter((p) => p.joint.hem).map((p) => p.layer.id),
    ['p2', 'p3'],
  );
});

test('constrain only the cut, retaining actual swing and contact through a full take', () => {
  const page = portrait();
  const motion: Edit = { kind: 'motion', motion: { ...defaultMotion, arm: 1, turn: 1 } };
  const original = buildFigure(page, structure(page, [motion]));
  const held = buildFigure(page, structure(page, [motion, pin]));
  let excursion = 0;
  for (let t = 0; t <= 3200; t += 40) {
    assert.deepEqual(pose(held, 'p4', t), pose(original, 'p4', t));
    const edge = new Uint8Array(page.w);
    for (const p of held.parts) {
      const { mesh, layer, map } = p;
      const xy = pose(held, layer.id, t);
      if (p.joint.cut) {
        assert.ok(p.joint.hem);
        for (let k = 0; k < xy.length; k += 2) {
          if (mesh.rest[k + 1] === page.h) assert.equal(xy[k + 1], page.h);
          excursion = Math.max(excursion, Math.abs(xy[k] - mesh.rest[k]));
        }
      }
      rasterize(
        { mesh, xy, image: map.getContext('2d')!.getImageData(0, 0, map.width, map.height) },
        { x: 0, y: page.h - 1, w: page.w, h: 1 },
        page.w,
        1,
        (i) => {
          edge[i] = 1;
        },
      );
    }
    assert.ok(edge.slice(edge.indexOf(1), edge.lastIndexOf(1) + 1).every(Boolean));
  }
  assert.ok(excursion > 3);
  assert.notDeepEqual(pose(original, 'p3', 1460), pose(held, 'p3', 1460));
  assert.deepEqual(pose(original, 'p3', 0), pose(held, 'p3', 0));
});

test('assignment reopens and undoes as one edit, then releases either side independently', async () => {
  const page = portrait();
  const original = buildFigure(page, structure(page, []));
  const work = await start(new Uint8Array([1, 2]), 'Half portrait', 'psd', true);
  const reopen = async (doc: typeof work.doc) => {
    const back = await unpack(pack({ ...work, doc, basis: original.basis }));
    const f = buildFigure(page, structure(page, back.doc.past, matchBasis(page, back.basis!)), back.basis);
    return { f, doc: back.doc };
  };
  const held = await reopen(edit(work.doc, pin));
  const undone = await reopen(edit(held.doc, 'undo'));
  const redone = await reopen(edit(undone.doc, 'redo'));
  const release = await reopen(edit(redone.doc, { kind: 'bind', layer: 'p3', settings: { role: 'arm' } }));
  assert.deepEqual(pose(undone.f, 'p3', 900), pose(original, 'p3', 900));
  assert.deepEqual(pose(redone.f, 'p3', 900), pose(held.f, 'p3', 900));
  assert.deepEqual(pose(release.f, 'p3', 900), pose(original, 'p3', 900));
  assert.deepEqual(pose(release.f, 'p2', 900), pose(held.f, 'p2', 900));
});

test('an incompatible turn does not switch between a folded hem and a free trajectory', () => {
  const page = portrait();
  const motion: Edit = { kind: 'motion', motion: { ...defaultMotion, arm: 1, turn: 1, leftInward: 1 } };
  const free = buildFigure(page, structure(page, [motion]));
  const held = buildFigure(page, structure(page, [motion, pin]));
  assert.match(held.issues.join(), /翻折/);
  for (const t of [0, 440, 900, 1460, 1660, 2450, 3200]) {
    assert.deepEqual(pose(held, 'p3', t), pose(free, 'p3', t));
  }
});

test('fitting the lower cut preserves authored width and moves an attached pin with the same edge', () => {
  const page = portrait();
  page.layers.push({ ...page.layers[0], id: 'p5', name: 'pin', x: 130, y: 128, w: 6 });
  const setup: Edit[] = [
    { kind: 'bind', layer: 'p2', settings: { role: 'sleeve', width: 1.4 } },
    { kind: 'bind', layer: 'p5', settings: { role: 'fixed', follow: 'p3', pivot: [0, 1] } },
  ];
  const original = buildFigure(page, structure(page, setup));
  const fitted = buildFigure(
    page,
    structure(page, [
      ...setup,
      { kind: 'bind', layer: 'p2', settings: { role: 'sleeve', width: 1.4, cut: 'bottom' } },
      { kind: 'bind', layer: 'p3', settings: { role: 'arm', cut: 'bottom' } },
    ]),
  );
  assert.deepEqual(pose(fitted, 'p2', 0), pose(original, 'p2', 0));
  const pin = fitted.parts.find((p) => p.layer.id === 'p5')!;
  const i = pin.mesh.rest.findIndex((v, i) => i % 2 === 0 && v === 130 && pin.mesh.rest[i + 1] === 180);
  assert.ok(i >= 0);
  assert.ok(fitted.parts.find((p) => p.layer.id === 'p3')?.joint.hem);
  assert.ok(Math.abs(pose(fitted, 'p5', 1460)[i + 1] - 180) < 0.001);
  assert.notEqual(pose(fitted, 'p5', 1460)[i], 130);
});

test('one connected costume can branch at the cut without joining or constraining its separate ends', () => {
  const page = portrait();
  page.layers = page.layers.filter((l) => l.id === 'p0' || l.id === 'p1');
  const body = page.layers[1];
  const ink = body.texture.getContext('2d')!.getImageData(0, 0, body.w, body.h).data;
  ink.fill(255);
  for (let y = body.h - 16; y < body.h; y++) ink.fill(0, 4 * (y * body.w + 39), 4 * (y * body.w + 47));
  const build = () => buildFigure(page, structure(page, []));
  const figure = build();
  assert.deepEqual(bottomCrop(figure), []);
  assert.doesNotMatch(reviewFigure(figure).join(), /腿|下缘/);
  // The same strips floating under a blank row do not indicate a crop.
  ink.fill(0, 4 * body.w * (body.h - 17), 4 * body.w * (body.h - 16));
  assert.match(reviewFigure(build()).join(), /左腿.*右腿/);
});
