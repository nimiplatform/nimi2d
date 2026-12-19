import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shadowMask, type ShadowChoice } from '../../src/rig/agent/shadow';

function scene(paper = [204, 216, 191], kind = 'soft') {
  const w = 160, h = 112;
  const data = new Uint8ClampedArray(w * h * 4);
  const owners = new Uint8Array(w * h);
  const ground = new Set<number>();
  const protectedInk = new Set<number>();
  const at = (x: number, y: number) => y * w + x;
  const choice: ShadowChoice = {
    mode: 'lift',
    area: { x: 8, y: 48, w: 144, h: 59 },
    layers: ['p1', 'p2'],
    paper: [12, 100],
    shadow: [80, 82],
    keep: [[48, 73], [112, 76]],
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = at(x, y);
      const d = 1 - ((x - 80) / 61) ** 2 - ((y - 80) / 20) ** 2;
      const shade = kind === 'base' ? (d > 0 ? 0.27 : 0) : 0.27 * Math.max(0, d);
      const color = paper.map(v => v * (1 - shade));
      data.set([...color, 255], 4 * p);
      if (shade > 0.05) {
        ground.add(p);
        owners[p] = x < 72 ? 1 : x > 88 ? 2 : 3;
      }
      // A dark contour, a light rim and two differently coloured shoes.
      const left = x >= 34 && x < 63, right = x >= 98 && x < 126;
      if ((left || right) && y >= 63 && y <= 82) {
        let dye = left ? [120, 39, 66] : [149, 149, 149];
        if (y === 82 || x === 34 || x === 62 || x === 98 || x === 125) dye = [36, 23, 35];
        if (y === 81) dye = [247, 240, 235];
        if (kind !== 'same') data.set(dye, 4 * p);
        owners[p] = left ? 1 : 2;
        protectedInk.add(p);
      }
      if (kind === 'veil' && x >= 126 && x < 140 && y <= 85) {
        data.set(color.map(v => 0.8 * v + 0.2 * 138), 4 * p);
        owners[p] = 2;
        protectedInk.add(p);
      }
    }
  }
  const source = { width: w, height: h, data } as ImageData;
  const mask = (input: Partial<ShadowChoice> = {}) =>
    shadowMask(source, owners, { ...choice, ...input });
  return { choice, mask, data, owners, at, protectedInk, ground };
}

test('one soft shadow crosses the layer overlap without cutting either shoe or bright trim', () => {
  for (const paper of [[204, 216, 191], [247, 189, 128], [173, 210, 244]]) {
    const { mask, data, owners, at, ground, protectedInk } = scene(paper);
    const rgba = data.slice(), layers = owners.slice();
    const result = mask();
    const { points } = result;
    assert.ok(points.length > 1000);
    assert.ok(points.every(p => ground.has(p) && !protectedInk.has(p)));
    assert.equal(new Set(points).size, points.length);
    assert.deepEqual(new Set(points.map(p => owners[p])), new Set([1, 2, 3]));
    assert.ok(Math.abs(result.mask[at(80, 80)] / 255 - 0.27) < 0.01);
    assert.deepEqual(mask({ mode: 'remove' }).points, points);
    assert.deepEqual(data, rgba);
    assert.deepEqual(owners, layers);
  }
});

test('a connected keep sample, uncertain fabric or a solid platform needs another decision', () => {
  assert.throws(() => scene(undefined, 'same').mask(), /保留/);
  assert.throws(() => scene(undefined, 'base').mask(), /底座/);
  assert.throws(() => scene(undefined, 'veil').mask(), /框外|薄纱/);
});

test('refuse a cut through another layer, a bad crop, swapped samples or pre-existing transparency', () => {
  const { choice, mask, owners, data, at } = scene();
  assert.throws(() => mask({ keep: choice.keep.slice().reverse() }), /顺序/);
  assert.throws(() => mask({ paper: choice.shadow }), /空白/);
  assert.throws(() => mask({ shadow: choice.paper }), /较深/);
  assert.throws(() => mask({ shadow: [80.5, 82] }), /框/);
  assert.throws(() => mask({ area: { ...choice.area, h: 65 } }), /框/);
  assert.throws(() => mask({ area: { ...choice.area, y: 69, h: 38 } }), /框外/);
  const i = at(80, 82);
  owners[i] |= 4;
  assert.throws(() => mask(), /图层/);
  owners[i] = 3;
  data[4 * i + 3] = 128;
  assert.throws(() => mask(), /透明/);
});

test('one local layer keeps a narrow shoe edge and does not edit a separate prop', () => {
  const { owners, data, at, choice, mask, protectedInk } = scene();
  for (let i = 0; i < owners.length; ++i) if (owners[i]) owners[i] = 1;
  const prop = at(88, 88);
  owners[prop] = 4;
  assert.throws(() => mask({ layers: ['p1'], keep: [choice.keep[0]] }), /其他图层/);
  data.set([62, 24, 38, 255], 4 * prop);
  const { points } = mask({ layers: ['p1'], keep: [choice.keep[0]] });
  assert.ok(points.length > 1000);
  assert.ok(points.every(p => !protectedInk.has(p)));
  assert.ok(!points.includes(prop));
  assert.ok(!points.includes(prop + 1));
});
