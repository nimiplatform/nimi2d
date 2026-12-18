import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  defaultMotion,
  neutral,
  poseMesh,
  sample,
  structure,
  type Layer,
  type Page,
} from '../../src/rig/rig';
import { bakePart, buildFigure } from '../../src/rig/stage';
import { eyelidOffsets } from '../../src/rig/seam';

function layer(id: string, name: string, x: number, y: number, w: number, h: number, stroke = false): Layer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let col = 0; col < w; col++) {
    const mid = 4 + Math.round(15 * Math.sin((Math.PI * (col + 0.5)) / w));
    for (let row = 0; row < h; row++) {
      if (!stroke || Math.abs(mid - row) <= 3) data[(row * w + col) * 4 + 3] = 255;
    }
  }
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
  } as unknown as HTMLCanvasElement;
  return { id, name, x, y, w, h, texture };
}

const page: Page = {
  w: 864,
  h: 1152,
  warnings: [],
  layers: [
    layer('p0', 'face_base', 220, 108, 410, 375),
    layer('p1', 'eye_L_sclera', 466, 282, 124, 60),
    layer('p2', 'eye_L_lashes', 466, 282, 124, 60),
    layer('p3', 'eye_L_closed', 466, 312, 124, 24, true),
  ],
};
const f = buildFigure(page, structure(page, []));
const [, white, lash, closed] = f.parts;

test('a separate crease does not pull the closing stroke away from the curved lash', () => {
  const width = 25,
    height = 32;
  for (const flip of [false, true]) {
    const data = new Uint8ClampedArray(width * height * 4);
    const row = (y: number) => (flip ? height - 1 - y : y);
    const arc = (x: number) => 16 + Math.round(4 * Math.sin((x / (width - 1)) * Math.PI));
    for (let x = 0; x < width; x++) {
      for (let y = arc(x) - 1; y <= arc(x) + 1; y++) data[(row(y) * width + x) * 4 + 3] = 255;
      // The crease is locally thicker at one end. Both strokes use the
      // same ink, so neither color nor always picking the lower stroke works.
      for (let y = 3; y <= (x < 5 ? 7 : 3); y++) data[(row(y) * width + x) * 4 + 3] = 255;
    }
    const original = data.slice();
    const offsets = eyelidOffsets({ width, height, data });
    for (let x = 0; x < width; x++) assert.equal((offsets[x] + 0.5) * height, row(arc(x)) + 0.5);
    assert.deepEqual(data, original);
  }
});

test('a closing eye follows the actual ink of the curved lid instead of leaving a straight second line', () => {
  const offsets = eyelidOffsets({
    width: 2,
    height: 2,
    data: new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255]),
  });
  assert.deepEqual(Array.from(offsets), [-0.25, 0.25]);
  const rest = [474.5, 324, 527.5, 324, 580.5, 324];
  const geometry = { rest, uv: [], triangles: [] };
  const pose = { ...neutral, blink: 0.93 };
  const trace = (part: typeof white) => poseMesh(geometry, part.layer, part.joint, pose, 0);
  const center = trace(white);
  assert.deepEqual(center, trace(lash));
  assert.ok(center[3] > center[1] + 9 && center[3] > center[5] + 9);
  const line = poseMesh(
    { ...geometry, rest: [474.5, 319.5, 527.5, 331.5, 580.5, 320.5] },
    closed.layer,
    closed.joint,
    pose,
    0,
  );
  for (let i = 1; i < line.length; i += 2) assert.ok(Math.abs(line[i] - center[i]) < 1.1);
  const half = poseMesh(geometry, white.layer, white.joint, { ...neutral, blink: 0.5 }, 0);
  assert.equal(half[3], 324);
});

test('eye correction and LINEAR export preserve exact closure timing and synchronized opening', () => {
  const height = (v: Float32Array) => {
    const y = v.filter((_, i) => i % 2 === 1);
    return Math.max(...y) - Math.min(...y);
  };
  for (const blinkMs of [40, 120, 230, 420]) {
    for (const leftCorrection of [-1, 1]) {
      const motion = { ...defaultMotion, turn: 1, blinkMs, leftCorrection };
      const end = 860 + blinkMs;
      const at = (ms: number) =>
        poseMesh(white.mesh, white.layer, white.joint, sample(motion, ms), leftCorrection);
      const keys = bakePart(white, motion),
        values = keys.map(at);
      assert.ok(keys.includes(860) && keys.includes(end));
      for (const t of [859, end + 1]) assert.ok(height(at(t)) > 0, 'hidden outside the hold at ' + t);
      for (let t = 755; t <= end + 160; t++) {
        const actual = at(t);
        const i = keys.findIndex((ms) => ms >= t);
        const amount = (t - keys[i - 1]) / (keys[i] - keys[i - 1]);
        const planned = Float32Array.from(values[i - 1], (v, j) => v + (values[i][j] - v) * amount);
        if (t >= 860 && t <= end) {
          assert.equal(height(actual), 0);
          assert.equal(height(planned), 0);
        }
        for (let k = 0; k < actual.length; k += 2) {
          const error = Math.hypot(actual[k] - planned[k], actual[k + 1] - planned[k + 1]);
          assert.ok(error < 0.25, 'eye export drift ' + error + ' at ' + t);
        }
      }
    }
  }
});
