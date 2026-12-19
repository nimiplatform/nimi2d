import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureDetached } from '../../src/rig/agent/detached';
import { inspectInk, mapReview, ownedInk } from '../../src/rig/agent/map-review';

test('only labelled ink enters the visible cut, preserving soft coverage and the original matte', () => {
  const labels = Uint8Array.of(1, 0, 16, 0);
  const ink = Uint8ClampedArray.of(3, 2, 1, 11, 4, 5, 6, 255, 7, 8, 9, 255, 8, 2, 6, 1);
  const before = ink.slice();
  assert.deepEqual([...ownedInk(labels, ink)], [3, 2, 1, 11, 0, 0, 0, 0, 7, 8, 9, 255, 0, 0, 0, 0]);
  labels[1] = 16;
  assert.deepEqual(ownedInk(labels, ink).slice(0, 12), before.slice(0, 12));
  assert.deepEqual(ink, before);
});

test('numbered detached crops, restoration and inspect_ink show the same ownership without changing it', (t) => {
  // Capture the pixels handed to the canvas, before scaling and compositing.
  const frames = new Map<string, Uint8ClampedArray[]>();
  class DrawTrace {
    image?: ImageData;
    label = '';
    getContext() {
      return this;
    }
    putImageData(image: ImageData) {
      this.image = image;
    }
    fillText(text: string) {
      this.label = text;
    }
    fillRect() {}
    drawImage(source: DrawTrace) {
      if (!source.image) return;
      const list = frames.get(this.label) ?? [];
      list.push(source.image.data.slice());
      frames.set(this.label, list);
    }
  }
  const previous = { document: globalThis.document, ImageData: globalThis.ImageData };
  Object.assign(globalThis, {
    document: { createElement: () => new DrawTrace() },
    ImageData: class {
      constructor(
        public data: Uint8ClampedArray,
        public width: number,
        public height: number,
      ) {}
    },
  });
  t.after(() => {
    Object.assign(globalThis, previous);
  });
  const w = 160,
    h = 144;
  const labels = new Uint8Array(w * h),
    ink = new Uint8ClampedArray(w * h * 4);
  const at = (x: number, y: number) => x + y * w;
  const paper = [185, 209, 231, 255],
    stroke = [45, 21, 17, 255],
    paint = [216, 91, 75, 255];
  const original = new ImageData(ink.slice(), w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = at(x, y);
      const inside = x >= 16 && x < 144 && y >= 20 && y < 126;
      const rgba = inside ? (x < 26 ? stroke : paint) : paper;
      original.data.set(rgba, 4 * p);
      if (inside) {
        ink.set(rgba, 4 * p);
        labels[p] = 1;
      }
    }
  const soft = ink.slice();
  soft.set([90, 32, 44, 1], at(5, 11) * 4);
  const input = {
    original,
    labels,
    image: new DrawTrace() as unknown as HTMLCanvasElement,
    crop: false,
    registered: false,
  };
  const isolated = mapReview({ ...input, ink: soft, detached: measureDetached(w, labels, soft) })!;
  assert.equal(isolated.areas.length + isolated.options.length, 0);
  assert.ok([...frames.keys()].some((s) => s.startsWith('D1') && s.includes('(5, 11)')));
  frames.clear();

  const gap = at(47, 45),
    loose = at(62, 49);
  for (let y = 45; y < 51; y++)
    for (let x = 47; x < 58; x++) {
      const p = at(x, y);
      original.data.set(stroke, 4 * p);
      ink.fill(0, 4 * p, 4 * p + 4);
      labels[p] = 0;
    }
  for (const p of [loose, ...Array.from({ length: 18 }, (_, i) => at(5 + i * 8, 133))]) {
    labels[p] = 0;
    ink.set([28, 75, 255, 255], 4 * p);
    original.data.set([28, 75, 255, 255], 4 * p);
  }
  const detached = measureDetached(w, labels, ink);
  const assigned = labels.filter(Boolean).length;
  const plate = {
    ...input,
    ink,
    map: original,
    background: 'B9D1E7',
    regions: [],
    boxes: [],
    missed: detached.pixels,
    overlap: assigned / (assigned + detached.pixels),
    detached,
  };
  const before = [original.data.slice(), labels.slice(), ink.slice(), detached.mask.slice()];
  const review = mapReview(plate)!;
  assert.ok(review.board.width <= 896 && review.board.height <= 896);
  assert.equal(review.options[0].count, 66);
  const rows = [...frames.keys()].filter((k) => k.startsWith('D'));
  assert.equal(rows.length, 16);
  assert.match(rows.at(-1)!, /D16.*4 处/);
  const card = frames.get(rows.find((s) => s.includes('(62, 49)'))!)!;
  assert.equal(card[0][4 * loose + 3], 255);
  assert.equal(card[1][4 * loose + 3], 0);
  const { patch } = inspectInk(plate, {
    region: 1,
    polygon: [41, 41, 60, 41, 60, 55, 41, 55],
  });
  assert.equal(patch.pixels, 66);
  for (const title of ['目前提取的画面', '补回原笔触']) {
    const shots = frames.get(title)!;
    assert.equal(shots.length, 2);
    for (const data of shots) {
      assert.equal(data[4 * loose + 3], 0);
      assert.equal(data[4 * gap + 3], title === '补回原笔触' ? 255 : 0);
    }
  }
  assert.equal(frames.get('这次补回的位置')![0][4 * loose + 3], 0);
  assert.deepEqual([original.data, labels, ink, detached.mask], before);
});
