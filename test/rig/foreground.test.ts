import assert from 'node:assert/strict';
import { test } from 'node:test';
import { subjectPixels } from '../../src/rig/foreground';

function sheet(side: number, color: number[], height = side) {
  const data = new Uint8ClampedArray(side * height * 4);
  for (let p = 0; p < side * height; p++) data.set(color, p * 4);
  return {
    data,
    width: side,
    height,
    paint(x: number, y: number, rgba: number[]) {
      data.set(rgba, (y * side + x) * 4);
    },
    read(result: Uint8ClampedArray, x: number, y: number) {
      const i = (y * side + x) * 4;
      return Array.from(result.subarray(i, i + 4));
    },
  };
}

test('original transparent art retains every RGBA value in an independent buffer', () => {
  const art = sheet(8, [25, 50, 90, 0]);
  art.paint(3, 2, [253, 240, 227, 96]);
  const result = subjectPixels(art);
  assert.deepEqual(result, art.data);
  assert.notEqual(result, art.data);
});

test('edge fill preserves enclosed fabric, thin details and a subject touching the edge', () => {
  const paper = [250, 246, 252, 255];
  const line = [35, 25, 42, 255];
  const art = sheet(17, paper);
  for (let i = 4; i <= 12; i++) {
    art.paint(i, 4, line);
    art.paint(i, 12, line);
    art.paint(4, i, line);
    art.paint(12, i, line);
  }
  for (let x = 0; x < 4; x++) art.paint(x, 7, line);
  art.paint(4, 4, paper);
  art.paint(2, 2, [248, 248, 250, 255]);
  const before = art.data.slice();
  const out = subjectPixels(art);
  assert.ok(out);
  assert.deepEqual(art.data, before);
  assert.deepEqual(art.read(out, 0, 7), line);
  assert.deepEqual(art.read(out, 6, 6), paper);
  assert.equal(art.read(out, 4, 4)[3], 0);
  assert.equal(art.read(out, 2, 2)[3], 0);
});

test('a cropped portrait and a wide pose can continue beyond several edges of a flat matte', () => {
  const matte = [180, 218, 206, 255];
  const coat = [27, 54, 72, 255];
  for (const [width, height] of [
    [84, 128],
    [128, 84],
  ]) {
    const art = sheet(width, matte, height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const torso = Math.abs(x - width / 2) <= width / 3;
        const arms = Math.abs(y - height / 2) <= height / 5;
        if (width < height ? torso && y >= 20 : arms || (torso && y < height / 2)) art.paint(x, y, coat);
      }
    const out = subjectPixels(art);
    assert.ok(out);
    for (let i = 0; i < out.length; i += 4) {
      const expected = art.data[i] === coat[0] ? 255 : 0;
      assert.equal(out[i + 3], expected);
    }
  }
});

test('a split background or a strip confined to the border is not a cropped subject', () => {
  for (const depth of [1, 36]) {
    const art = sheet(96, [210, 215, 209, 255]);
    for (let y = 0; y < depth; y++) {
      for (let x = depth === 1 ? 10 : 0; x < (depth === 1 ? 86 : 96); x++)
        art.paint(x, y, [95, 110, 180, 255]);
    }
    assert.equal(subjectPixels(art), null);
  }
});

test('a guided sloping matte retains cropped paint, soft coverage and enclosed fabric', () => {
  const art = sheet(160, [0, 0, 0, 255], 100);
  const guide = sheet(art.width, [0, 0, 0, 0], art.height);
  const regions = new Uint8Array(art.width * art.height);
  const paint = [32, 44, 72, 255];
  for (let y = 0; y < art.height; y++) {
    for (let x = 0; x < art.width; x++) {
      const paper = [146 + 0.5 * x, 162 + 0.6 * y, 132 + 0.25 * x + 0.45 * y, 255];
      art.paint(x, y, paper);
      if (x < 34 || x > 126 || y < 18) continue;
      // Both openings match the local gradient. Only the first is paper.
      if (x >= 55 && x < 75 && y >= 38 && y < 58) continue;
      const fabric = x >= 88 && x < 108 && y >= 38 && y < 58;
      const colour = fabric ? paper : paint;
      regions[y * art.width + x] = 1;
      guide.paint(x, y, colour);
      art.paint(x, y, x === 34 ? colour.map((v, k) => (v + paper[k]) / 2) : colour);
    }
  }
  const original = art.data.slice();
  assert.equal(subjectPixels(art), null);
  for (const guidance of [{ regions }, guide.data]) {
    const out = subjectPixels(art, guidance);
    assert.ok(out);
    assert.equal(art.read(out, 5, 95)[3], 0);
    assert.equal(art.read(out, 151, 9)[3], 0);
    assert.equal(art.read(out, 65, 48)[3], 0);
    assert.deepEqual(art.read(out, 98, 48), art.read(original, 98, 48));
    assert.deepEqual(art.read(out, 78, 99), paint);
    const edge = art.read(out, 34, 76);
    assert.ok(Math.abs(edge[3] - 128) < 3);
    assert.ok(edge.slice(0, 3).every((v, i) => Math.abs(v - paint[i]) <= 3));
  }
  assert.deepEqual(art.data, original);
  assert.equal(subjectPixels(art, { regions: new Uint8Array(regions.length) }), null);
  for (let y = 0; y < art.height; y++) {
    for (let x = 0; x < art.width; x++) {
      if (!regions[y * art.width + x])
        art.paint(x, y, x < art.width / 2 ? [120, 190, 220, 255] : [210, 145, 100, 255]);
    }
  }
  assert.equal(subjectPixels(art, { regions }), null);
});

test('two soft edge samples recover coverage and do not carry the matte into another scene', () => {
  for (const [background, foreground] of [
    [
      [255, 255, 255],
      [0, 0, 0],
    ],
    [
      [24, 48, 32],
      [224, 148, 232],
    ],
  ]) {
    const art = sheet(15, [...background, 255]);
    for (let y = 3; y <= 11; y++) {
      for (let x = 3; x <= 11; x++) {
        const a = x === 3 ? 0.1 : x === 4 ? 0.5 : 1;
        art.paint(x, y, [...foreground.map((c, k) => a * c + (1 - a) * background[k]), 255]);
      }
    }
    const out = subjectPixels(art);
    assert.ok(out);
    for (const [x, coverage] of [
      [3, 0.1],
      [4, 0.5],
      [5, 1],
    ]) {
      const pixel = art.read(out, x, 7);
      assert.ok(Math.abs(pixel[3] / 255 - coverage) < 0.01);
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(pixel[c] - foreground[c]) <= 2);
    }
  }
});

test('a matching guide distinguishes enclosed gaps from clothing, highlights and shifted eye whites', () => {
  const paper = [255, 255, 255, 255];
  const paint = [30, 78, 90, 255];
  const clear = [0, 0, 0, 0];
  const art = sheet(80, paper);
  const guide = sheet(80, clear);
  function fill(target: typeof art, left: number, top: number, w: number, h: number, rgba: number[]) {
    for (let y = top; y < top + h; y++) for (let x = left; x < left + w; x++) target.paint(x, y, rgba);
  }
  for (const target of [art, guide]) fill(target, 8, 8, 64, 64, paint);
  fill(art, 12, 20, 3, 5, paper); // A narrow gap that the guide covered with hair.
  fill(art, 20, 45, 6, 8, paper);
  fill(guide, 20, 45, 6, 8, clear);
  fill(art, 40, 45, 16, 12, paper); // A large panel of fabric.
  fill(art, 29, 20, 4, 4, paper);
  fill(guide, 33, 20, 4, 4, [243, 235, 229, 255]);
  fill(art, 50, 20, 2, 2, paper);
  const before = guide.data.slice();
  const out = subjectPixels(art, guide.data);
  assert.ok(out);
  assert.deepEqual(guide.data, before);
  assert.equal(art.read(out, 13, 22)[3], 0);
  assert.equal(art.read(out, 24, 48)[3], 0);
  assert.deepEqual(art.read(out, 45, 49), paper);
  assert.deepEqual(art.read(out, 29, 20), paper);
  assert.deepEqual(art.read(out, 50, 20), paper);
  const unguided = subjectPixels(art);
  assert.ok(unguided);
  assert.deepEqual(art.read(unguided, 13, 22), paper);
  assert.deepEqual(subjectPixels(art, sheet(80, clear).data), unguided);
  assert.deepEqual(subjectPixels(art, sheet(16, clear).data), unguided);
  assert.deepEqual(subjectPixels({ ...art, data: unguided }, guide.data), unguided);
});

test('empty, low contrast, multicolored and framed scenes do not supply a silhouette', () => {
  assert.equal(subjectPixels(sheet(4, [0, 0, 0, 0])), null);
  const blank = sheet(64, [202, 202, 202, 255]);
  blank.paint(16, 16, [40, 40, 40, 255]);
  assert.equal(subjectPixels(blank), null);
  const scene = sheet(96, [70, 70, 70, 255]);
  for (let y = 1; y < 95; y++) {
    for (let x = 1; x < 95; x++) scene.paint(x, y, [200, 80, 50, 255]);
  }
  assert.equal(subjectPixels(scene), null);
  for (let y = 0; y < 96; y++) {
    for (let x = 0; x < 96; x++) scene.paint(x, y, [x * 2, 80, y * 2, 255]);
  }
  assert.equal(subjectPixels(scene), null);
  const faded = sheet(16, [25, 25, 25, 255]);
  for (let i = 1; i < 15; i++) faded.paint(i, 5, [36, 36, 36, 255]);
  assert.equal(subjectPixels(faded), null);
});

test('a thin dark contour separates an enclosed opening from nearby pale skin at high resolution', () => {
  const white = [255, 255, 255, 255];
  const outline = [32, 49, 72, 255];
  const skin = [255, 235, 217, 255];
  const clear = [0, 0, 0, 0];
  const art = sheet(660, white);
  const guide = sheet(660, clear);
  for (let y = 150; y < 510; y++) {
    for (let x = 160; x < 500; x++) {
      const base = x >= 300 ? skin : outline;
      art.paint(x, y, base);
      guide.paint(x, y, base);
    }
  }
  for (let y = 220; y < 240; y++) {
    for (let x = 292; x < 298; x++) {
      art.paint(x, y, white);
      guide.paint(x, y, clear);
      // A matching mark near an opaque guide can be an offset eye white.
      art.paint(x, y + 100, white);
      art.paint(x, y + 200, white);
      guide.paint(x, y + 200, clear);
    }
  }
  guide.paint(292, 220, outline);
  guide.paint(298, 425, skin);
  const out = subjectPixels(art, guide.data);
  assert.ok(out);
  assert.equal(art.read(out, 295, 230)[3], 0);
  assert.deepEqual(art.read(out, 299, 230), outline);
  assert.deepEqual(art.read(out, 300, 230), skin);
  assert.deepEqual(art.read(out, 295, 330), white);
  assert.deepEqual(art.read(out, 295, 430), white);
});
