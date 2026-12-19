import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pixels } from '../../src/rig/artwork';
import { bindEyeSurfaces } from '../../src/rig/eye-surface';
import { neutral, poseMesh, skeleton, structure, type Layer, type Page } from '../../src/rig/rig';
import { eyelidOffsets } from '../../src/rig/seam';

function strip(
  name: string,
  x: number,
  y: number,
  w: number,
  h: number,
  ink = (_u: number, _v: number) => true,
): Layer {
  const data = new Uint8ClampedArray(4 * w * h);
  for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) if (ink(u, v)) data[4 * (v * w + u) + 3] = 255;
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ width: w, height: h, data: data.slice() }) }),
  } as unknown as HTMLCanvasElement;
  return { id: name, name, x, y, w, h, texture };
}

test('a slanted upper lash and a closed stroke share a line during a blink even when the pupil travels', () => {
  for (const mirror of [false, true]) {
    const x = mirror ? 24 : 96;
    const side = mirror ? 'R' : 'L';
    const prefix = 'eye_' + side + '_';
    const height = (u: number) => 2 + Math.floor((mirror ? 39 - u : u) / 4);
    const layers = [
      strip('face_base', 0, 0, 160, 100),
      strip(prefix + 'sclera', x, 40, 40, 16),
      strip(prefix + 'iris', x + 13, 42, 12, 10),
      strip(prefix + 'lash', x, 36, 40, 14, (u, v) => Math.abs(height(u) - v) <= 1),
      strip(prefix + 'closed', x, 43, 40, 3),
    ];
    const page: Page = { w: 160, h: 100, layers, warnings: [] };
    const { bind } = skeleton(page, structure(page, []));
    const parts = layers.map((layer) => ({ layer, joint: bind(layer) }));
    bindEyeSurfaces(parts, layers[0]);
    const lash = parts[3],
      closed = parts[4];
    const lid = eyelidOffsets(pixels(closed.layer.texture));
    for (const blink of [0.76, 0.8, 0.9]) {
      for (const gaze of [-1, 0, 1]) {
        const pose = { ...neutral, blink, gaze };
        for (const col of [12, 19, 27]) {
          const upper = { rest: [x + col + 0.5, 36 + height(col) + 0.5], uv: [], triangles: [] };
          const [u, v] = poseMesh(upper, lash.layer, { ...lash.joint, eyelid: lid }, pose, 0);
          const stroke = { rest: [u, 44.5], uv: [], triangles: [] };
          const [cx, cy] = poseMesh(stroke, closed.layer, closed.joint, pose, 0);
          assert.ok(
            Math.hypot(cx - u, cy - v) < 0.001,
            `${side} at ${col} with gaze ${gaze} and blink ${blink}`,
          );
        }
      }
    }
  }
});
