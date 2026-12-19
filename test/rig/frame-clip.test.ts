import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AnimationClip,
  AnimationMixer,
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  Group,
  Mesh,
  MeshBasicMaterial,
  NumberKeyframeTrack,
  Vector3,
} from 'three';
import { cropBakedSurface } from '../../src/rig/frame-clip';
import { rasterize } from '../../src/rig/seam';

const page = { w: 200, h: 100 };
const budget = 64 * 1024 * 1024;
const image = { width: 160, height: 60, data: new Uint8ClampedArray(160 * 60 * 4) };
for (let y = 0; y < image.height; y++)
  for (let x = 0; x < image.width; x++) {
    image.data[(y * image.width + x) * 4 + 3] =
      x > 115 && x < 125 && y > 15 && y < 44 ? 0 : Math.min(255, (y + 1) * 50, (160 - x) * 40);
  }

function surface(dx: number, dy = 0, control?: 'mouthClose' | 'jawOpen') {
  const geometry = new BufferGeometry();
  const rest = [
    [20, 20],
    [180, 20],
    [180, 80],
    [20, 80],
  ];
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  geometry.setAttribute(
    'position',
    new BufferAttribute(Float32Array.from(rest.flatMap(([x, y]) => [x / 50 - 2, 1 - y / 50, 0])), 3),
  );
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
  geometry.morphTargetsRelative = true;
  const delta = (x: number, y: number, name: string) => {
    const shape = new BufferAttribute(Float32Array.from(rest.flatMap(() => [x / 50, -y / 50, 0])), 3);
    shape.name = name;
    return shape;
  };
  const shapes = [delta(dx, dy, 't1000')];
  if (control) shapes.push(delta(10, 0, control));
  geometry.morphAttributes.position = shapes;
  const map = new DataTexture(new Uint8Array(image.data), image.width, image.height);
  const mesh = new Mesh(geometry, new MeshBasicMaterial({ map, transparent: true }));
  mesh.name = 'p0';
  const track = new NumberKeyframeTrack(
    'p0.morphTargetInfluences',
    [0, 1, 2],
    control ? [0, 0, 1, 0, 0, 0] : [0, 1, 0],
  );
  const group = new Group();
  group.add(mesh);
  return { mesh, track, group };
}

function playback({ mesh, track, group }: ReturnType<typeof surface>) {
  const mixer = new AnimationMixer(group);
  mixer.clipAction(new AnimationClip('Listening', 2, [track])).play();
  const g = mesh.geometry,
    uv = Array.from(g.attributes.uv.array),
    triangles = Array.from(g.index!.array);
  return (t: number) => {
    mixer.setTime(t);
    const xy = new Float32Array(uv.length),
      p = new Vector3();
    for (let j = 0; j < uv.length; j += 2) {
      mesh.getVertexPosition(j / 2, p);
      xy[j] = 100 + p.x * 50;
      xy[j + 1] = 50 - p.y * 50;
    }
    return { mesh: { uv, triangles, rest: Array.from(xy) }, xy, image };
  };
}
function alpha(part: ReturnType<ReturnType<typeof playback>>) {
  const result = new Uint8Array(page.w * page.h);
  rasterize(
    part,
    { x: 0, y: 0, ...page },
    page.w,
    page.h,
    (p, i) => {
      result[p] = image.data[i * 4 + 3];
    },
    1,
  );
  return result;
}

test('the fixed frame preserves source UV, translucent borders and a sleeve opening during independent playback', () => {
  const src = surface(40, 0),
    out = surface(40, 0);
  const map = out.mesh.material.map;
  cropBakedSurface(out.mesh, out.track, page, budget);
  assert.equal(out.mesh.material.map, map);
  const a = playback(src),
    b = playback(out);
  for (const t of [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]) {
    const before = alpha(a(t)),
      after = alpha(b(t));
    assert.ok(before.includes(50));
    assert.equal(after[page.w * 45 + 140 + Math.round(Math.min(t, 2 - t) * 40)], 0);
    assert.deepEqual(after, before);
  }
});

test('simultaneous vertical and horizontal exits stay in the page without dragging interior artwork', () => {
  for (const [dx, dy] of [
    [32, 32],
    [-32, -32],
  ]) {
    const out = surface(dx, dy);
    cropBakedSurface(out.mesh, out.track, page, budget);
    const at = playback(out);
    for (let ms = 0; ms <= 2000; ms += 13) {
      const { xy, mesh } = at(ms / 1000),
        amount = Math.min(ms, 2000 - ms) / 1000;
      for (let i = 0; i < xy.length; i++) {
        const limit = i % 2 ? page.h : page.w;
        const desired = 20 + mesh.uv[i] * (i % 2 ? 60 : 160) + (i % 2 ? dy : dx) * amount;
        assert.ok(xy[i] >= -0.0001 && xy[i] <= limit + 0.0001);
        assert.ok(Math.abs(xy[i] - Math.max(0, Math.min(limit, desired))) <= 0.501);
      }
    }
  }
});

test('an uncut mesh is left intact, including the independent speech overlay', () => {
  for (const control of [undefined, 'jawOpen', 'mouthClose'] as const) {
    const { mesh, track } = surface(8, 0, control);
    const { times, values } = track,
      { index, attributes, morphAttributes } = mesh.geometry;
    const position = attributes.position,
      shapes = morphAttributes.position;
    cropBakedSurface(mesh, track, page, budget);
    assert.equal(mesh.geometry.index, index);
    assert.equal(mesh.geometry.attributes.position, position);
    assert.equal(mesh.geometry.morphAttributes.position, shapes);
    assert.equal(track.times, times);
    assert.equal(track.values, values);
  }
});
test('a crop keeps the same idle weights on every new vertex and leaves room for live speech', () => {
  for (const speech of [false, true]) {
    const { mesh, track } = speech ? surface(4, 0, 'jawOpen') : surface(36);
    const idle = [{
      name: 'inhale', keys: [0, 1, 2], weight: (t: number) => Number(t === 1),
      delta: Float32Array.from({ length: 12 }, (_, j) => j % 3 ? 0 : 0.7),
    }];
    cropBakedSurface(mesh, track, page, budget, idle);
    const base = mesh.geometry.attributes.position;
    assert.equal(idle[0].delta.length, base.count * 3);
    if (!speech) assert.ok(base.count > 4);
    for (let v = 0; v < base.count; v++) {
      const x = base.getX(v) + idle[0].delta[3 * v] + (speech ? 0.2 : 0);
      assert.ok(x <= 2 + 1e-6);
      if (!speech) {
        // The left edge can move 0.7, the right only 0.4. Every point
        // inserted by the listening cut must follow that same surface.
        const u = mesh.geometry.attributes.uv.getX(v);
        assert.ok(Math.abs(idle[0].delta[3 * v] - (0.7 - 0.3 * u)) < 1e-6);
      }
    }
    assert.equal(idle[0].delta[0], Math.fround(0.7));
  }
});

test('a thin cut may flatten on any frame edge without inverting the opposite corner', () => {
  for (const axis of [0, 1]) for (const sign of [-1, 1]) {
    const out = surface(0);
    const geometry = out.mesh.geometry;
    geometry.setIndex([0, 1, 2]);
    // A triangle crosses the edge at rest. Its inside quadrilateral
    // nearly flattens as the first two vertices reach the same edge.
    const edge = (axis ? 1 : 2) * sign;
    const start = [-0.6, -0.5, 0.5], end = [0.001, 0, -0.00008];
    const base = geometry.attributes.position, move = geometry.morphAttributes.position![0];
    for (let i = 0; i < 3; ++i) {
      base.setComponent(i, axis, edge + sign * start[i] / 50);
      base.setComponent(i, 1 - axis, [10, 11, 20][i] / 50);
      move.setComponent(i, axis, edge + sign * end[i] / 50 - base.getComponent(i, axis));
    }
    cropBakedSurface(out.mesh, out.track, page, budget);
    const at = playback(out);
    for (const t of [0, 0.5, 0.999, 1, 1.001, 1.5]) {
      const { xy, mesh: { triangles } } = at(t);
      assert.equal(triangles.length, 9);
      for (let i = 0; i < triangles.length; i += 3) {
        const [a, b, c] = triangles.slice(i, i + 3).map((v) => v * 2);
        const area = (xy[b] - xy[a]) * (xy[c + 1] - xy[a + 1]) -
          (xy[b + 1] - xy[a + 1]) * (xy[c] - xy[a]);
        assert.ok(area * sign * (axis ? -1 : 1) >= -1e-6);
      }
    }
  }
});

test('motion and speech can cross together even when each shape fits on its own', () => {
  for (const control of ['jawOpen', 'mouthClose'] as const) {
    const { mesh, track } = surface(15, 0, control);
    assert.throws(() => cropBakedSurface(mesh, track, page, budget), /口型/);
  }
});
test('cropping refuses a fold between upright poses and rejects oversized output before allocation', () => {
  const { mesh, track } = surface(0);
  const shape = mesh.geometry.morphAttributes.position![0];
  // Both axes change sign at different times. The endpoint keeps its winding.
  for (let i = 0; i < 4; i++) shape.setXY(i, [3.8, -2.8, -2.8, 3.8][i], [-1.1, -1.1, 1, 1][i]);
  assert.throws(() => cropBakedSurface(mesh, track, page, budget), /翻折/);
  const a = surface(30),
    b = surface(1000);
  assert.throws(() => cropBakedSurface(a.mesh, a.track, page, 16), /64 MiB/);
  assert.throws(() => cropBakedSurface(b.mesh, b.track, page, budget), /减小越界幅度/);
});
