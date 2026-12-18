import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recommendPlacement } from '../../src/rig/agent/registration';
import { structure, type Page } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

const width = 100,
  height = 140;
const patches = [
  [24, 12, 32, 100, 58, 124, 201],
  [12, 28, 16, 16, 225, 124, 62],
  [56, 72, 28, 12, 85, 48, 92],
  [24, 56, 16, 12, 102, 219, 181],
];

function artwork(x: number, y: number, sx: number, sy: number, mode = 'clear') {
  const data = new Uint8ClampedArray(width * height * 4);
  if (mode === 'matte') data.fill(255);
  for (const [left, top, w, h, r, g, b] of patches) {
    for (let v = y + top * sy; v < y + (top + h) * sy; v++) {
      for (let u = x + left * sx; u < x + (left + w) * sx; u++) {
        const px = mode === 'flip' ? width - u - 1 : u;
        data.set(mode === 'wrong' ? [255 - r, 255 - g, 255 - b, 255] : [r, g, b, 255], 4 * (v * width + px));
      }
    }
  }
  const getImageData = () => ({ data, width, height });
  return { width, height, getContext: () => ({ getImageData }) } as unknown as HTMLCanvasElement;
}

function guide() {
  const texture = artwork(0, 0, 1, 1);
  const page: Page = {
    w: width,
    h: height,
    warnings: [],
    layers: [{ id: 'p0', name: 'body', texture, x: 0, y: 0, w: width, h: height }],
  };
  return buildFigure(page, structure(page, []));
}

test('registration moves the entire canvas, including the transparent margin, without changing the work', () => {
  const draft = guide();
  const existing = JSON.stringify(draft.basis);
  for (const [x, y, sx, sy] of [
    [0, 0, 1, 1],
    [12, -8, 1, 1],
    [30, 18, 0.75, 0.75],
    [3, 6, 1, 0.75],
  ]) {
    const box = recommendPlacement(artwork(x, y, sx, sy, 'matte'), draft);
    assert.ok(box);
    assert.ok(Math.abs(box.x - x) <= 1 && Math.abs(box.y - y) <= 1);
    assert.ok(Math.abs(box.width - width * sx) <= 1 && Math.abs(box.height - height * sy) <= 1);
  }
  assert.equal(JSON.stringify(draft.basis), existing);
});

test('weak evidence, reflection and a different palette give no recommendation', () => {
  const draft = guide();
  assert.equal(recommendPlacement(artwork(0, 0, 0, 0), draft), undefined);
  assert.equal(recommendPlacement(artwork(0, 0, 1, 1, 'wrong'), draft), undefined);
  assert.equal(recommendPlacement(artwork(0, 0, 1, 1, 'flip'), draft), undefined);
  assert.equal(recommendPlacement(artwork(0, 0, 1, 1), { ...draft, parts: [] }), undefined);
});
