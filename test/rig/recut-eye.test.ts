import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { test } from 'node:test';
import { recutEye } from '../../src/rig/agent/recut-eye';
import { featureEdits, smileSelection } from '../../src/rig/agent/portrait';
import { edit, start } from '../../src/rig/document';
import { type Active, revise } from '../../src/rig/project';
import { makeRedraw } from '../../src/rig/redraw';
import { defaultMotion, structure } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';
import { canvas, pixels } from '../../src/rig/artwork';

// Same-size canvas copies for Node. Keep the raw pixels and dimensions across
// the image-codec boundary. Browser testing exercises the actual PNG encoder.
class Plate {
  static encoding = 0;
  width = 0;
  height = 0;
  data = new Uint8ClampedArray();
  getContext() {
    const { width, height } = this;
    if (!this.data.length) this.data = new Uint8ClampedArray(width * height * 4);
    const blank = (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
    const copy = (s: Plate, x: number, y: number) => {
      for (let j = 0; j < s.height; j++)
        for (let i = 0; i < s.width; i++) {
          if (x + i < 0 || y + j < 0 || x + i >= width || y + j >= height) continue;
          const k = 4 * (j * s.width + i);
          if (s.data[k + 3]) this.data.set(s.data.subarray(k, k + 4), 4 * ((y + j) * width + x + i));
        }
    };
    return {
      createImageData: blank,
      clearRect: () => this.data.fill(0),
      scale: (x: number, y: number) => assert.deepEqual([x, y], [1, 1]),
      putImageData: copy,
      drawImage: copy,
      getImageData: (x: number, y: number, w: number, h: number) => {
        const out = blank(w, h);
        for (let j = 0; j < h; j++) {
          const pos = 4 * ((y + j) * width + x);
          out.data.set(this.data.subarray(pos, pos + 4 * w), 4 * w * j);
        }
        return out;
      },
    };
  }
  toDataURL() {
    const out = Buffer.alloc(32 + this.data.length);
    out.set(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
    out.writeUInt32BE(this.width, 16);
    out.writeUInt32BE(this.height, 20);
    // Two encodes of unchanged ink need not have identical bytes.
    out.writeUInt32BE(++Plate.encoding, 28);
    out.set(this.data, 32);
    return 'data:image/png;base64,' + out.toString('base64');
  }
}
class ImageBoundary extends Plate {
  src = '';
  get naturalWidth() {
    return this.width;
  }
  get naturalHeight() {
    return this.height;
  }
  async decode() {
    const bytes = await resolveObjectURL(this.src)!.arrayBuffer();
    const dims = new DataView(bytes);
    this.width = dims.getUint32(16);
    this.height = dims.getUint32(20);
    this.data = new Uint8ClampedArray(bytes, 32);
  }
}
test.before(() => {
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => new Plate() },
  });
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: ImageBoundary });
});
test.after(() => {
  Reflect.deleteProperty(globalThis, 'Image');
  Reflect.deleteProperty(globalThis, 'document');
});

const left = [100, 50, 300, 400],
  right = [100, 600, 300, 950],
  tighter = [100, 50, 278, 400];
async function drawing(lit = false, mouth = [556, 325, 755, 675]) {
  const w = 120,
    h = 90,
    source = canvas(w, h),
    ctx = source.getContext('2d')!,
    image = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = x - (x < 60 ? 26 : 92),
        v = y - 9;
      const arc = 1 - (u / 20) ** 2,
        top = Math.round(10 - 7 * arc),
        bottom = Math.round(10 + 5 * arc);
      let rgb = [166, 132, 184];
      if (arc > 0 && v >= top && v <= bottom)
        rgb = v <= top + 1 ? [12, 10, 29] : u * u + (v - 8) ** 2 <= 36 ? [25, 46, 66] : [198, 221, 225];
      if (lit && u === -2 && v === 7) rgb = [249, 241, 233];
      const depth = Math.abs(y - 60 + Math.floor(Math.abs(x - 60) / 8));
      if (x >= 40 && x <= 80 && depth < 4) rgb = depth ? [150, 30, 85] : [41, 12, 24];
      image.data.set([...rgb, 255], 4 * (y * w + x));
    }
  ctx.putImageData(image, 0, 0);
  const face = { id: 'p0', name: 'face', x: 0, y: 0, w, h, texture: source };
  const page = { w, h, warnings: [], layers: [face] };
  const original = buildFigure(page, structure(page, []));
  const base: Active = {
    ...(await start(new Uint8Array([1]), 'study', 'psd')),
    original,
    figure: original,
    page,
    textures: new Map(),
    basis: original.basis,
  };
  const ops = await featureEdits(base, source, {
    viewerLeft: left,
    viewerRight: right,
    mouth,
  });
  const work = await revise(base, ops);
  return { work, source, base, ops };
}

test('a cropped lip can recover both corners without cutting the eyes or replacing the gesture', async () => {
  const { work, source } = await drawing(true, [556, 421, 755, 606]);
  const full = [556, 325, 755, 675];
  const { marks, lips, mouth } = smileSelection(work, 'lipLine', undefined, full);
  const patches = await featureEdits(work, source, marks);
  assert.deepEqual(new Set(patches.map((p) => p.layer)), new Set(['p0', lips, mouth]));
  const next = await revise(work, patches);
  const width = (w: Active) => w.page.layers.find((l) => l.id === lips)!.w;
  assert.ok(width(next) > width(work));
  assert.deepEqual(next.figure.structure.motion, work.figure.structure.motion);
  assert.deepEqual(next.figure.structure.order, work.figure.structure.order);
  assert.deepEqual(edit(next.doc, 'undo').past, work.doc.past);
  for (const layer of work.page.layers.filter((l) => l.name.startsWith('eye_')))
    assert.deepEqual(pixels(next.page.layers.find((l) => l.id === layer.id)!.texture), pixels(layer.texture));
  await assert.rejects(featureEdits(next, source, marks), /相同/);
  assert.throws(() => smileSelection(work, 'lipLine', [500, 400], full), /嘴角/);
  assert.throws(() => smileSelection(work, 'lipLine', undefined, left), /原先/);
  await assert.rejects(featureEdits(work, source, { mouth: [50, 210, 780, 720] }), /眼部/);
  const adjusted = await revise(work, [{ kind: 'shade', stain: {
    layers: [mouth], rect: [0, 0, 1, 1], shade: 0.8,
  } }]);
  assert.throws(() => smileSelection(adjusted, 'lipLine', undefined, full), /局部调色/);
  const ink = work.page.layers.find(l => l.id === lips)!;
  const brush = await makeRedraw(ink, ink, { role: 'lips' }, false, true);
  const changed = await revise(work, [brush]);
  assert.throws(() => smileSelection(changed, 'lipLine', undefined, full), /独立手稿/);
});

test('recutting an archived eye uses its recorded backing instead of guessing it from a new fill', async () => {
  const { work, source, base, ops } = await drawing();
  const face = work.page.layers[0];
  const texture = canvas(face.w, face.h);
  const ctx = texture.getContext('2d')!;
  ctx.drawImage(face.texture, 0, 0);
  const dot = ctx.createImageData(1, 1);
  dot.data.set([167, 126, 179, 255]);
  // Both eyes were filled with the extraction. Only the left cut is being redone.
  ctx.putImageData(dot, 26, 17);
  ctx.putImageData(dot, 92, 17);
  const backing = await makeRedraw({ ...face, texture }, face, { role: 'face' }, true, true);
  const recorded = await revise(base, ops.map((op) => op.layer === face.id ? backing : op));
  const next = await recutEye(recorded, source, 'viewerLeft', tighter);
  assert.deepEqual(next.page.layers[0].texture.getContext('2d')!.getImageData(92, 17, 1, 1).data, dot.data);
  assert.deepEqual(edit(next.doc, 'undo').past, recorded.doc.past);

  const manual = await makeRedraw({ ...face, texture }, face, { role: 'face' }, false, true);
  const edited = await revise(work, [manual]);
  const partial = await revise(edited, [backing, { ...ops[1], insert: undefined }]);
  await assert.rejects(recutEye(partial, source, 'viewerLeft', tighter), /脸部笔触/);
});

test('one local revision keeps the eye IDs, the other eye, lips, timing and unrelated face ink', async () => {
  const { work, source } = await drawing();
  const face = work.page.layers[0],
    paint = canvas(face.w, face.h),
    ctx = paint.getContext('2d')!;
  ctx.drawImage(face.texture, 0, 0);
  const dot = ctx.createImageData(1, 1);
  dot.data.set([80, 40, 94, 255]);
  ctx.putImageData(dot, 3, 4);
  const local = await makeRedraw({ ...face, texture: paint }, face, { role: 'face' }, false, true);
  const edited = await revise(work, [local, { kind: 'motion', motion: { ...defaultMotion, blinkMs: 301 } }]);
  const next = await recutEye(edited, source, 'viewerLeft', tighter);
  assert.equal(next.doc.revision, edited.doc.revision + 1);
  assert.deepEqual(edit(next.doc, 'undo').past, edited.doc.past);
  assert.deepEqual(next.figure.structure.motion, edited.figure.structure.motion);
  assert.deepEqual(next.figure.structure.order, edited.figure.structure.order);
  for (const l of edited.page.layers) {
    const newLayer = next.page.layers.find((q) => q.id === l.id)!;
    assert.equal(newLayer.name, l.name);
    if (l.id !== face.id && !l.name.startsWith('eye_R_'))
      assert.deepEqual(pixels(newLayer.texture), pixels(l.texture));
  }
  assert.deepEqual(next.page.layers[0].texture.getContext('2d')!.getImageData(3, 4, 1, 1).data, dot.data);
});

test('a recut must not replace an eye drawing, alter a covered side or borrow the neighbouring eye', async () => {
  const { work, source } = await drawing();
  const run = (w: Active, eye = left, iris?: number[]) => recutEye(w, source, 'viewerLeft', eye, iris);
  await assert.rejects(run(work, right), /这只眼睛/);
  await assert.rejects(run(work, [100, 50, 300, 950]), /另一只/);
  await assert.rejects(run(work, left, right), /虹膜框/);
  const iris = work.page.layers.find((p) => p.name === 'eye_R_iris')!;
  const local = await makeRedraw(iris, iris, { role: 'iris' }, false, true);
  await assert.rejects(run(await revise(work, [local])), /单独/);
  const tint = await revise(work, [{ kind: 'shade', stain: { layers: [iris.id], shade: 0.9 } }]);
  await assert.rejects(run(tint), /调色/);
  const closed = await revise(work, [{ kind: 'motion', motion: { ...defaultMotion, closedAtRest: true } }]);
  await assert.rejects(run(closed), /闭眼/);
  const hidden = await revise(work, [
    {
      kind: 'bind',
      layer: 'p0',
      settings: { role: 'face', coveredEye: { side: 'right', profile: true, center: [1, 17] } },
    },
  ]);
  await assert.rejects(run(hidden), /遮挡/);
});

test('a tighter iris uses the new opening and cannot remove a separate reflection', async () => {
  const { work, source } = await drawing();
  const marks = [156, 176, 242, 250];
  const next = await recutEye(work, source, 'viewerLeft', tighter, marks);
  const iris = next.page.layers.find((l) => l.name === 'eye_R_iris')!;
  assert.ok(iris.x >= 21 && iris.x + iris.w <= 30);
  await assert.rejects(recutEye(next, source, 'viewerLeft', tighter, marks), /没有改变/);
  const lit = await drawing(true);
  assert.ok(lit.work.page.layers.some((p) => p.name === 'eye_R_highlight'));
  await assert.rejects(
    recutEye(lit.work, lit.source, 'viewerLeft', tighter, [156, 217, 242, 266]),
    /高光|反光/,
  );
});

test('a face correction beneath the selected eye cannot be discarded', async () => {
  const { work, source } = await drawing();
  const face = work.page.layers[0],
    paint = canvas(face.w, face.h),
    ctx = paint.getContext('2d')!;
  ctx.drawImage(face.texture, 0, 0);
  const dot = ctx.createImageData(1, 1);
  dot.data.set([0, 255, 22, 255]);
  ctx.putImageData(dot, 26, 17);
  const local = await makeRedraw({ ...face, texture: paint }, face, { role: 'face' }, false, true);
  const edited = await revise(work, [local]);
  await assert.rejects(recutEye(edited, source, 'viewerLeft', tighter), /脸部笔触/);
});
