import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pixels } from '../../src/rig/artwork';
import { bindEyeSurfaces } from '../../src/rig/eye-surface';
import { defaultMotion, motion, sample, neutral, poseMesh, skeleton, structure, type Page, type Pose } from '../../src/rig/rig';
import { rasterize } from '../../src/rig/seam';
import { buildFigure, type Figure } from '../../src/rig/stage';

type Part = Figure['parts'][number];

// The silhouette is inside the face texture, and the lash has padding
// beyond that silhouette. A bounding-box test would miss both details.
function portrait(mirrored = false, faceGain = 1, complete = false) {
  const page: Page = { w: 200, h: 128, layers: [], warnings: [] };
  function add(
    name: string,
    x: number,
    y: number,
    w: number,
    h: number,
    ink: (u: number, v: number) => boolean = () => true,
  ) {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let v = 0; v < h; v++)
      for (let u = 0; u < w; u++)
        if (ink(mirrored ? w - 1 - u : u, v)) data.set([90, 60, 50, 255], 4 * (u + v * w));
    const texture = {
      width: w,
      height: h,
      getContext: () => ({
        getImageData: () => ({ width: w, height: h, data: data.slice() }),
      }),
    } as unknown as HTMLCanvasElement;
    page.layers.push({
      id: 'p' + page.layers.length,
      name,
      x: mirrored ? page.w - x - w : x,
      y,
      w,
      h,
      texture,
    });
  }
  add('face', 10, 8, 180, 112, (u, v) => u >= 10 && u < 158 && (v < 36 || u < 151));
  add('eye_L_sclera', 145, 48, 16, 9);
  add('eye_L_lash', 143, 46, 21, 6, (u) => u < 18);
  add(
    'eye_L_closed',
    143,
    48,
    18,
    7,
    (u, v) => Math.abs(v - 2 - Math.round(3 * Math.sin((Math.PI * u) / 18))) <= 1,
  );
  add('eye_R_sclera', 61, 48, 20, 9);
  add('eye_R_closed', 61, 51, 20, 3);
  if (complete) {
    add('mouth_closed', 93, 79, 22, 4);
    add('mouth_open', 93, 78, 22, 10);
    add('body', 37, 98, 100, 28);
    add('collar', 51, 99, 50, 23);
    add('arm_L', 141, 97, 10, 31);
    add('hair', 46, 8, 92, 55);
  }
  const settings = structure(page, [
    { kind: 'bind', layer: 'p0', settings: { role: 'face', gain: faceGain } },
  ]);
  return buildFigure(page, settings);
}

function draw(part: Part, pose: Pose, constrained = true) {
  const { layer, mesh, joint } = part;
  return poseMesh(mesh, layer, constrained ? joint : { ...joint, eyeSurface: undefined }, pose, 0);
}

function footprint(parts: Part[], pose: Pose, constrained = true) {
  const [head, white, lash, lid] = parts;
  const box = { x: white.layer.x - 36, y: 40, w: 96, h: 30 };
  const w = 8 * box.w,
    h = 8 * box.h;
  const surface = new Uint8Array(w * h);
  let outside = 0;
  const counts: number[] = [];
  for (const [j, part] of [head, white, lash, lid].entries()) {
    const xy = draw(part, pose, constrained),
      image = pixels(part.map);
    let visible = 0;
    rasterize(
      { mesh: part.mesh, xy, image },
      box,
      w,
      h,
      (i) => {
        if (!j) surface[i] = 1;
        else if (!surface[i]) outside++;
        visible++;
      },
      128,
    );
    counts.push(visible);
  }
  return { outside, counts };
}

test('the painted eye stays on either cheek during a turn without cropping its open or closed ink', () => {
  for (const mirrored of [true, false])
    for (const gain of [1, 0.6]) {
      const { parts } = portrait(mirrored, gain);
      const turn = mirrored ? -1 : 1;
      for (const p of parts.slice(1)) {
        assert.deepEqual(draw(p, neutral), draw(p, neutral, false));
        assert.deepEqual(draw(p, { ...neutral, blink: 1 }), draw(p, { ...neutral, blink: 1 }, false));
      }
      for (const blink of [0, 0.45, 0.85, 1]) {
        const pose = { ...neutral, turn, blink };
        const prior = footprint(parts, pose, false),
          actual = footprint(parts, pose);
        if (blink === 0 || blink === 1) assert.ok(prior.outside > 0);
        assert.equal(actual.outside, 0);
        if (!blink) {
          assert.ok(actual.counts[1] > 0 && actual.counts[2] > 0);
          assert.equal(actual.counts[3], 0);
        }
        if (blink === 1) {
          assert.equal(actual.counts[1] + actual.counts[2], 0);
          assert.ok(actual.counts[3] > 0);
        }
        for (const p of parts.slice(4)) assert.deepEqual(draw(p, pose), draw(p, pose, false));
      }
    }
});

test('depth returns on a turn away from the edge, and hidden gaze cannot move the closed lid', () => {
  const { parts } = portrait();
  const pose = { ...neutral, turn: -1, gaze: 1 };
  for (const p of parts.slice(1, 4)) assert.deepEqual(draw(p, pose), draw(p, pose, false));
  const [, white] = parts;
  assert.deepEqual(draw(white, { ...neutral, gaze: 1 }), draw(white, neutral));
  const mask = pixels(white.layer.texture).data;
  const full = draw(white, { ...neutral, turn: 1 });
  assert.notDeepEqual(full, draw(white, neutral));
  assert.deepEqual(pixels(white.layer.texture).data, mask);
});

test('the iris still travels across the clipped aperture; gaze cannot pull a fully closed lid', () => {
  const { parts, page } = portrait();
  const pupil = { ...page.layers[1], id: 'p6', name: 'eye_L_iris', x: 150, w: 6 };
  const paired = { ...page, layers: [...page.layers, pupil] };
  const rig = skeleton(paired, structure(paired, []));
  for (const p of parts) Object.assign(p.joint, rig.bind(p.layer));
  bindEyeSurfaces(parts, page.layers[0]);
  const [, eye, , lid] = parts;
  for (const turn of [0, 0.55, 1]) {
    const blink = { ...neutral, turn, blink: 1 };
    assert.deepEqual(draw(lid, { ...blink, gaze: 1 }), draw(lid, { ...blink, gaze: -1 }));
    const look = (gaze: number) => ({ ...neutral, turn, gaze });
    for (const gaze of [-1, 0, 1]) assert.equal(footprint(parts, look(gaze)).outside, 0);
    const left = draw(eye, look(1)),
      right = draw(eye, look(-1));
    const xs = eye.mesh.rest.flatMap((x, i) => (i % 2 === 0 && x === 153 ? [left[i] - right[i]] : []));
    assert.ok(xs.length > 0 && xs.every((difference) => difference > pupil.w / 2));
  }
});


test('local yaw moves features relative to the cheeks without dragging the neck or shoulders', () => {
  assert.throws(() => motion.parse({ ...defaultMotion, yaw: 1.1 }));
  for (const mirrored of [true, false]) {
    const { parts } = portrait(mirrored, 1, true);
    for (const turn of [0, -1, 1]) {
      const prior = { ...defaultMotion, turn };
      const next = { ...prior, yaw: mirrored ? -1 : 1 };
      for (const ms of [0, 470, 950, 1460, 2120, 3200]) {
        const old = sample(prior, ms), pose = sample(next, ms);
        assert.deepEqual(old, sample({ ...prior, yaw: 0 }, ms));
        for (const part of parts) {
          const actual = draw(part, pose);
          const original = draw(part, old);
          if (ms === 0 || ms === 3200 || ['arm', 'body', 'collar'].includes(part.joint.role))
            assert.deepEqual(actual, original);
          if (part.joint.role === 'face')
            for (let i = 0; i < actual.length; i += 2)
              if (part.mesh.rest[i + 1] >= 112) assert.equal(actual[i], original[i]);
          if (ms === 1460 && (part.joint.role === 'white' || part.joint.role === 'hair'))
            assert.ok(actual.some((x, i) => !(i % 2) && (x - original[i]) * next.yaw > 2));
        }
      }
    }
  }
});

test('local projection keeps the far lash and closed ink on the painted cheek', () => {
  for (const mirrored of [true, false]) {
    const { parts } = portrait(mirrored, 1, true);
    for (const turn of [0, -1, 1])
      for (const yaw of [1, -1])
        for (const blink of [0, 0.45, 0.85, 1]) {
          const { counts, outside } = footprint(parts, { ...neutral, yaw, turn, blink });
          assert.equal(outside, 0, JSON.stringify({ mirrored, yaw, turn, blink }));
          if (!blink) assert.ok(counts[1] > 0 && counts[2] > 0 && !counts[3]);
          if (blink === 1) assert.ok(!counts[1] && !counts[2] && counts[3] > 0);
        }
  }
});
