import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Layer } from '../../src/rig/rig';
import { classify } from '../../src/rig/rig';
import { eyeLayers, mouthLayers } from '../../src/rig/agent/features';

// This node-only canvas boundary copies actual pixels. Check the complete
// layer masks rather than just their labels or a nonempty data URL.
function raster(width: number, height: number, paint: (x: number, y: number) => number[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(paint(x, y), 4 * (y * width + x));
  return {
    width,
    height,
    getContext: () => ({
      getImageData: (x: number, y: number, w: number, h: number) => {
        const pixels = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row++) {
          const start = ((y + row) * width + x) * 4;
          pixels.set(data.subarray(start, start + w * 4), row * w * 4);
        }
        return { width: w, height: h, data: pixels };
      },
    }),
  } as unknown as HTMLCanvasElement;
}

test.before(() => {
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => {
        let bitmap: ImageData;
        return {
          getContext: () => ({
            createImageData: (width: number, height: number) => ({
              data: new Uint8ClampedArray(width * height * 4),
              width,
              height,
            }),
            putImageData: (image: ImageData) => {
              bitmap = image;
            },
            getImageData: () => bitmap,
          }),
        };
      },
    },
  });
});
test.after(() => Reflect.deleteProperty(globalThis, 'document'));

function scan(piece: Omit<Layer, 'id'>, visit: (x: number, y: number, rgba: number[]) => void) {
  const { data } = piece.texture.getContext('2d')!.getImageData(0, 0, piece.w, piece.h);
  for (let y = 0; y < piece.h; y++)
    for (let x = 0; x < piece.w; x++) {
      const offset = 4 * (y * piece.w + x);
      if (data[offset + 3]) visit(piece.x + x, piece.y + y, [...data.slice(offset, offset + 4)]);
    }
}
const box = { x: 5, y: 7, w: 42, h: 18 };
const glint = [250, 248, 232, 255];
const gaze = [25, 46, 66, 255];
function eye(center: number, lit: boolean) {
  return raster(60, 40, (x, y) => {
    const u = x - box.x,
      v = y - box.y;
    const arch = 1 - ((u - 20) / 20) ** 2;
    const upper = Math.round(10 - 7 * arch),
      lower = Math.round(10 + 5 * arch);
    if (arch > 0 && v >= upper && v <= lower) {
      if (v <= upper + 1) return [12, 10, 29, 255];
      if ((u - center) ** 2 + (v - 8) ** 2 <= 36) return lit && u === center - 2 && v === 7 ? glint : gaze;
      return [198, 221, 225, 255];
    }
    return [166, 132, 184, 255];
  });
}

test('both views keep real off-center iris ink, the sclera under every pupil pixel and the original reflection', () => {
  for (const [center, side] of [
    [16, 'R'],
    [25, 'L'],
  ] as const) {
    const input = eye(center, true);
    const layers = eyeLayers(input, box, side);
    assert.deepEqual(
      layers.map((l) => classify(l.name)),
      ['white', 'iris', 'light', 'lash', 'blink'],
    );
    const [white, iris, light] = layers;
    assert.ok(iris.w < white.w);
    const support = new Set<string>();
    scan(white, (x, y) => support.add(x + ' ' + y));
    let irisPixels = 0;
    scan(iris, (x, y, rgba) => {
      assert.ok(support.has(x + ' ' + y));
      if (rgba.join() === gaze.join()) irisPixels++;
    });
    assert.ok(irisPixels > 40);
    assert.ok(Math.abs(iris.x + iris.w / 2 - (box.x + center)) < 3);
    const reflections: unknown[] = [];
    scan(light, (x, y, rgba) => reflections.push([x, y, ...rgba]));
    assert.deepEqual(reflections, [[box.x + center - 2, box.y + 7, ...glint]]);
    assert.ok(layers[4].h < box.h);
  }
});

test('a dark unlit iris keeps the useful layers without inventing a catchlight', () => {
  const layers = eyeLayers(eye(20, false), box, 'R');
  assert.deepEqual(
    layers.map((l) => classify(l.name)),
    ['white', 'iris', 'lash', 'blink'],
  );
});

test('the opening separates the original lip strokes around the real seam without whitening the interior', () => {
  const input = raster(60, 40, (x, y) => {
    const seam = 17 - Math.floor(Math.abs(x - 25) / 8);
    if (Math.abs(y - seam) < 1) return [41, 12, 24, 255];
    if (Math.abs(y - seam) < 4) return [150, 30, 85, 255];
    return [170, 122, 134, 255];
  });
  const [lips, opened] = mouthLayers(input, box);
  assert.equal(classify(lips.name), 'lips');
  assert.equal(classify(opened.name), 'mouth');
  assert.ok(opened.h > lips.h);
  let before = 0,
    after = 0;
  scan(lips, (x, y, c) => {
    assert.deepEqual(c, [...input.getContext('2d')!.getImageData(x, y, 1, 1).data]);
    if (c[0] === 41) before++;
  });
  scan(opened, (_x, _y, c) => {
    if (c[0] === 41) after++;
    assert.ok(c[0] <= 170);
  });
  assert.ok(before > 0 && after > before * 2);
});

test('a blank, a gradient, an isolated stroke or invalid box do not qualify as a complete eye or mouth', () => {
  const blank = raster(60, 40, () => [200, 180, 20, 255]);
  const ramp = raster(60, 40, (_x, y) => [6 * y, 5 * y, 4 * y, 255]);
  const line = raster(60, 40, (_x, y) => (y === 16 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  for (const source of [blank, ramp]) {
    assert.throws(() => eyeLayers(source, box, 'R'), /眼/);
    assert.throws(() => mouthLayers(source, box), /唇/);
  }
  assert.throws(() => eyeLayers(line, box, 'L'), /眼/);
  assert.throws(() => mouthLayers(blank, { ...box, x: -2 }), /唇/);
});
