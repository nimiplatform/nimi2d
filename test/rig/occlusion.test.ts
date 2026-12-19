import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { covered, extendInk, regionTexture } from '../../src/rig/occlusion';

test('a hidden texel touching partial coverage or a second owner is not safe to recolour', () => {
  const width = 9;
  const matte = new Uint8ClampedArray(width * width * 4).fill(255);
  const labels = new Uint8Array(width * width).fill(1);
  const centre = 4 * width + 4;
  assert.ok(covered(centre, width, labels, matte));
  assert.ok(!covered(width, width, labels, matte));
  assert.ok(!covered(width * 4 - 2, width, labels, matte));
  assert.ok(!covered(4, width, labels, matte));
  labels[centre + width + 1] = 2;
  assert.ok(!covered(centre, width, labels, matte));
  labels.fill(1);
  matte[4 * (centre - 2 * width) + 3] = 254;
  assert.ok(!covered(centre, width, labels, matte));
});

test('high contrast along a seam does not turn into long bands under an occluder in either axis', () => {
  const width = 48;
  for (const vertical of [false, true]) {
    const data = new Uint8ClampedArray(width * width * 4);
    const distance = new Int16Array(width * width);
    const labels = new Uint8Array(width * width);
    const at = (x: number, y: number) => (vertical ? x * width + y : y * width + x);
    const queue = [];
    // The last visible column has alternating fine pen and paper strokes.
    // The temporary nearest copy would repeat these lines to the far edge.
    for (let x = 0; x < width; x++) {
      for (let y = 0; y < width; y++) {
        const p = at(x, y);
        const shade = y % 2 ? 30 : 240;
        data.set([shade, 90, 255 - shade, 255], 4 * p);
        labels[p] = x < 12 ? 1 : 2;
        if (x < 12) continue;
        distance[p] = x - 11;
        queue.push(p);
      }
    }
    const original = data.slice();
    const hidden = Uint32Array.from(queue.filter((p) => covered(p, width, labels, data)));
    extendInk({ data, width }, distance, hidden);
    for (let p = 0; p < labels.length; p++) {
      const i = p * 4;
      assert.equal(data[i + 3], 255);
      assert.equal(data[i + 1], 90);
      if (!distance[p] || !covered(p, width, labels, original))
        assert.deepEqual(data.subarray(i, i + 4), original.subarray(i, i + 4));
    }
    const sample = Array.from({ length: 24 }, (_, i) => data[at(32, i + 12) * 4]);
    assert.ok(Math.max(...sample) - Math.min(...sample) < 20);
    assert.ok(sample.every((value) => value > 30 && value < 240));
  }
});

test('coarse samples cannot cross a transparent gap between painted islands', () => {
  const width = 19;
  const data = new Uint8ClampedArray(width * 3 * 4);
  const distance = new Int16Array(width * 3).fill(-1);
  const hidden = [];
  for (let x = 0; x < width; x++) {
    for (const y of [0, 2]) {
      const i = y * width + x;
      data.set(y ? [0, 0, 255, 255] : [255, 0, 0, 255], 4 * i);
      distance[i] = x;
      if (x) hidden.push(i);
    }
  }
  const original = data.slice();
  extendInk({ data, width }, distance, Uint32Array.from(hidden));
  assert.deepEqual(data, original);
});

function backing(t: TestContext) {
  let result: ImageData;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => ({
        getContext: () => ({
          createImageData: (width: number, height: number) => ({
            width, height, data: new Uint8ClampedArray(4 * width * height),
          }),
          putImageData: (image: ImageData) => { result = image; },
        }),
      }),
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  return (size: number, labels: Uint8Array, paint: Uint8ClampedArray) => {
    regionTexture(size, paint, labels, 1, [0, 1, 2], { x: 0, y: 0, w: size, h: size }, size);
    return result.data;
  };
}

test('a light or dark rim stays at the seam when a moving layer uncovers the material behind it', (t) => {
  const fill = backing(t);
  const w = 48;
  for (const vertical of [false, true]) {
    const at = (x: number, y: number) => vertical ? x * w + y : y * w + x;
    for (const stroke of [1, 2]) {
      const labels = new Uint8Array(w * w);
      const paint = new Uint8ClampedArray(w * w * 4);
      const fabric = [145, 95, 160, 255];
      const rim = stroke === 1 ? [15, 20, 28, 255] : [249, 245, 235, 255];
      for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
        const p = at(x, y), visible = x < 16 || x >= 32;
        labels[p] = visible ? 1 : 2;
        const colour = x >= 16 - stroke && x < 32 + stroke ? rim : fabric;
        paint.set(visible ? colour : [238, 96, 50, 255], p * 4);
      }
      const source = paint.slice();
      const result = fill(w, labels, paint);
      assert.deepEqual(paint, source);
      for (let p = 0; p < labels.length; p++) {
        assert.equal(result[4 * p + 3], 255);
        const colour = Array.from(result.subarray(4 * p, 4 * p + 4));
        if (labels[p] === 1) assert.deepEqual(colour, Array.from(source.subarray(4 * p, 4 * p + 4)));
        else if (!covered(p, w, labels, source)) assert.deepEqual(colour, rim);
      }
      for (let x = 18; x < 30; x++) {
        const p = at(x, w / 2);
        for (let c = 0; c < 3; c++) {
          const colour = result[4 * p + c];
          assert.ok(Math.abs(colour - fabric[c]) < Math.abs(colour - rim[c]));
        }
      }
    }
  }
});

test('an interrupted bank cannot borrow paint across a gap, even at another row on the same cut', (t) => {
  const fill = backing(t);
  const w = 36;
  const labels = new Uint8Array(w * w);
  const paint = new Uint8ClampedArray(w * w * 4);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    labels[p] = x < 10 ? 1 : 2;
    paint.set(x < 8 ? [240, 5, 32, 255] : [32, 128, 98, 255], p * 4);
    if (x === 8) {
      if (y % 2) labels[p] = 0;
      else paint[4 * p + 3] = 231;
    }
  }
  const result = fill(w, labels, paint);
  for (let y = 0; y < w; y++) {
    assert.equal(result[4 * (y * w + 8) + 3], y % 2 ? 0 : 231);
    for (let x = 10; x < w; x++)
      assert.deepEqual(Array.from(result.subarray(4 * (y * w + x), 4 * (y * w + x + 1))), [32, 128, 98, 255]);
  }
});

test('the normal gradient of a continuous wash is not treated as a rim', (t) => {
  const fill = backing(t);
  const w = 28;
  const labels = new Uint8Array(w * w);
  const paint = new Uint8ClampedArray(w * w * 4);
  for (let p = 0; p < labels.length; p++) {
    const x = p % w;
    labels[p] = x < 10 ? 1 : 2;
    paint.set([x * 5, 150 - x * 3, 120, 255], 4 * p);
  }
  const result = fill(w, labels, paint);
  for (let y = 0; y < w; y++)
    for (let x = 10; x < w; x++) {
      const offset = 4 * (y * w + x);
      assert.deepEqual(Array.from(result.subarray(offset, offset + 4)), [45, 123, 120, 255]);
    }
});
