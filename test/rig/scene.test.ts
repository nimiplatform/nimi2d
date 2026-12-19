import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mappedSubject, registeredScene } from '../../src/rig/scene';
import { assignInk, resolveMap } from '../../src/rig/agent/partition';
import { subjectPixels } from '../../src/rig/foreground';

const width = 192,
  height = 144;
const pixel = (x: number, y: number) => y * width + x;

function scene(dx = 0, dy = 0, withSubject = true) {
  const data = new Uint8ClampedArray(width * height * 4);
  const regions = new Uint8Array(width * height);
  const guide = new Uint8ClampedArray(data.length);
  const map = new Uint8ClampedArray(data.length);
  const inks = [
    [0, 0, 0, 255],
    [230, 20, 10, 255],
    [5, 255, 70, 255],
    [20, 35, 225, 255],
  ];
  const region = (x: number, y: number) => {
    if (x < 32 || x >= 163 || y < 18 || y >= 124) return 0;
    if (x >= 51 && x < 72 && y >= 36 && y < 75) return 0;
    if (x >= 140 && y < 41) return 0;
    return x < 85 ? 1 : y < 85 ? 2 : 3;
  };
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      const area = withSubject ? region(x, y) : 0;
      const edge = area && x === 32;
      const paper = y < 65 ? [107 + x / 4, 185, 235] : [181, 149 + y / 8, 109];
      const paint = x > 111 && x < 131 && y > 40 && y < 60 ? paper : [32, 28, 15];
      const fill = edge ? paint.map((c, i) => (c + paper[i]) / 2) : area ? paint : paper;
      data.set([...fill, 255], 4 * p);
      const label = (regions[p] = region(x - dx, y - dy));
      map.set(inks[label], 4 * p);
      if (label) guide.set([90, 32, 52, 255], 4 * p);
    }
  return { src: { width, height, data }, regions, guide, map: { width, height, data: map } };
}

test('a registered plate separates a two-tone scene while protecting a paper-coloured solid patch and a real opening', () => {
  const { src, guide, regions } = scene();
  assert.equal(subjectPixels(src), null);
  const before = src.data.slice();
  for (const hint of [guide, { regions }]) {
    const result = mappedSubject(src, hint);
    assert.ok(result);
    const paint = (x: number, y: number) => result.ink.subarray(pixel(x, y) * 4, pixel(x, y) * 4 + 4);
    assert.equal(paint(60, 48)[3], 0);
    assert.deepEqual(paint(120, 48), before.subarray(pixel(120, 48) * 4, pixel(120, 48) * 4 + 4));
    const soft = paint(32, 93);
    assert.ok(Math.abs(soft[3] - 128) < 3);
    assert.ok(Math.abs(soft[0] - 32) < 3);
    assert.equal(paint(105, 30)[3], 255);
    assert.equal(paint(12, 95)[3], 0);
    assert.deepEqual(src.data, before);
  }
});
test('a measured one-pixel shift applies to interior labels too, with unchanged reference ink', () => {
  const a = scene(),
    b = scene(-1, 1);
  const cut = (t: typeof a) => resolveMap(t.map, t.src.data, t.src);
  const result = cut(b),
    aligned = cut(a);
  assert.equal(result.regions.length, 3);
  assert.deepEqual(result.ink, aligned.ink);
  assert.deepEqual(result.labels, aligned.labels);
  assert.ok(result.overlap > 0.98);
});
test('an unrelated scene, empty mask, stripe or far offset cannot use the map as its own proof', () => {
  const { src, regions } = scene(17, -12);
  assert.ok(!mappedSubject(src, { regions }));
  const bands = new Uint8Array(regions.length).map((_, p) => Number(p % width < 80));
  assert.ok(!mappedSubject(src, { regions: bands }));
  assert.ok(!mappedSubject(src, { regions: new Uint8Array(regions.length) }));
  const backdrop = scene(0, 0, false);
  assert.ok(!mappedSubject(backdrop.src, { regions: scene().regions }));
});

test('a registered scene can be inspected without accepting a conflicting paper silhouette', () => {
  const { src, regions, map } = scene();
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      if (!regions[p]) {
        const wash = x >= 8 && y >= 8 && x < width - 8 && y < height - 8;
        src.data.fill(wash ? 238 : 255, 4 * p, 4 * p + 3);
      }
      // The plate mistook an interior mark for a hole. Registration alone
      // cannot decide whether to restore it or a real background opening.
      if (x >= 96 && x < 105 && y >= 50 && y < 56) {
        regions[p] = 0;
        map.data.set([0, 0, 0, 255], 4 * p);
      }
    }
  const before = src.data.slice();
  const labels = regions.slice();
  const alpha = (image: Uint8ClampedArray, x: number, y: number) => image[4 * pixel(x, y) + 3];
  const original = mappedSubject(src, { regions });
  assert.ok(original);
  assert.equal(alpha(original.ink, 14, 60), 255);
  assert.throws(() => resolveMap(map, src.data, src), /轮廓/);
  const preview = registeredScene(src, { regions });
  assert.ok(preview);
  assert.equal(alpha(preview.ink, 14, 60), 0);
  assert.equal(alpha(preview.ink, 60, 48), 0);
  assert.equal(alpha(preview.ink, 100, 52), 0);
  assert.equal(alpha(preview.ink, 110, 52), 255);
  assert.deepEqual(src.data, before);
  assert.deepEqual(regions, labels);
  assert.deepEqual(mappedSubject(src, { regions })?.ink, original.ink);
  assert.throws(() => resolveMap(map, src.data, src), /轮廓/);
});

test('a registered outline cannot silently remove an independent pale or dark part', () => {
  for (const shade of [235, 30]) {
    const { src, regions, map } = scene();
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const p = pixel(x, y);
        if (!regions[p]) {
          const detached = x >= 8 && x < 22 && y >= 44 && y < 67;
          src.data.fill(detached ? shade : 255, 4 * p, 4 * p + 3);
        }
      }
    const at = pixel(15, 55) * 4 + 3;
    assert.equal(registeredScene(src, { regions })?.ink[at], 0);
    assert.equal(mappedSubject(src, { regions })?.ink[at], 255);
    const plate = resolveMap(map, src.data, src);
    assert.ok(plate.detached.mask[pixel(15, 55)]);
    const colors = plate.regions.map((_, i) => ({
      label: 'part' + i,
      region: i + 1,
      role: 'arm' as const,
      overlap: 0,
    }));
    assert.throws(() => assignInk(width, plate, colors), /独立部件/);
  }
});

test('an explicit scene preview still needs opaque artwork and a matching contour on both axes', () => {
  const { src, regions } = scene();
  // A two-pixel shift is outside this canvas's one-pixel registration
  // range, even though its strongest edges still reach the inner band.
  for (const [x, y] of [
    [2, 0],
    [0, -2],
    [17, -12],
  ]) {
    assert.ok(!registeredScene(src, { regions: scene(x, y).regions }));
  }
  assert.ok(!registeredScene(src, { regions: regions.subarray(1) }));
  assert.ok(!registeredScene(scene(0, 0, false).src, { regions }));
  src.data[3] = 254;
  assert.ok(!registeredScene(src, { regions }));
  assert.equal(mappedSubject(src, { regions })?.ink[3], 254);
});

test('an exact outline inside stronger hatching is reviewable only with support on both axes', () => {
  const data = new Uint8ClampedArray(width * height * 4);
  const regions = new Uint8Array(width * height);
  const box = (x: number, y: number) => x >= 14 && y >= 14 && x < width - 14 && y < height - 14;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = pixel(x, y);
      regions[p] = Number(box(x, y));
      const hatch = ((x < 10 || x >= width - 10) && !(y % 2)) || ((y < 10 || y >= height - 10) && !(x % 2));
      const grey = regions[p] ? 58 : hatch ? 8 : 180;
      data.set([grey, grey, grey, 255], p * 4);
    }
  const src = { width, height, data };
  assert.equal(registeredScene(src, { regions }), null);
  const preview = (dx: number, dy: number) =>
    registeredScene(
      src,
      {
        regions: regions.map((_, i) => regions[i - dx - dy * width] ?? 0),
      },
      true,
    );
  const original = preview(0, 0);
  assert.ok(original);
  assert.equal(original.ink[4 * pixel(50, 50) + 3], 255);
  assert.equal(original.ink[4 * pixel(3, 3) + 3], 0);
  assert.deepEqual(preview(1, 0)?.aligned, original.aligned);
  for (const [x, y] of [
    [2, 0],
    [0, -2],
    [-12, 8],
  ])
    assert.equal(preview(x, y), null);
  for (let y = 0; y < height; y++) data.copyWithin(y * width * 4, 50 * width * 4, 51 * width * 4);
  assert.equal(preview(0, 0), null);
});
