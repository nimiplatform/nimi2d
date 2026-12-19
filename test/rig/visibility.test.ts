import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultMotion,
  type Edit,
  type Layer,
  type Page,
  skeleton,
  structure,
  triangulate,
} from '../../src/rig/rig';
import { checkAlignment, comparePainting, comparePixels, reviewFigure } from '../../src/rig/visibility';
import { start, edit } from '../../src/rig/document';
import type { Figure } from '../../src/rig/stage';

function ink(width: number, height: number, color: number) {
  const data = new Uint8ClampedArray(width * height * 4).fill(color);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { width, height, data };
}

function art(bodyHeight = 73) {
  const layers: Layer[] = [];
  const add = (name: string, x: number, y: number, w: number, h: number, color = 100) => {
    const image = ink(w, h, color);
    const texture = {
      width: w,
      height: h,
      getContext: () => ({ getImageData: () => ({ ...image, data: image.data.slice() }) }),
    } as unknown as HTMLCanvasElement;
    layers.push({ name, x, y, w, h, id: 'p' + layers.length, texture });
    return image;
  };
  add('leg_L', 56, 121, 10, 30);
  add('leg_R', 33, 121, 10, 30);
  const torso = add('body_inner', 23, 56, 54, bodyHeight);
  add('arm_L', 70, 67, 12, 34);
  add('arm_R', 19, 67, 12, 34);
  add('eye_L_closed', 56, 40, 16, 2);
  add('face_base', 22, 15, 56, 51);
  add('eye_R_closed', 28, 40, 16, 2);
  for (const [side, x] of [
    ['L', 56],
    ['R', 28],
  ] as const) {
    add('eye_' + side + '_sclera', x, 36, 16, 7, 255);
    add('eye_' + side + '_iris', x + 4, 36, 8, 7, 30);
    add('eye_' + side + '_highlight', x + 6, 37, 2, 2, 255);
  }
  add('mouth_closed', 42, 53, 16, 2);
  add('mouth_open', 42, 53, 16, 6);
  return { w: 100, h: 160, layers, warnings: [], torso };
}

const reorder: Edit = { kind: 'stack', layer: 'p5', inFrontOf: 'p6' };
function check(page: Page, history: Edit[]) {
  const controls = structure(page, history),
    rig = skeleton(page, controls);
  const all: Figure['parts'] = controls.order.map((id) => {
    const l = page.layers.find((o) => o.id === id)!;
    const image = l.texture.getContext('2d')!.getImageData(0, 0, l.w, l.h);
    const mesh = triangulate(l, image.data, l.w, l.h);
    return { mesh, layer: l, joint: rig.bind(l), map: l.texture };
  });
  for (const entry of all)
    if (entry.joint.role === 'white')
      entry.lens = all.filter(
        (o) => ['iris', 'light'].includes(o.joint.role) && o.joint.white === entry.layer,
      );
  const parts = all.filter((o) => !['iris', 'light'].includes(o.joint.role));
  return reviewFigure({ page, parts, structure: controls });
}

test('a face awaiting separation blocks export without claiming its absent layers were occluded', () => {
  const page = art();
  const whole = { ...page, layers: page.layers.filter((l) => !/^(eye|mouth)_/.test(l.name)) };
  const wholeRig = skeleton(whole, structure(whole, []));
  assert.equal(wholeRig.issues.length, 1);
  assert.match(wholeRig.issues[0], /眼睛和嘴唇/);
  assert.doesNotMatch(check(whole, []).join(), /不可见|闭眼线|虹膜|高光/);
  // An independent problem with a sleeve must still be observable.
  whole.layers.find((l) => l.name === 'arm_R')!.x = 2;
  assert.match(check(whole, []).join(), /右臂.*搭接/);
  const some = { ...page, layers: page.layers.filter((l) => l.name !== 'eye_R_closed') };
  assert.match(skeleton(some, structure(some, [])).issues.join(), /缺少右眼闭眼线/);
  const notes = check(some, []).join();
  assert.match(notes, /左眼闭眼线在 890 ms 不可见/);
  assert.doesNotMatch(notes, /右眼闭眼线.*不可见/);
});

test('closed artwork checks the original lids at rest and the iris after the eyes open', () => {
  const page = art();
  const take: Edit = { kind: 'motion', motion: { ...defaultMotion, closedAtRest: true } };
  assert.match(check(page, [take]).join(), /左眼闭眼线在 0 ms 不可见/);
  assert.deepEqual(check(page, [reorder, take]), []);
  const moved = { ...page, layers: page.layers.map((p) => (p.id === 'p5' ? { ...p, x: p.x + 5 } : p)) };
  assert.match(checkAlignment(page, moved, true)!, /眼睛/);
  assert.equal(checkAlignment(page, moved), undefined);
  const iris = page.layers.find((l) => l.name === 'eye_R_iris')!;
  iris.x += 27;
  assert.match(check(page, [reorder, take]).join(), /右眼虹膜/);
});

test('an opaque face hides the closed eyelid only in motion; reorder keeps the binding and is reversible', async () => {
  const page = art();
  const { doc } = await start(new Uint8Array([1]), 'Drawing', 'svg');
  const fixed = edit(doc, reorder);
  assert.match(check(page, doc.past).join(), /左眼闭眼线在 890 ms 不可见/);
  assert.deepEqual(check(page, fixed.past), []);
  assert.deepEqual(structure(page, doc.past).bindings, structure(page, fixed.past).bindings);
  assert.deepEqual(check(page, edit(fixed, 'undo').past), check(page, doc.past));
  assert.throws(() => structure(page, [{ ...reorder, inFrontOf: 'p500' }]), /画序/);
});

test('a crossing arm retains its anatomical side without concealing a genuinely missing arm', () => {
  const page = art();
  page.layers[4].x = 54;
  assert.match(check(page, [reorder]).join(), /未识别角色右臂/);
  const side: Edit = { kind: 'bind', layer: 'p4', settings: { role: 'arm', side: 'right' } };
  assert.deepEqual(check(page, [reorder, side]), []);
  const missing = { ...page, layers: page.layers.filter((l) => l.id !== 'p3') };
  assert.match(check(missing, [reorder, side]).join(), /未识别角色左臂/);
  const sleeve: Edit = { kind: 'bind', layer: 'p3', settings: { role: 'sleeve', side: 'left' } };
  assert.match(check(page, [reorder, side, sleeve]).join(), /仅识别一侧衣袖/);
});

test('a tilted face does not hide a leg, and two fragments on one side do not establish a pair', () => {
  const page = art();
  page.layers.find((l) => l.name === 'face_base')!.x = 40;
  assert.doesNotMatch(check(page, [reorder]).join(), /未识别角色.腿|左右命名与画面位置不符，请复核 leg/);
  const right = page.layers.find((l) => l.name === 'leg_R')!;
  page.layers = page.layers.filter((l) => l.name !== 'leg_L');
  assert.match(check(page, [reorder]).join(), /未识别角色左腿/);
  page.layers.push({ ...right, id: 'p89', name: 'shoe_R', x: right.x + 5, y: 137 });
  assert.match(check(page, [reorder]).join(), /未识别角色左腿/);
  const crossed: Edit = { kind: 'bind', layer: 'p89', settings: { role: 'leg', side: 'left' } };
  assert.doesNotMatch(check(page, [reorder, crossed]).join(), /未识别角色.腿/);
  assert.match(check(page, [reorder, crossed]).join(), /左右命名与指定侧别不符/);
});

test('highlight on white, not on iris, has no visible contrast; missing limbs and detached joints are flagged', () => {
  const page = art();
  page.layers.find((l) => l.name === 'eye_L_highlight')!.x = 57;
  page.layers.find((l) => l.name === 'arm_R')!.x = 2;
  page.layers = page.layers.filter((l) => l.name !== 'leg_L');
  const review = check(page, [reorder]).join();
  assert.match(review, /左眼高光/);
  assert.match(review, /右臂.*搭接/);
  assert.match(review, /左腿/);
});

function portrait(height = 129) {
  const page = art(height - 56);
  page.h = height;
  page.layers = page.layers.filter((l) => !l.name.startsWith('leg_'));
  return page;
}

test('a visible torso cropped by the frame omits both legs only, preserving shoulder and eyelid checks', () => {
  const page = portrait();
  const coat = page.layers.find((l) => l.id === 'p2')!;
  coat.name = 'pigment';
  const bind: Edit = { kind: 'bind', layer: coat.id, settings: { role: 'body' } };
  assert.deepEqual(check(page, [bind, reorder]), []);
  page.layers.find((l) => l.name === 'arm_R')!.x = 2;
  const review = check(page, [bind]).join();
  assert.doesNotMatch(review, /腿/);
  assert.match(review, /右臂.*搭接/);
  assert.match(review, /左眼闭眼线.*不可见/);
});

test('an ambiguous cut above the bottom is one framing review without guessing which leg was in the picture', () => {
  const page = portrait();
  page.h = 160;
  const review = check(page, [reorder]);
  assert.equal(review.filter((t) => t.includes('腿')).length, 1);
  assert.match(review.join(), /裁切.*左腿.*右腿/);
  assert.doesNotMatch(review.join(), /未识别角色.腿/);
});

test('blank space, faint pixels, a narrow tab or another part at the bottom cannot establish a crop', () => {
  const page = portrait();
  page.h = 160;
  assert.match(check(page, [reorder]).join(), /左腿.*右腿/);
  // The bottom row falls between samples in the reduced animation preview.
  const high = portrait(1152);
  assert.doesNotMatch(check(high, [reorder]).join(), /腿/);
  const { width, data } = high.torso;
  for (const alpha of [0, 1]) {
    for (let x = 0; x < width; x++) data[data.length - 4 * x - 1] = alpha;
    assert.match(check(high, [reorder]).join(), /左腿.*右腿/);
  }
  data[data.length - 1] = 255;
  assert.match(check(high, [reorder]).join(), /左腿.*右腿/);
  // A separate strip on the same layer fills the last two rows.
  data.fill(255, data.length - 8 * width);
  data.fill(0, data.length - 12 * width, data.length - 8 * width);
  assert.match(check(high, [reorder]).join(), /左腿.*右腿/);
  const occluded = portrait();
  const torso = occluded.layers.find((l) => l.id === 'p2')!;
  occluded.layers.push({ ...torso, id: 'p99', name: 'hair_back' });
  assert.match(check(occluded, [reorder]).join(), /左腿.*右腿/);
});

test('a leg behind an edge-to-edge torso is still checked, including a missing opposite leg', () => {
  const page = art();
  assert.deepEqual(check(page, [reorder]), []);
  page.h = 129;
  const both = check(page, [reorder]).join();
  assert.match(both, /左腿在 0 ms 不可见/);
  assert.match(both, /右腿在 0 ms 不可见/);
  page.layers = page.layers.filter((l) => l.name !== 'leg_R');
  const one = check(page, [reorder]).join();
  assert.match(one, /左腿在 0 ms 不可见/);
  assert.match(one, /未识别角色右腿/);
});

test('a different silhouette and a large color replacement require comparison with the reference', () => {
  const source = ink(12, 12, 120),
    other = ink(12, 12, 120);
  assert.deepEqual(comparePixels(source, other), []);
  assert.match(comparePixels(source, ink(12, 12, 20)).join(), /颜色/);
  other.data.fill(0, 0, 12 * 6 * 4);
  assert.match(comparePixels(source, other).join(), /轮廓/);
});

test('an opaque scene preserves the whole reference while an unverified guide still needs a silhouette', () => {
  const source = ink(60, 80, 168);
  const scene = ink(60, 80, 168);
  assert.match(comparePainting(source, scene, false).join(), /轮廓/);
  assert.deepEqual(comparePainting(source, scene, true), []);
  assert.match(comparePainting(source, ink(60, 80, 30), true).join(), /颜色/);
  const head = { x: 21, y: 10, w: 18, h: 24 };
  for (let y = head.y; y < head.y + head.h; y++)
    for (let x = head.x; x < head.x + head.w; x++) scene.data[4 * (y * scene.width + x)] = 98;
  assert.match(comparePainting(source, scene, true, head).join(), /底色/);
  scene.data.fill(0, 0, source.data.length / 2);
  assert.match(comparePainting(source, scene, true).join(), /轮廓/);
});

test('a local colour cast under the eyes matters even when the silhouette and overall palette match', () => {
  const source = ink(120, 140, 152),
    candidate = ink(120, 140, 152);
  const head = { x: 45, y: 20, w: 30, h: 36 };
  const row = (y: number) => 4 * (y * source.width + 45);
  for (let y = 39; y < 42; y++) for (let i = row(y); i < row(y) + 120; i += 4) candidate.data[i] = 91;
  assert.deepEqual(comparePixels(source, candidate, head), []);
  for (let y = 42; y < 50; y++) for (let i = row(y); i < row(y) + 120; i += 4) candidate.data[i] = 91;
  assert.deepEqual(comparePixels(source, candidate), []);
  assert.match(comparePixels(source, candidate, head).join(), /脸部底色/);
  assert.match(comparePixels(source, candidate, { ...head, w: 2, h: 2 }).join(), /区域太小/);
});

test('symmetric feathering is harmless but displaced eye or lip ink cannot follow hidden alternate frames', () => {
  const guide = art();
  const next = art();
  const lip = next.layers.find((l) => l.name === 'mouth_closed')!;
  const eye = next.layers.find((l) => l.name === 'eye_L_sclera')!;
  lip.x -= 3;
  lip.w += 6;
  eye.y += 1;
  assert.equal(checkAlignment(guide, next), undefined);
  lip.x += 5;
  assert.match(checkAlignment(guide, next)!, /张口/);
  lip.x -= 5;
  eye.y -= 5;
  assert.match(checkAlignment(guide, next)!, /闭眼/);
  next.layers.splice(1, 1);
  assert.match(checkAlignment(guide, next)!, /图层/);
});

test('an inward hand hidden behind clothing is reported separately from the upper arm', () => {
  const page = art();
  const behind: Edit = { kind: 'stack', layer: 'p2', inFrontOf: 'p4' };
  const reach: Edit = { kind: 'motion', motion: { ...defaultMotion, leftInward: 1 } };
  assert.doesNotMatch(check(page, [reorder, behind]).join(), /左手/);
  assert.match(check(page, [reorder, behind, reach]).join(), /左手.*不可见/);
  assert.doesNotMatch(
    check(page, [reorder, behind, reach, { kind: 'stack', layer: 'p3', inFrontOf: 'p2' }]).join(),
    /左手/,
  );
});

// The one-pixel source highlight at (308, 241) falls between the sample
// centres of a whole-face review. The actual eyelid shares the gaze warp.
function smallEye(cover: 'none' | 'upper' | 'over' | 'front', x = 308, colour = 230) {
  const layers: Layer[] = [];
  const add = (name: string, x: number, y: number, w: number, h: number, value: number) => {
    const data = ink(w, h, value);
    const texture = {
      width: w,
      height: h,
      getContext: () => ({ getImageData: () => data }),
    } as unknown as HTMLCanvasElement;
    layers.push({ id: 'p' + layers.length, name, x, y, w, h, texture });
  };
  add('face', 200, 72, 400, 390, 160);
  add('eye_R_sclera', 299, 238, 20, 9, 246);
  add('eye_R_iris', 304, 238, 9, 7, 32);
  if (colour >= 0) add('eye_R_highlight', x, 241, 1, 1, colour);
  if (cover !== 'none') {
    add('eye_R_lash', 299, 237, 20, cover === 'over' ? 12 : 2, 20);
    add('eye_R_closed', 299, 243, 20, 1, 20);
  }
  if (cover === 'front') add('hair', 285, 211, 46, 61, 18);
  return check({ w: 800, h: 600, layers, warnings: [] }, [
    { kind: 'motion', motion: { ...defaultMotion, gaze: 1, turn: 0.6 } },
  ]).join();
}

test('a tiny glint contributes through the iris warp with and without a separate eyelid', () => {
  assert.doesNotMatch(smallEye('none'), /右眼高光/);
  assert.doesNotMatch(smallEye('upper'), /右眼高光/);
});

test('the local check cannot reveal covered ink, relocate a glint or accept missing contrast', () => {
  assert.match(smallEye('over'), /右眼高光/);
  assert.match(smallEye('front'), /右眼高光/);
  assert.match(smallEye('none', 301), /右眼高光/);
  assert.match(smallEye('none', 308, 32), /右眼高光/);
  assert.match(smallEye('none', 308, -1), /右眼高光未单独分层/);
});
