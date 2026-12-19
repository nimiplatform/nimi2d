import { test } from 'node:test';
import assert from 'node:assert/strict';
import { irisPixels, irisSource } from '../../src/rig/iris-editor';
import { eyeGrid } from '../../src/rig/agent/eye-grid';
import { featureEdits } from '../../src/rig/agent/portrait';
import { canvas, pixels } from '../../src/rig/artwork';
import { makeRedraw } from '../../src/rig/redraw';
import { classify, defaultMotion, type Layer } from '../../src/rig/rig';
import { sourceReview } from '../../src/rig/project';
import type { Active } from '../../src/rig/project';

test('reopened iris calibration uses the approved opening, excluding later edits and the other eye', () => {
  // A single horizontal scan. Each integer stands for one opaque texel.
  const face = { x: 0, y: 0, w: 6, h: 1, id: 'p1', texture: [1, 1, 1, 1, 1, 1] };
  const eye = {
    layer: { id: 'p2' },
    joint: { role: 'white', dir: -1 },
    lens: [{ layer: { id: 'p3' } }, { layer: { id: 'p4' } }],
  };
  const parts = [
    { layer: face, joint: { role: 'face' } },
    eye,
    { layer: { id: 'p5' }, joint: { role: 'lash', dir: -1 } },
    { layer: { id: 'p6' }, joint: { role: 'lash', dir: 1 } },
  ];
  const textures = new Map<string, number[]>();
  const paint = (layer: string, digest: string, x: number, ink: number[]) => {
    textures.set(digest, Object.assign(ink, { width: ink.length, height: 1 }));
    return { kind: 'redraw', layer, digest, bounds: [x, 0, ink.length, 1], fromSelection: true };
  };
  const changes = [
    paint('p2', 'white', 1, [2, 2, 2, 2]),
    paint('p3', 'pupil', 2, [3, 3]),
    paint('p4', 'glint', 3, [4]),
    paint('p5', 'lash', 1, [5]),
    paint('p6', 'other', 5, [6]),
  ];
  const motion = { closedAtRest: true };
  const original = [1, 7, 7, 7, 7, 1];
  const work = {
    figure: { parts, structure: { motion } },
    original: { page: { layers: [{ ...face, texture: original }] } },
    page: { w: 6, h: 1 },
    doc: {
      past: [
        { kind: 'group', changes: [...changes, { kind: 'motion', motion: { closedAtRest: true } }] },
        paint('p3', 'recalibrated', 2, [8, 8]),
      ],
    },
    textures,
  } as unknown as Active;
  const line = new Uint8Array(6);
  const drawImage = (ink: number[], x: number) => line.set(ink, x);
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => ({ getContext: () => ({ drawImage }) }) },
  });
  try {
    const selected = work.figure.parts[1];
    const png = { width: 6, height: 1 } as HTMLCanvasElement;
    assert.notEqual(irisSource(work, selected, png).source, png);
    assert.match(sourceReview(work).join(' '), /眼形和瞳色/);
    irisSource(work, selected);
    assert.deepEqual([...line], [1, 5, 3, 4, 2, 1]);
    motion.closedAtRest = false;
    assert.match(sourceReview(work).join(' '), /眼形和瞳色/);
    irisSource(work, selected);
    assert.deepEqual([...line], [1, 5, 3, 4, 2, 1]);
    textures.delete('pupil');
    assert.throws(() => irisSource(work, selected), /睁眼笔触/);
    // Starting an existing open-eyed drawing at rest with a blink
    // does not turn the original iris into a newly painted one.
    motion.closedAtRest = true;
    const created = work.doc.past[0];
    if (created.kind === 'group') created.changes.pop();
    assert.deepEqual(sourceReview(work), []);
    irisSource(work, selected);
    assert.deepEqual([...line], original);
    assert.equal(irisSource(work, selected, png).source, png);
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
});

test('a manual iris cut keeps the exact pixel edges across keyboard steps and pointer drags', () => {
  const box = { x: 37, y: 56, w: 4, h: 5 };
  assert.deepEqual(irisPixels(box), box);
  assert.deepEqual(irisPixels({ ...box, x: 38 }), { ...box, x: 38 });
  assert.deepEqual(irisPixels({ x: 37.2, y: 56.4, w: 3.7, h: 4.2 }), box);
});

// Small opaque texels for the document, lens and ownership masks. The
// context copies at the requested scale, so a document-sized draw would
// actually lose the single bright pixel used by this test.
class Surface {
  width = 0;
  height = 0;
  data = new Uint8ClampedArray();
  getContext() {
    const { width, height } = this;
    if (!this.data.length) this.data = new Uint8ClampedArray(4 * width * height);
    const createImageData = (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(4 * w * h),
    });
    return {
      createImageData,
      clearRect: () => this.data.fill(0),
      putImageData: ({ data }: ImageData) => this.data.set(data),
      getImageData: (x: number, y: number, w: number, h: number) => {
        const out = createImageData(w, h);
        for (let row = 0; row < h; row++) {
          const start = 4 * ((y + row) * width + x);
          out.data.set(this.data.subarray(start, start + 4 * w), 4 * row * w);
        }
        return out;
      },
      drawImage: (s: Surface, x: number, y: number, w = s.width, h = s.height) => {
        for (let row = 0; row < height; row++)
          for (let col = 0; col < width; col++) {
            const u = Math.floor(((col + 0.5 - x) * s.width) / w);
            const v = Math.floor(((row + 0.5 - y) * s.height) / h);
            if (u < 0 || v < 0 || u >= s.width || v >= s.height) continue;
            const i = 4 * (v * s.width + u);
            if (s.data[i + 3]) this.data.set(s.data.subarray(i, i + 4), 4 * (row * width + col));
          }
      },
    };
  }
  toDataURL() {
    return 'data:image/png;base64,' + Buffer.from(this.data).toString('base64');
  }
}

test('a saved study preserves glints, foreground and manual paint through subpixel iris edits', async (t) => {
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => new Surface() },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const sheet = eyeGrid({ x: 2, y: 5, w: 93, h: 93 }, { width: 512, height: 512 });
  function tile(id: string, name: string, x: number, y: number, w: number, h: number, shade: number) {
    const texture = canvas(w, h);
    const ctx = texture.getContext('2d')!;
    const image = ctx.createImageData(w, h);
    image.data.fill(shade);
    for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
    ctx.putImageData(image, 0, 0);
    return { id, name, x, y, w, h, texture };
  }
  const face = tile('p0', 'face', 0, 0, 120, 120, 158);
  const white = sheet.toPage(tile('p1', 'eye_R_sclera', 57, 60, 20, 10, 218));
  const iris = sheet.toPage(tile('p2', 'eye_R_iris', 63, 62, 8, 6, 25));
  const glint = sheet.toPage(tile('p3', 'eye_R_highlight', 65, 64, 1, 1, 250));
  const layers = [white, iris, glint];
  const paint = await Promise.all(
    layers.map(async (p) => ({
      ...(await makeRedraw(p, p, { role: classify(p.name) }, true, true)),
      fromSelection: true as const,
    })),
  );
  const textures = new Map(paint.map((op, index) => [op.digest, layers[index].texture]));
  const part = (layer: Layer) => ({ layer, map: layer.texture, joint: { role: classify(layer.name), dir: -1 } });
  const eye = { ...part(white), lens: [part(iris), part(glint)] };
  const redraws = new Map(paint.map((op) => [op.layer, op]));
  const bindings = new Map([face, ...layers].map((p) => [p.id, { role: classify(p.name) }]));
  const start = { kind: 'motion', motion: { ...defaultMotion, closedAtRest: true } };
  const work = {
    original: { page: { layers: [face] } },
    page: { w: 120, h: 120, layers: [face, ...layers] },
    figure: { parts: [part(face), eye], structure: { bindings, redraws } },
    doc: { past: [{ kind: 'group', changes: [...paint, start] }] },
    textures,
  } as unknown as Active;
  const { source, grid } = irisSource(work, work.figure.parts[1]);
  assert.ok(grid);
  assert.ok(white.w < 4);
  assert.equal(source.width, 30);
  const u = grid.toPixels(glint);
  assert.equal(pixels(source).data[4 * (Math.round(u.y) * 30 + Math.round(u.x))], 250);
  const frame = grid.toPixels(iris);
  const cut = (offset: number) =>
    featureEdits(work, source, {
      viewerLeftIris: grid.toPage({ x: frame.x + offset, y: frame.y, w: 7, h: frame.h }),
    });
  const edits = await cut(1);
  assert.deepEqual(edits.map((e) => e.layer), [white.id, iris.id]);
  assert.deepEqual(edits[0].bounds, paint[0].bounds);
  const adjusted = edits.find((e) => e.layer === iris.id)!;
  assert.equal(adjusted.bounds[2], (7 * 93) / 512);
  assert.equal(adjusted.bounds[0], 2 + (64 * 93) / 512);
  await assert.rejects(cut(3), /没有保留原有眼部高光/);
  const hair = { ...glint, id: 'p4', name: 'hair' };
  const front = work.figure.parts[0];
  work.figure.parts.push({
    ...front,
    layer: hair,
    map: hair.texture,
    joint: { ...front.joint, role: 'hair' },
  });
  await assert.rejects(cut(1), /前景遮挡/);
  work.figure.parts.pop();
  redraws.set(iris.id, { ...paint[1], digest: 'a'.repeat(64) });
  await assert.rejects(cut(1), /单独修改过/);
});
