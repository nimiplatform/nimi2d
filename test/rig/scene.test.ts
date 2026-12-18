import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mappedSubject } from '../../src/rig/scene';
import { resolveMap } from '../../src/rig/agent/partition';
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
