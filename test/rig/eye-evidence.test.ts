import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eyeEvidence } from '../../src/rig/agent/eye-evidence';
import { assertEyeOwnership, EyeOwnershipIssue } from '../../src/rig/agent/eye-ownership';
import type { Active } from '../../src/rig/project';
import type { Layer, Role } from '../../src/rig/rig';
import { pixels } from '../../src/rig/artwork';

type Piece = Omit<Layer, 'id'>;
// The source layers are copied on an integer grid. Chromium checks the
// enlarged board. Here we inspect the measurements and original pixels.
function image(w = 0, h = 0, alpha = (x: number, y: number) => 255) {
  let data = new Uint8ClampedArray(4 * w * h);
  for (let i = 0; i < w * h; i++) data.set([34, 28, 16, alpha(i % w, Math.floor(i / w))], 4 * i);
  const surface = {
    width: w,
    height: h,
    getContext() {
      const { width, height } = surface;
      if (!data.length) data = new Uint8ClampedArray(4 * width * height);
      return {
        getImageData: () => ({ data: data.slice(), width, height }),
        clearRect: () => data.fill(0),
        putImageData: (frame: ImageData) => data.set(frame.data),
        fillRect() {},
        fillText() {},
        drawImage: (src: HTMLCanvasElement, x: number, y: number) => {
          if (!Number.isInteger(x) || !Number.isInteger(y)) return;
          const input = pixels(src);
          for (let j = 0; j < src.height; j++)
            for (let i = 0; i < src.width; i++) {
              const offset = 4 * (j * src.width + i);
              if (i + x < 0 || i + x >= width || j + y < 0 || j + y >= height || !input.data[offset + 3])
                continue;
              data.set(input.data.subarray(offset, offset + 4), 4 * ((j + y) * width + i + x));
            }
        },
      };
    },
  };
  return surface as unknown as HTMLCanvasElement;
}
test.before(() =>
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => image() },
  }),
);
test.after(() => Reflect.deleteProperty(globalThis, 'document'));

const source = image(40, 32);
const white = { name: 'eye_R_sclera', x: 6, y: 4, w: 8, h: 5, texture: image(8, 5) };
const iris = { name: 'eye_R_iris', x: 8, y: 5, w: 4, h: 3, texture: image(4, 3) };
function face(texture = image(12, 8)): Layer {
  return { id: 'p0', name: 'face', x: 4, y: 2, w: 12, h: 8, texture };
}
const part = (layer: Layer, role: Role, dir = -1) => ({ layer, map: layer.texture, joint: { role, dir } });
function portrait(original = face(), current = face(), above: ReturnType<typeof part>[] = []) {
  const body = part({ ...iris, id: 'p1' }, 'body');
  return {
    page: { w: 20, h: 16 },
    original: { page: { layers: [original] } },
    figure: { parts: [body, part(current, 'face'), ...above] },
  } as unknown as Active;
}
function reject(work: Active, pieces: Piece[] = [white, iris]) {
  try {
    assertEyeOwnership(work, pieces);
  } catch (error) {
    assert.ok(error instanceof EyeOwnershipIssue);
    const result = eyeEvidence(work, source, error);
    assert.ok(result);
    return { error, ...result };
  }
  assert.fail('expected an ownership failure');
}
test('a single failed pigment pinpoints the original cut, current paint and actual foreground separately', () => {
  const gap = (x: number) => face(image(12, 8, (u, v) => (u === x - 4 && v === 4 ? 0 : 255)));
  const veil = part(
    { id: 'p2', name: 'fringe', x: 11, y: 5, w: 1, h: 1, texture: image(1, 1, () => 1) },
    'hair',
  );
  const own = part({ ...iris, id: 'p3' }, 'white');
  const work = portrait(gap(9), gap(10), [veil, own]);
  const surfaces = [source, white.texture, iris.texture, ...work.figure.parts.map((p) => p.map)];
  const original = surfaces.map((p) => pixels(p).data);
  const { error, details } = reject(work);
  assert.equal(error.reason, 'foreground');
  assert.deepEqual(error.point, [11, 5]);
  assert.equal(details.side, 'viewerLeft');
  assert.deepEqual(details.cropXYWH, [6, 4, 8, 5]);
  assert.deepEqual(
    details.spots.map((s) => [s.kind, s.sampleXY, s.pixels]),
    [
      ['foreground', [11, 5], 1],
      ['original', [9, 6], 1],
      ['current', [10, 6], 1],
    ],
  );
  assert.deepEqual(details.spots[0].faceYX, [438, 625]);
  assert.deepEqual(details.spots[0].sourceXY, [23, 11]);
  assert.deepEqual(details.spots[2].alpha, { originalFace: 255, currentFace: 0, foreground: 0 });
  assert.deepEqual(details.overlaps, [
    { layer: 'p2', plane: 'front', pixels: 1 },
    { layer: 'p1', plane: 'behind', pixels: 3 },
  ]);
  assert.deepEqual(
    surfaces.map((p) => pixels(p).data),
    original,
  );
  assert.equal(eyeEvidence(work, source, new Error(error.message)), undefined);
});
test('an unsupported highlight is distinct from lost skin or a shallow iris', () => {
  const glint = { name: 'eye_R_highlight', x: 13, y: 6, w: 1, h: 1, texture: image(1, 1) };
  const punctured = { ...white, texture: image(8, 5, (u, v) => (u === 7 && v === 2 ? 0 : 255)) };
  const blocked = reject(portrait(), [punctured, iris, glint]);
  assert.equal(blocked.details.reason, 'aperture');
  assert.equal(blocked.details.part, 'light');
  assert.deepEqual(blocked.error.point, [13, 6]);
  const line = { ...iris, name: 'eye_L_iris', h: 1, texture: image(4, 1) };
  const flat = reject(portrait(), [{ ...white, name: 'eye_L_sclera' }, line]);
  assert.equal(flat.details.side, 'viewerRight');
  assert.equal(flat.details.reason, 'depth');
  assert.equal(flat.details.spots[0].pixels, 4);
});
test('a slight edge clip remains valid, a missing backing and missing white donor remain refused', () => {
  assert.doesNotThrow(() =>
    assertEyeOwnership(portrait(face(image(12, 8, (x) => (x === 2 ? 0 : 255)))), [white, iris]),
  );
  const weak = (a: number) => portrait(face(image(12, 8, () => a)));
  const low = reject(weak(127)),
    faded = reject(weak(254));
  assert.equal(low.details.reason, 'visibility');
  assert.equal(faded.details.reason, 'donor');
  assert.equal(low.details.spots[0].pixels, 40);
  assert.equal(faded.details.spots[0].alpha.originalFace, 254);
});
