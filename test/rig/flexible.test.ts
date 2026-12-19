import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flexContacts, mountFlexible } from '../../src/rig/flexible';
import {
  type Layer,
  type FlexPin,
  type Point,
  type Pose,
  defaultMotion,
  poseMesh,
  sample,
  skeleton,
  structure,
  surfaceAnchor,
  triangulate,
} from '../../src/rig/rig';
import { paintedTriangles } from '../../src/rig/seam';
import { folded } from '../../src/rig/crop';
import type { Figure } from '../../src/rig/stage';

function drawing(paint: (x: number, y: number) => boolean) {
  const make = (id: string, name: string, x: number, y: number, w: number, h: number): Layer => {
    const image = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    for (let j = 0; j < w * h; j++)
      if (id !== 'p0' || paint(j % w, Math.floor(j / w))) image.data[4 * j + 3] = 255;
    const texture = {
      width: w,
      height: h,
      getContext: () => ({ getImageData: () => image }),
    } as unknown as HTMLCanvasElement;
    return { id, name, x, y, w, h, texture };
  };
  const layers = [
    make('p0', 'ribbon', 0, 0, 120, 84),
    make('p1', 'body', 0, 0, 15, 84),
    make('p2', 'support', 104, 0, 16, 84),
    make('p3', 'face', 24, 0, 50, 30),
  ];
  const page = { w: 120, h: 100, layers, warnings: [] };
  const rig = structure(page, [{ kind: 'bind', layer: 'p2', settings: { role: 'stationary' } }]);
  const { bind } = skeleton(page, rig);
  const parts = layers.map((layer) => {
    const map = layer.texture,
      ink = map.getContext('2d')!.getImageData(0, 0, layer.w, layer.h);
    const mesh = triangulate(layer, ink.data, layer.w, layer.h);
    mesh.triangles = paintedTriangles(mesh, ink);
    return { mesh, layer, map, joint: bind(layer) };
  });
  return { parts, structure: rig, issues: [] as string[] };
}

const times = [0, 370, 900, 1460, 2200, 3200];
const at = (p: Figure['parts'][number], pose: Pose) => poseMesh(p.mesh, p.layer, p.joint, pose, 0);
const pointAt = (p: Figure['parts'][number], point: Point, pose: Pose) => {
  const { chosen, weights, distanceSquared } = surfaceAnchor(p, point);
  assert.equal(distanceSquared, 0);
  const xy = at(p, pose);
  return [0, 1].map((k) => chosen.reduce((a, i, j) => a + weights[j] * xy[2 * i + k], 0));
};

test('a moving end bends a continuous strip without moving its support or drivers', () => {
  const art = drawing((_x, y) => y >= 32 && y < 48);
  const [item, hand, support] = art.parts;
  const before = times.map((t) => at(hand, sample(defaultMotion, t)));
  const pins: FlexPin[] = [
    { target: 'p1', point: [8.5, 40.5] },
    { target: 'p2', point: [110.5, 40.5] },
  ];
  const review = mountFlexible(art, 'p0', pins, times);
  assert.deepEqual(art.issues, []);
  assert.ok(review.travelPx > 0);
  assert.ok(review.separationPx < 0.001);
  for (const [i, t] of times.entries()) {
    const pose = sample(defaultMotion, t);
    assert.deepEqual(at(hand, pose), before[i]);
    assert.equal(folded(item.mesh, at(item, pose)), false);
    for (const [k, driver] of [hand, support].entries()) {
      const pt = pins[k].point,
        a = pointAt(item, pt, pose),
        b = pointAt(driver, pt, pose);
      assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.001);
    }
  }
  assert.deepEqual(at(item, sample(defaultMotion, 0)), at(item, sample(defaultMotion, 3200)));
});

test('nearby pieces do not pull through transparent pixels, and each contact is selectable', () => {
  const art = drawing((_x, y) => (y >= 30 && y <= 38) || (y >= 42 && y <= 50));
  const points = flexContacts(art, 'p0', 'p1');
  assert.equal(points.length, 2);
  const review = mountFlexible(
    art,
    'p0',
    [
      { target: 'p1', point: points[0] },
      { target: 'p2', point: [108.5, 46.5] },
    ],
    times,
  );
  assert.equal(review.issue, undefined);
  const pose = sample(defaultMotion, 1460);
  const top = pointAt(art.parts[0], [111.5, 35.5], pose);
  const bottom = pointAt(art.parts[0], [7.5, 45.5], pose);
  assert.ok(Math.hypot(top[0] - 111.5, top[1] - 35.5) > 1);
  assert.ok(Math.hypot(bottom[0] - 7.5, bottom[1] - 45.5) < 0.001);
});

test('two strips inside a single mesh row can be pinned independently', () => {
  const art = drawing((_x, y) => y === 32 || y === 35);
  const [item] = art.parts,
    original = item.mesh,
    source = structuredClone(original);
  const top: Point = [5.5, 32.5],
    bottom: Point = [109.5, 35.5];
  const report = mountFlexible(
    art,
    'p0',
    [
      { target: 'p1', point: top },
      { target: 'p2', point: bottom },
    ],
    times,
  );
  assert.equal(report.issue, undefined);
  const pose = sample(defaultMotion, 1460);
  const near = pointAt(item, [87.5, 32.5], pose);
  const far = pointAt(item, [87.5, 35.5], pose);
  assert.ok(near[0] > 89);
  assert.ok(Math.hypot(far[0] - 87.5, far[1] - 35.5) < 0.001);
  assert.deepEqual(original, source);
});

for (const [name, top, bottom, thickness] of [
  ['wide loop', 26, 63, 7],
  ['both arms of a tight bend in one mesh cell', 32, 35, 2],
] as const) {
  test('motion follows the ink around a bend: ' + name, () => {
    const art = drawing(
      (x, y) => y > top - thickness && y < bottom + thickness && (x >= 109 || y <= top || y >= bottom),
    );
    const [item, driver, contact] = art.parts;
    contact.layer.x = 0;
    contact.mesh.rest = contact.mesh.rest.map((v, i) => (i % 2 ? v : v - 104));
    const moving: Point = [6.5, top + 0.5],
      stationary: Point = [6.5, bottom + 0.5];
    const report = mountFlexible(
      art,
      'p0',
      [
        { target: 'p1', point: moving },
        { target: 'p2', point: stationary },
      ],
      times,
    );
    assert.equal(report.issue, undefined);
    const pose = sample(defaultMotion, 1460);
    const dx = (point: Point) => pointAt(item, point, pose)[0] - point[0];
    const move = pointAt(driver, moving, pose)[0] - moving[0];
    const upper = dx([39.5, moving[1]]),
      bend = dx([114.5, (moving[1] + stationary[1]) / 2]),
      lower = dx([39.5, stationary[1]]);
    assert.ok(move > upper && upper > bend && bend > lower && lower > 0);
  });
}

test('invalid pins and a forced fold leave the source free to edit', () => {
  for (const [point, reason] of [
    [[1.5, 1.5], /实色/],
    [[9.5, 35.5], /翻折/],
  ] as const) {
    const art = drawing((_x, y) => y >= 30 && y < 43),
      [item, driver] = art.parts;
    const mesh = item.mesh;
    driver.joint.held = (pose) =>
      Float32Array.from(driver.mesh.rest, (x, i) => (i % 2 ? x : x + pose.arm * 300));
    const result = mountFlexible(
      art,
      'p0',
      [
        { target: 'p1', point: [...point] },
        { target: 'p2', point: [110.5, 35.5] },
      ],
      times,
    );
    assert.match(result.issue ?? '', reason);
    assert.equal(item.mesh, mesh);
    assert.equal(item.joint.held, undefined);
    assert.ok(art.issues.length);
  }
});
