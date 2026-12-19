import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnimationClip, AnimationMixer, Group, Vector3 } from 'three';
import {
  classify,
  defaultMotion,
  editSchema,
  mouthWeight,
  neutral,
  poseMesh,
  sample,
  structure,
  type Layer,
  type Redraw,
} from '../../src/rig/rig';
import { bakePart, bakeSurface, buildFigure } from '../../src/rig/stage';
import { rasterize } from '../../src/rig/seam';
import { narrowerBoxes } from '../../src/rig/agent/iris-choices';
import { featureBox, refillFace, restoreLipInk } from '../../src/rig/agent/portrait';
import type { Active } from '../../src/rig/project';
import {
  completeSclera,
  EyeSelectionIssue,
  eyeLayers,
  irisLayers,
  MouthGapIssue,
  mouthLayers,
  openedEyeLayers,
  restingLid,
} from '../../src/rig/agent/features';

// This node-only canvas boundary copies actual pixels. Check the complete
// layer masks rather than just their labels or a nonempty data URL.
function raster(width: number, height: number, paint: (x: number, y: number) => number[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(paint(x, y), 4 * (y * width + x));
  return {
    width,
    height,
    getContext: () => ({
      getImageData: (x: number, y: number, w: number, h: number) => {
        const pixels = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row++) {
          const start = ((y + row) * width + x) * 4;
          pixels.set(data.subarray(start, start + w * 4), row * w * 4);
        }
        return { width: w, height: h, data: pixels };
      },
    }),
  } as unknown as HTMLCanvasElement;
}

test.before(() => {
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => {
        let bitmap: ImageData;
        return {
          getContext: () => ({
            createImageData: (width: number, height: number) => ({
              data: new Uint8ClampedArray(width * height * 4),
              width,
              height,
            }),
            putImageData: (image: ImageData) => {
              bitmap = image;
            },
            scale: () => {},
            getImageData: (_x: number, _y: number, width: number, height: number) =>
              bitmap
                ? { ...bitmap, data: bitmap.data.slice() }
                : { width, height, data: new Uint8ClampedArray(width * height * 4) },
          }),
        };
      },
    },
  });
});
test.after(() => Reflect.deleteProperty(globalThis, 'document'));

function scan(piece: Omit<Layer, 'id'>, visit: (x: number, y: number, rgba: number[]) => void) {
  const { data } = piece.texture.getContext('2d')!.getImageData(0, 0, piece.w, piece.h);
  for (let y = 0; y < piece.h; y++)
    for (let x = 0; x < piece.w; x++) {
      const offset = 4 * (y * piece.w + x);
      if (data[offset + 3]) visit(piece.x + x, piece.y + y, [...data.slice(offset, offset + 4)]);
    }
}
const box = { x: 5, y: 7, w: 42, h: 18 };
const glint = [250, 248, 232, 255];
const gaze = [25, 46, 66, 255];
function eye(center: number, lit: boolean) {
  return raster(60, 40, (x, y) => {
    const u = x - box.x,
      v = y - box.y;
    const arch = 1 - ((u - 20) / 20) ** 2;
    const upper = Math.round(10 - 7 * arch),
      lower = Math.round(10 + 5 * arch);
    if (arch > 0 && v >= upper && v <= lower) {
      if (v <= upper + 1) return [12, 10, 29, 255];
      if ((u - center) ** 2 + (v - 8) ** 2 <= 36) return lit && u === center - 2 && v === 7 ? glint : gaze;
      return [198, 221, 225, 255];
    }
    return [166, 132, 184, 255];
  });
}

test('an unusable selection reports the actual pixel constraint and distinguishes it from missing ink', () => {
  const src = eye(16, true);
  const [white] = eyeLayers(src, box, 'R');
  const tall = () => eyeLayers(src, { x: 8, y: 10, w: 7, h: 8 }, 'R');
  assert.throws(
    tall,
    (e) => e instanceof EyeSelectionIssue && e.target === 'eye' && /宽 7、高 8/.test(e.message),
  );
  const narrow = { ...white, w: 3, h: 4, texture: raster(3, 4, () => gaze) };
  assert.throws(
    () => irisLayers(src, narrow, { ...narrow, w: 2 }, 'R'),
    (e) => e instanceof EyeSelectionIssue && e.target === 'iris' && /分离睫缘后.*宽 3、高 4/.test(e.message),
  );
  const broad = () => irisLayers(src, white, box, 'R');
  assert.throws(
    broad,
    (e) =>
      e instanceof EyeSelectionIssue &&
      e.target === 'iris' &&
      e.maxWidth === Math.floor(white.w * 0.65) &&
      e.message.includes('2 至 ' + Math.floor(white.w * 0.65) + ' 像素'),
  );
  const blank = raster(60, 40, () => [124, 28, 48, 255]);
  assert.throws(() => eyeLayers(blank, box, 'R'), /明暗对比/);
  // A dark block reaching the bottom has no distinguishable aperture.
  // Moving the suggested iris cannot alter the prior lid measurement.
  const blocked = raster(60, 40, (_, y) => y >= 14 ? gaze : glint);
  for (const x of [12, 20])
    assert.throws(
      () => eyeLayers(blocked, box, 'R', { x, y: 15, w: 8, h: 5 }),
      (e) => e instanceof EyeSelectionIssue && e.target === 'eye' &&
        /上睫缘有 42 列.*下方有亮色 0 列.*单改虹膜框无效/.test(e.message),
    );
  assert.throws(() => irisLayers(src, white, { x: 0, y: 0, w: 4, h: 4 }, 'R'), /眼孔之外/);
});

test('when normalized edges expand, each narrower box preserves one original edge and the exact other axis', () => {
  const crop = { x: 70, y: 10, w: 91, h: 125 };
  const hint = [230, 412, 284, 486];
  const first = featureBox(crop, hint);
  const choices = narrowerBoxes(crop, hint, 5).map((b) => featureBox(crop, b));
  assert.deepEqual(choices, [
    { ...first, w: 5 },
    { ...first, x: first.x + first.w - 5, w: 5 },
  ]);
  assert.deepEqual(narrowerBoxes(crop, hint, first.w), []);
  assert.deepEqual(narrowerBoxes({ ...crop, w: 4000 }, hint, 5), []);
  const study = { x: 52.7, y: 11.2, w: 482.3, h: 732.8 };
  const initial = featureBox(study, hint);
  const options = narrowerBoxes(study, hint, 23);
  assert.equal(options.length, 2);
  assert.ok(options.every(([t, l, b, r]) => t === hint[0] && l >= hint[1] && b === hint[2] && r <= hint[3]));
  assert.deepEqual(options.map((b) => featureBox(study, b)), [
    { ...initial, w: 23 },
    { ...initial, x: initial.x + initial.w - 23, w: 23 },
  ]);
});

test('a bright centre between supported rows gets a position diagnostic, not a request to shrink again', () => {
  const image = raster(12, 8, (x, y) =>
    x >= 4 && x <= 8 && y >= 2 && y <= 6 && y !== 4 ? gaze : [242, 241, 226, 255],
  );
  const white = { x: 0, y: 0, w: 12, h: 8, texture: image, name: 'sclera' };
  assert.throws(
    () => irisLayers(image, white, { x: 4, y: 2, w: 5, h: 5 }, 'R'),
    (e) =>
      e instanceof EyeSelectionIssue &&
      e.target === 'iris' &&
      e.maxWidth === undefined &&
      /中心不在/.test(e.message),
  );
});

test('an unbroken upper lash at the crop edge is independent of stroke thickness', () => {
  for (const h of [8, 12, 16, 20, 30]) {
    const w = 2 * h;
    const region = { x: 0, y: 0, w, h };
    for (const slope of [-1, 1]) {
      const cx = w * (0.5 + 0.08 * slope);
      const lash = [34, 24, 33, 255], skin = [206, 162, 131, 255];
      const draw = (kind: 'eye' | 'margin' | 'gap' | 'line') =>
        raster(w, h, (x, y) => {
          if (!y && kind === 'gap') return [0, 0, 0, 0];
          if (!y && kind === 'margin') return skin;
          if (y / h <= 0.17 + 0.09 * slope * (x / w - 0.5)) return lash;
          if (kind === 'line') return skin;
          if (((x - cx) / (0.17 * w)) ** 2 + ((y - 0.49 * h) / (0.33 * h)) ** 2 <= 1) return gaze;
          return y / h <= 0.79 ? [232, 222, 220, 255] : skin;
        });
      for (const kind of ['eye', 'margin'] as const) {
        const [white, pupil] = eyeLayers(draw(kind), region, 'R');
        assert.ok(pupil.w < white.w);
        assert.ok(Math.abs(pupil.x + pupil.w / 2 - cx) < 2);
      }
      assert.throws(() => eyeLayers(draw('gap'), region, 'R'), /上睫缘/);
      assert.throws(() => eyeLayers(draw('line'), region, 'R'), /眼/);
    }
  }
});

test('both views keep real off-center iris ink, the sclera under every pupil pixel and the original reflection', () => {
  for (const [center, side] of [
    [16, 'R'],
    [25, 'L'],
  ] as const) {
    const input = eye(center, true);
    const layers = eyeLayers(input, box, side);
    assert.deepEqual(
      layers.map((l) => classify(l.name)),
      ['white', 'iris', 'light', 'lash', 'blink'],
    );
    const [white, iris, light] = layers;
    assert.ok(iris.w < white.w);
    const support = new Set<string>();
    scan(white, (x, y) => support.add(x + ' ' + y));
    let irisPixels = 0;
    scan(iris, (x, y, rgba) => {
      assert.ok(support.has(x + ' ' + y));
      if (rgba.join() === gaze.join()) irisPixels++;
    });
    assert.ok(irisPixels > 40);
    assert.ok(Math.abs(iris.x + iris.w / 2 - (box.x + center)) < 3);
    const reflections: unknown[] = [];
    scan(light, (x, y, rgba) => reflections.push([x, y, ...rgba]));
    assert.deepEqual(reflections, [[box.x + center - 2, box.y + 7, ...glint]]);
    assert.ok(layers[4].h < box.h);
  }
});

test('an off-centre pupil closes with the aperture without collecting a freckle below the rim', () => {
  const w = 40, h = 26;
  for (const mirror of [false, true]) {
    const col = (x: number) => mirror ? w - x - 1 : x;
    const source = raster(w, h, (u, y) => {
      const x = col(u);
      const distance = ((x + 0.5) / w - 0.5) * 2;
      const upper = Math.floor(h * (0.18 + 0.22 * distance ** 2));
      const lower = Math.floor(h * (0.89 - 0.37 * distance ** 2));
      if (x === 34 && y === lower + 2) return [30, 16, 88, 255];
      if (x < 1 || x >= w - 1 || y < upper || y >= lower) return [248, 218, 193, 255];
      if (y < upper + 2) return [34, 18, 23, 255];
      const pupil = ((x - 30) / 8) ** 2 + ((y - 13) / 10) ** 2;
      if (pupil > 1) return [242, 246, 242, 255];
      return y > 16 && pupil < 0.8 ? [222, 168, 82, 255] : [71, 39, 23, 255];
    });
    const pieces = eyeLayers(source, { x: 0, y: 0, w, h }, mirror ? 'R' : 'L');
    const mask = new Set<number>();
    for (const piece of pieces.slice(0, -1)) scan(piece, (x, y) => mask.add(y * w + col(x)));
    assert.ok(mask.has(17 * w + 34));
    assert.ok(!mask.has(20 * w + 34));
  }
});

test('a blink carries a tapered, tinted upper lash around the same corners without copying the pupil', () => {
  for (const h of [8, 16, 32]) {
    const w = 3 * h;
    const rim = (x: number) => Math.round(h * (0.28 + 0.16 * x / (w - 1)));
    const region = { x: 0, y: 0, w, h };
    const paint = (x: number, y: number) => {
      const depth = rim(x) - y;
      if (depth === 0) return [22, 12, 23, 255];
      if (depth > 0) {
        if (x + 1 < w && depth <= (x + 1) * h / (6 * w)) return [68, 25, 30, 255];
        return [192, 157, 140, 255];
      }
      if (Math.abs(x - w / 2) < w / 7 && y < 0.8 * h) return [17, 42, 130, 255];
      return [232, 220, 204, 255];
    };
    for (const side of ['L', 'R'] as const) {
      const column = (x: number) => side === 'L' ? x : w - 1 - x;
      const source = raster(w, h, (x, y) => paint(column(x), y));
      const lid = eyeLayers(source, region, side).at(-1)!;
      const ink = new Float64Array(w);
      const moment = new Float64Array(w);
      let tinted = 0;
      scan(lid, (x, y, [r, , b, a]) => {
        assert.ok(b <= 30, 'the blue pupil belongs to the aperture');
        if (r > 22) tinted++;
        ink[column(x)] += a / 255;
        moment[column(x)] += y * a / 255;
      });
      assert.ok(ink.every((v) => v > 0));
      assert.ok(ink[w - 2] > ink[0] + 0.5, 'the thicker end lost its weight');
      assert.ok(tinted > 0, 'the second pigment disappeared');
      for (const x of [0, w - 1]) assert.ok(Math.abs(moment[x] / ink[x] - rim(x)) < 0.01);
    }
  }
});

test('the upper lash retains a translucent painted fringe without filling the surrounding transparent row', () => {
  const region = { x: 0, y: 0, w: 48, h: 16 };
  for (const alpha of [0, 83, 147, 240]) {
    const source = raster(region.w, region.h, (x, y) => {
      if (y === 5 || y === 4) return [20, 12, 29, y === 5 ? 255 : alpha];
      if (y <= 3) return [201, 181, 153, 255];
      if (x >= 19 && x <= 28 && y < 13) return gaze;
      return [218, 229, 242, 255];
    });
    const lid = eyeLayers(source, region, 'L').at(-1)!;
    const ink = new Uint32Array(region.w);
    scan(lid, (x, _, [r, g, b, a]) => {
      assert.deepEqual([r, g, b], [20, 12, 29]);
      ink[x] += a;
    });
    assert.ok(ink.every((v) => Math.abs(v - (255 + alpha)) <= 2));
  }
});

test('a corner cut by the upper crop edge keeps its clipped attachment point', () => {
  const region = { x: 0, y: 0, w: 52, h: 18 };
  for (const side of ['L', 'R'] as const) {
    const tip = side === 'L' ? 0 : region.w - 1;
    const source = raster(region.w, region.h, (x, y) => {
      const line = Math.round(Math.abs(x - tip) / 7);
      if (y === line) return [15, 12, 23, 255];
      if (y < line) return [184, 141, 131, 255];
      return x >= 19 && x <= 32 && y <= 14 ? gaze : [201, 215, 233, 255];
    });
    const lid = eyeLayers(source, region, side).at(-1)!;
    let ink = 0, sum = 0;
    scan(lid, (x, y, [, , , alpha]) => {
      if (x !== tip) return;
      ink += alpha;
      sum += y * alpha;
    });
    // The nominal two-pixel band has one full row and half a row inside the crop.
    assert.ok(Math.abs(sum / ink - 1 / 3) < 0.01);
  }
});

test('a vertical outline joined to the lash does not turn into a square at the closed corner', () => {
  const region = { x: 0, y: 0, w: 44, h: 16 };
  for (const side of ['L', 'R'] as const) {
    const corner = side === 'L' ? 0 : region.w - 1;
    const source = raster(region.w, region.h, (x, y) => {
      if (y === 5 || Math.abs(x - corner) < 3) return [16, 12, 20, 255];
      if (y < 5) return [191, 164, 135, 255];
      if (x >= 17 && x <= 26 && y < 13) return gaze;
      return [219, 227, 224, 255];
    });
    const lid = eyeLayers(source, region, side).at(-1)!;
    let weight = 0;
    scan(lid, (x, _, [, , , alpha]) => {
      if (x === corner) weight += alpha;
    });
    assert.equal(weight, 255);
  }
});

test('a closed drawing keeps its own stroke while the accepted opening supplies separate pupil and reflection ink', () => {
  const closed = raster(60, 40, (x, y) => {
    const curve = Math.round(15 + 3 * Math.sin(((x - 5) / 42) * Math.PI));
    return x >= 7 && x < 45 && Math.abs(y - curve) <= 1 ? [60, 28, 38, 255] : [218, 190, 166, 255];
  });
  const lid = restingLid(closed, box, 'L');
  let line = 0;
  scan(lid, (x, y, ink) => {
    assert.deepEqual(ink, [...closed.getContext('2d')!.getImageData(x, y, 1, 1).data]);
    if (ink[0] === 60) line++;
  });
  assert.equal(line, 38 * 3);
  const open = eye(25, true);
  const parts = openedEyeLayers(closed, open, lid, box, 'L');
  assert.deepEqual(
    parts.map((p) => classify(p.name)),
    ['white', 'iris', 'light', 'lash', 'blink'],
  );
  assert.equal(parts.at(-1), lid);
  const highlights: number[][] = [];
  scan(parts[2], (_x, _y, ink) => highlights.push(ink));
  assert.deepEqual(highlights, [glint]);
  assert.throws(() => openedEyeLayers(closed, closed, lid, box, 'L'));
  assert.throws(() => openedEyeLayers(open, open, lid, box, 'L'), /新瞳孔/);
  assert.throws(() => openedEyeLayers(closed, open, { ...lid, x: lid.x + lid.w }, box, 'L'), /错位/);
  assert.throws(() => openedEyeLayers(closed, open, { ...lid, y: box.y + box.h }, box, 'L'), /错位/);
});

test('an already traced side aperture can be taller than its visible width without inventing pigment', () => {
  for (const [w, h] of [[12, 14], [14, 20], [24, 36]]) {
    const opening = { name: 'eye_L_sclera', x: 0, y: 0, w, h, texture: raster(w, h, () => glint) };
    const hint = { x: w / 2 - 2, y: 3, w: 5, h: h - 6 };
    const paint = raster(w, h, (x, y) => x >= hint.x && x < hint.x + hint.w && y >= 3 && y < h - 3 ? gaze : glint);
    const [white, pupil] = irisLayers(paint, opening, hint, 'L');
    assert.ok(pupil.w < white.w);
    scan(pupil, (_x, _y, color) => assert.deepEqual(color, gaze));
    assert.throws(() => irisLayers(opening.texture, opening, hint, 'L'), /明暗对比/);
    assert.throws(() => irisLayers(paint, opening, { ...hint, w }, 'L'), /允许的虹膜宽度/);
    assert.throws(() => eyeLayers(paint, opening, 'L'), /宽度不能小于高度/);
  }
});

test('a local iris selection reuses real ink, respects the opening and cannot generate a reflection', () => {
  for (const lit of [false, true]) {
    const source = eye(25, lit);
    const [white] = eyeLayers(source, box, 'L');
    const hint = { x: 24, y: 11, w: 13, h: 11 };
    const parts = irisLayers(source, white, hint, 'L');
    assert.deepEqual(
      parts.map((p) => classify(p.name)),
      lit ? ['white', 'iris', 'light'] : ['white', 'iris'],
    );
    const aperture = new Set<string>();
    scan(white, (x, y) => aperture.add(x + ',' + y));
    const visible = new Map<string, number[]>();
    for (const part of parts)
      scan(part, (x, y, rgba) => {
        assert.ok(aperture.has(x + ',' + y));
        visible.set(x + ',' + y, rgba);
      });
    assert.equal(visible.size, aperture.size);
    assert.deepEqual(visible.get('28,14'), lit ? glint : gaze);
    for (const [point, rgba] of visible) {
      const [x, y] = point.split(',').map(Number);
      assert.deepEqual([...source.getContext('2d')!.getImageData(x, y, 1, 1).data], rgba);
    }
    assert.throws(() => irisLayers(source, white, { ...hint, x: 5 }, 'L'));
    assert.throws(() => irisLayers(source, white, { ...hint, w: box.w }, 'L'));
  }
});

test('a specified iris separates a narrow eye even when the lash and iris form one dark band', () => {
  const hint = { x: 20, y: 14, w: 12, h: 8 };
  const draw = (pupil: boolean, lit: boolean) =>
    raster(60, 40, (x, y) => {
      const u = x - box.x,
        v = y - box.y;
      const top = 4 + Math.floor(2 * ((u - 20) / 17) ** 2);
      if (u < 2 || u > 39 || v < top || v > 15) return skin;
      if (v <= top + 6) return [18, 10, 15, 255];
      if (!pupil || u < 15 || u >= 27 || v >= 15) return [201, 212, 235, 255];
      return lit && u === 18 && v === 12 ? glint : gaze;
    });
  const skin = [185, 152, 145, 255];
  for (const lit of [false, true]) {
    const source = draw(true, lit);
    assert.throws(() => eyeLayers(source, box, 'R'), /眼/);
    const layers = eyeLayers(source, box, 'R', hint);
    assert.deepEqual(
      layers.map((p) => classify(p.name)),
      lit ? ['white', 'iris', 'light', 'lash', 'blink'] : ['white', 'iris', 'lash', 'blink'],
    );
    const painted = new Map<number, number[]>();
    for (const layer of layers.slice(0, -1)) scan(layer, (x, y, rgba) => painted.set(y * 60 + x, rgba));
    for (const [p, rgba] of painted) {
      assert.deepEqual(rgba, [
        ...source.getContext('2d')!.getImageData(p % 60, Math.floor(p / 60), 1, 1).data,
      ]);
    }
    assert.deepEqual(painted.get((box.y + 12) * 60 + box.x + 18), lit ? glint : gaze);
    assert.deepEqual(painted.get((box.y + 5) * 60 + box.x + 20), [18, 10, 15, 255]);
    assert.throws(() => eyeLayers(source, box, 'R', { ...hint, x: 9 }), /眼/);
    assert.throws(() => eyeLayers(source, box, 'R', { ...hint, y: 11 }), /眼/);
    assert.throws(() => eyeLayers(source, box, 'R', { ...hint, x: 3 }), /眼/);
  }
  assert.throws(() => eyeLayers(draw(false, false), box, 'R', hint), /眼/);
  for (const thickness of [0, 1, 7, 8]) {
    const stroke = raster(60, 40, (_x, y) => (y >= 12 && y < 12 + thickness ? [12, 12, 12, 255] : skin));
    assert.throws(() => eyeLayers(stroke, box, 'R', hint), /眼/);
  }
});

test('a glint at the top of a selected iris can use real lid ink for contrast without expanding the cut', () => {
  const aperture = {
    name: 'eye_R_sclera',
    x: 6,
    y: 4,
    w: 16,
    h: 6,
    texture: raster(16, 6, () => [231, 226, 214, 255]),
  };
  const hint = { x: 11, y: 4, w: 6, h: 5 };
  const sclera = [194, 213, 212, 255],
    top = [14, 23, 30, 255],
    spot = [147, 160, 155, 255];
  const draw = (x: number, lid: number[]) =>
    raster(32, 16, (u, v) => {
      if (v === 3) return lid;
      if (v === 4 && u === x) return spot;
      if (u >= 10 && u < 18 && v < 9) return gaze;
      return sclera;
    });
  for (const x of [11, 14, 16]) {
    const source = draw(x, top);
    const layers = irisLayers(source, aperture, hint, 'R');
    assert.deepEqual(
      layers.map((l) => classify(l.name)),
      ['white', 'iris', 'light'],
    );
    const reflections: number[][] = [];
    scan(layers[2], (u, v, color) => reflections.push([u, v, ...color]));
    assert.deepEqual(reflections, [[x, 4, ...spot]]);
    const painted = new Map<string, number[]>();
    for (const l of layers) scan(l, (u, v, rgba) => painted.set(u + ',' + v, rgba));
    assert.equal(painted.size, aperture.w * aperture.h);
    for (const [key, rgba] of painted) {
      const [u, v] = key.split(',').map(Number);
      assert.deepEqual(rgba, [...source.getContext('2d')!.getImageData(u, v, 1, 1).data]);
    }
  }
  for (const [x, lid] of [
    [14, sclera],
    [14, [0, 0, 0, 0]],
    [14, [0, 0, 0, 254]],
    [10, top],
    [17, top],
  ] as const) {
    const layers = irisLayers(draw(x, [...lid]), aperture, hint, 'R');
    assert.deepEqual(
      layers.map((l) => classify(l.name)),
      ['white', 'iris'],
    );
  }
  const edge = raster(32, 12, (u, v) =>
    v === 0 && u === 14 ? spot : u >= 10 && u < 18 && v < 5 ? gaze : sclera,
  );
  const clipped = irisLayers(edge, { ...aperture, y: 0 }, { ...hint, y: 0 }, 'R');
  assert.deepEqual(
    clipped.map((l) => classify(l.name)),
    ['white', 'iris'],
  );
});

test('a dark unlit iris keeps the useful layers without inventing a catchlight', () => {
  const layers = eyeLayers(eye(20, false), box, 'R');
  assert.deepEqual(
    layers.map((l) => classify(l.name)),
    ['white', 'iris', 'lash', 'blink'],
  );
});

test('the lower sclera takes the original white and continuous rim but not a wrinkle, tint or isolated spot', () => {
  const transparent = [0, 0, 0, 0],
    white = [224, 207, 195, 255],
    shadow = [39, 24, 10, 255],
    skin = [147, 112, 100, 255];
  const patch = (x: number, y: number) => x >= 4 && x <= 7 && y >= 2 && y <= 8;
  const original = raster(14, 13, (x, y) => {
    if (patch(x, y)) return shadow;
    if (x === 2 || x === 3) return y === 10 ? shadow : white;
    if (x === 8 || x === 9 || x === 12) return y === 7 ? shadow : y < 7 ? white : skin;
    return y > 8 ? skin : white;
  });
  const aperture = {
    x: 0,
    y: 0,
    w: 14,
    h: 13,
    name: 'eye_R_sclera',
    texture: raster(14, 13, (x, y) => (y <= (x >= 4 && x <= 7 ? 8 : 4) ? white : transparent)),
  };
  const iris = { x: 4, y: 2, w: 4, h: 7, name: 'eye_R_iris', texture: raster(4, 7, () => shadow) };
  const cut = [aperture, iris];
  const image = original.getContext('2d')!.getImageData(0, 0, 14, 13).data;
  const result = completeSclera(original, cut, [image]);
  const next = result[0].texture.getContext('2d')!.getImageData(0, 0, 14, 13).data;
  assert.equal(result[1], iris);
  assert.equal(cut[0], aperture);
  for (const x of [8, 9]) {
    for (const y of [5, 6, 7]) {
      const i = 4 * (y * 14 + x);
      assert.deepEqual(next.slice(i, i + 4), image.slice(i, i + 4));
    }
  }
  for (const x of [2, 3, 12]) assert.equal(next[4 * (6 * 14 + x) + 3], 0);
  for (const changed of [
    [10, 20, 30, 255],
    [224, 207, 195, 128],
  ]) {
    const protectedFace = image.slice();
    protectedFace.set(changed, 4 * (6 * 14 + 8));
    assert.equal(completeSclera(original, cut, [image, protectedFace]), cut);
  }
});

test('the opening separates the original lip strokes around the real seam without whitening the interior', () => {
  const input = raster(60, 40, (x, y) => {
    const seam = 17 - Math.floor(Math.abs(x - 25) / 8);
    if (Math.abs(y - seam) < 1) return [41, 12, 24, 255];
    if (Math.abs(y - seam) < 4) return [150, 30, 85, 255];
    return [170, 122, 134, 255];
  });
  const [lips, opened] = mouthLayers(input, box);
  assert.equal(classify(lips.name), 'lips');
  assert.equal(classify(opened.name), 'mouth');
  assert.ok(opened.h > lips.h);
  let before = 0,
    after = 0;
  scan(lips, (x, y, c) => {
    assert.deepEqual(c, [...input.getContext('2d')!.getImageData(x, y, 1, 1).data]);
    if (c[0] === 41) before++;
  });
  scan(opened, (_x, _y, c) => {
    if (c[0] === 41) after++;
    assert.ok(c[0] <= 170);
  });
  assert.ok(before > 0 && after > before * 2);
});

const smile = { x: 4, y: 6, w: 72, h: 32 };

test('a lifted corner needs less coverage than the chin, while the entire moving lip still needs support', () => {
  const face = smilingFace();
  const rgba = (x: number, y: number) => [...face.texture.getContext('2d')!.getImageData(x, y, 1, 1).data];
  const clipped = {
    ...face,
    texture: raster(face.w, face.h, (x, y) => (x >= 72 && y >= 35 ? [0, 0, 0, 0] : rgba(x, y))),
  };
  const [lip] = mouthLayers(face.texture, smile, { point: [40, 23], face: clipped });
  const rows = [0, 0];
  scan(lip, (x, y) => {
    if (x === 40 || x === 73) rows[Number(x === 73)] = Math.max(rows[Number(x === 73)], y);
  });
  assert.ok(rows[0] > 40 && rows[1] > 0 && rows[1] < 35);
  const missing = {
    ...face,
    texture: raster(face.w, face.h, (x, y) => (x === 73 && y === rows[1] ? [0, 0, 0, 0] : rgba(x, y))),
  };
  assert.throws(() => mouthLayers(face.texture, smile, { point: [40, 23], face: missing }), /分区/);
});

test('a turned chin can end the jaw taper at the outside contour while keeping its full stroke', () => {
  const face = smilingFace();
  const source = face.texture.getContext('2d')!;
  const select = (layer: Layer) => mouthLayers(face.texture, smile, { point: [40, 23], face: layer });
  const cut = (outside: (x: number, y: number) => boolean) => ({
    ...face,
    texture: raster(face.w, face.h, (x, y) =>
      outside(x, y) ? [0, 0, 0, 0] : [...source.getImageData(x, y, 1, 1).data],
    ),
  });
  const [whole] = select(face);
  let last = 0;
  scan(whole, (x, y) => {
    if (x === 40) last = Math.max(last, y);
  });
  // Even the last optional row must not hide a hole inside the face.
  assert.throws(() => select(cut((x, y) => x === 40 && y === last)), /分区/);
  // The lower teeth start at row 25 and need eight rows of travel and
  // sixteen of compression. Another strip of ink lies across the gap.
  const chin = (start: number) => cut((x, y) => x >= 40 && y >= start && y < 52);
  assert.throws(() => select(chin(48)), /分区/);
  const clipped = chin(49);
  const parts = select(clipped);
  scan(parts[0], (x, y, rgba) => {
    assert.ok(x < 40 || y < 49);
    assert.deepEqual(rgba, [...source.getImageData(x, y, 1, 1).data]);
  });
  const { at } = movingJaw(clipped, parts);
  const open = at(1);
  assert.equal(open[4 * (33 * face.w + 40)], 185);
  assert.equal(open[4 * (49 * face.w + 40) + 3], 0);
  assert.equal(open[4 * (52 * face.w + 40)], 205);
});

test('a marked jaw restores only enclosed translucent ink with a matching source and no author colour change', () => {
  const original = smilingFace();
  const rgba = (x: number, y: number) => [
    ...original.texture.getContext('2d')!.getImageData(x, y, 1, 1).data,
  ];
  const paint = (color: number[]) =>
    raster(original.w, original.h, (x, y) => (x === 40 && y === 25 ? color : rgba(x, y)));
  const face = { ...original, texture: paint([54, 43, 35, 12]) };
  const work = {
    doc: { kind: 'psd', generated: true },
    page: { w: face.w, h: face.h, layers: [face] },
  } as Active;
  const restored = restoreLipInk(work, original.texture, face, smile, [[40, 25]]);
  const read = (layer: Layer) => layer.texture.getContext('2d')!.getImageData(0, 0, layer.w, layer.h).data;
  assert.deepEqual(read(restored), read(original));
  assert.equal(read(face)[4 * (25 * face.w + 40) + 3], 12);
  const parts = mouthLayers(original.texture, smile, { point: [40, 23], face: restored });
  assert.throws(() => refillFace(face, face, undefined, parts, restored, paint([0, 0, 0, 12])), /笔触/);
  const wrong = raster(face.w, face.h, (x, y) => (x === 41 && y === 25 ? [12, 23, 34, 255] : rgba(x, y)));
  assert.throws(() => restoreLipInk(work, wrong, face, smile, [[40, 25]]), /核实/);
  assert.throws(
    () => restoreLipInk(work, original.texture, { ...face, texture: paint([0, 0, 0, 0]) }, smile, [[40, 25]]),
    /核实/,
  );
});

function smilingFace(visible = true, gap = false): Layer {
  const texture = raster(96, 86, (x, y) => {
    if (gap && x === 40 && y === 47) return [0, 0, 0, 0];
    const v = y + Math.round(((x - 40) / 14) ** 2);
    if (x >= 4 && x < 76) {
      if (v === 15 || v === 27) return [14, 7, 4, 255];
      if ((v >= 11 && v < 15) || (v > 27 && v <= 33)) return [165, 45, 33, 255];
      if (visible && x >= 20 && x <= 60 && v >= 16 && v < 21) return [225, 215, 192, 255];
      if (visible && x >= 32 && x <= 48 && v === 25) return [185, 174, 168, 255];
      if (v > 15 && v < 27) return [28, 17, 14, 255];
    }
    return [205, 169, 125, 255];
  });
  return { id: 'p0', x: 0, y: 0, w: 96, h: 86, name: 'face', texture };
}

function movingJaw(face: Layer, pieces: ReturnType<typeof mouthLayers>) {
  const layers = [face, ...pieces.map((p, i) => ({ ...p, id: 'p' + (i + 1) }))];
  const page = { w: 96, h: 86, layers, warnings: [] };
  const edits = layers.slice(1).map(
    (p): Redraw => ({
      kind: 'redraw',
      layer: p.id,
      sourceName: p.name,
      generated: true,
      fromSelection: true,
      jaw: p.jaw,
      bounds: [p.x, p.y, p.w, p.h],
      png: '',
      digest: 'a'.repeat(64),
      settings: { role: classify(p.name) },
      keepShade: true,
    }),
  );
  const saved = editSchema.parse(JSON.parse(JSON.stringify({ kind: 'group', changes: edits })));
  const fig = buildFigure(page, structure(page, [saved]));
  const mobile = fig.parts.filter((p) => p.joint.jaw);
  assert.equal(mobile.length, 2);
  const read = (t: HTMLCanvasElement) => t.getContext('2d')!.getImageData(0, 0, t.width, t.height);
  const at = (mouth: number) => {
    const output = read(face.texture).data;
    for (const { joint, layer, mesh, map } of mobile) {
      const xy = poseMesh(mesh, layer, joint, { ...neutral, mouth, reduceLipOverlap: true }, 0);
      const image = read(map);
      rasterize({ mesh, image, xy }, { x: 0, y: 0, w: 96, h: 86 }, 96, 86, (to, from) => {
        output.set(image.data.subarray(from * 4, from * 4 + 4), to * 4);
      });
    }
    return output;
  };
  assert.deepEqual(at(0), read(face.texture).data);
  return { at, mobile, fig, edits, page, saved, layers };
}

function closedFace(line = false): Layer {
  const texture = raster(96, 86, (x, y) => {
    const v = y + Math.round(((x - 40) / 14) ** 2);
    if (v === 21) return [38, 12, 21, 255];
    if (!line && v >= 17 && v < 21) return [138, 51, 55, 255];
    if (!line && v > 21 && v <= 26) return [171, 78, 71, 255];
    return [205, 130 + y, 125, 255];
  });
  return { id: 'p0', x: 0, y: 0, w: 96, h: 86, name: 'face', texture };
}

test('a closed painted lip keeps its original thickness and corners through a partial opening', () => {
  const face = closedFace();
  const pieces = mouthLayers(face.texture, smile, { face });
  const { at, mobile, fig } = movingJaw(face, pieces);
  for (const part of mobile) {
    const motion = fig.structure.motion;
    assert.deepEqual(
      bakePart(part, { ...motion, reduceLipOverlap: true }),
      bakePart(part, { ...motion, reduceLipOverlap: false }),
    );
  }
  const read = (mouth: number) => {
    const data = at(mouth);
    return (x: number, y: number) => data[4 * (y * 96 + x)];
  };
  for (const amount of [0.12, 0.4, 0.7, 1]) {
    const red = read(amount);
    const band = Array.from({ length: 86 }, (_, i) => i).filter((y) => red(40, y) === 171);
    assert.deepEqual(
      band,
      [22, 23, 24, 25, 26].map((y) => y + Math.round(8 * amount)),
    );
    assert.equal(red(40, 20), 138);
    assert.equal(red(40, 21), 38);
    assert.equal(red(4, 14), 38);
    assert.equal(red(75, 15), 38);
  }
  scan(pieces[1], (_x, _y, rgba) => assert.deepEqual(rgba, [38, 12, 21, 255]));
});

test('a pen line, unmarked teeth or an incomplete or foreign support strip keep the estimated opening', () => {
  const estimate = (face: Layer, source = face.texture) => {
    const pieces = mouthLayers(source, smile, { face });
    assert.ok(pieces.every((p) => !p.jaw));
    assert.ok(pieces[1].h > pieces[0].h);
  };
  estimate(closedFace(true));
  estimate(smilingFace());
  estimate(smilingFace(false));
  const face = closedFace();
  const ctx = face.texture.getContext('2d')!;
  for (const changed of [
    [0, 0, 0, 0],
    [205, 177, 125, 254],
    [21, 42, 55, 255],
  ]) {
    const texture = raster(96, 86, (x, y) =>
      x === 40 && y === 47 ? changed : [...ctx.getImageData(x, y, 1, 1).data],
    );
    estimate({ ...face, texture }, face.texture);
  }
  assert.throws(() => mouthLayers(face.texture, smile, { point: [40, 21], face }), /口腔/);
});

test('a marked smile keeps both rows of teeth, moves the jaw, and exports one synchronized control', () => {
  const face = smilingFace();
  const pieces = mouthLayers(face.texture, smile, { point: [40, 23], face });
  const { at, mobile, fig, edits, page, saved, layers } = movingJaw(face, pieces);
  for (const amount of [0.05, 0.28, 0.72, 1]) {
    const data = at(amount);
    const red = (y: number) => data[4 * (y * 96 + 40)];
    assert.deepEqual([16, 17, 18, 19, 20].map(red), [225, 225, 225, 225, 225]);
    const lower = Array.from({ length: 86 }, (_, i) => i).filter((y) => red(y) === 185);
    assert.deepEqual(lower, [25 + Math.round(amount * 8)]);
    assert.equal(red(65), 205);
  }
  for (const p of mobile) {
    const { mesh } = bakeSurface(p, fig, 0);
    const dict = mesh.morphTargetDictionary!;
    assert.equal('mouthClose' in dict, false);
    assert.equal(mesh.morphTargetInfluences![dict.jawOpen], 0);
    assert.ok(mesh.geometry.morphAttributes.position?.[dict.jawOpen]?.array.some((v) => v !== 0));
  }
  assert.throws(() => structure(page, [edits[0]]), /相配/);
  assert.throws(() => structure(page, [{ ...edits[0], fromSelection: undefined }, edits[1]]), /下颌/);
  const fresh = structure(page, [saved, { ...edits[0], jaw: undefined, fromSelection: undefined }]);
  assert.equal(buildFigure(page, fresh).parts.filter((p) => p.joint.jaw).length, 2);
  assert.throws(
    () => buildFigure({ ...page, layers: [smilingFace(true, true), ...layers.slice(1)] }, fresh),
    /露齿/,
  );
  assert.throws(
    () => buildFigure({ ...page, layers: [face, layers[1], { ...layers[2], x: 5 }] }, fresh),
    /露齿/,
  );
});

test('a dark upper outline and shadows between teeth cannot pull the marked opening through a smile', () => {
  const upper = [235, 214, 185, 255], lower = [169, 153, 135, 255];
  for (const tilt of [-1, 0, 1]) {
    for (const depth of [3, 7]) {
      const ridge = (x: number) => 18 + Math.round(tilt * (x - 40) / 6 - ((x - 40) / 18) ** 2);
      const edge = (x: number) => ridge(x) + Math.round(depth * Math.max(0, 1 - ((x - 40) / 25) ** 4));
      const ink = raster(96, 86, (x, y) => {
        const top = ridge(x), end = edge(x);
        if (y === top) return [8, 4, 0, 255];
        if (y > top && y <= end) return x % 9 === 1 ? [95, 75, 45, 255] : upper;
        if (y > end && y <= end + 2) return [69, 65, 65, 255];
        if (y === end + 3 && Math.abs(x - 40) < 14) return lower;
        if (y === end + 4) return [40, 24, 24, 255];
        if (y >= top - 5 && y < end + 10) return [151, 33, 41, 255];
        return [210, 170, 128, 255];
      });
      const face = { id: 'p0', x: 0, y: 0, w: 96, h: 86, name: 'face', texture: ink };
      const parts = mouthLayers(ink, smile, { face, point: [40, edge(40) + 1] });
      let bottom = 0;
      scan(parts[0], (_x, _y, rgba) => {
        assert.notDeepEqual(rgba, upper);
        if (rgba[0] === lower[0]) bottom++;
      });
      assert.equal(bottom, 27);
      const { at } = movingJaw(face, parts);
      const original = at(0);
      for (const amount of [0.15, 0.36, 1]) {
        const frame = at(amount);
        for (let x = 16; x <= 64; x++)
          for (let y = ridge(x) + 1; y <= edge(x); y++) {
            const p = 4 * (y * face.w + x);
            if (original[p] === upper[0]) assert.deepEqual(frame.slice(p, p + 4), original.slice(p, p + 4));
          }
      }
    }
  }
});

test('a marked continuous smile opens underneath intact teeth when no dark gap exists', () => {
  const tooth = [201, 183, 156, 255], lip = [159, 99, 92, 255];
  for (const tilt of [-0.22, 0, 0.19]) {
    const top = (x: number) => 20 + Math.round(tilt * (x - 40) - ((x - 40) / 17) ** 2);
    const bottom = (x: number) => top(x) + Math.round(6 * Math.max(0, 1 - ((x - 40) / 24) ** 2));
    const ink = raster(96, 86, (x, y) => {
      if (y === top(x) - 1) return [37, 18, 15, 255];
      if (y >= top(x) && y < bottom(x)) return tooth;
      return y >= top(x) - 5 && y < bottom(x) + 7 ? lip : [228, 171, 135, 255];
    });
    const face = { id: 'p0', x: 0, y: 0, w: 96, h: 86, name: 'face', texture: ink };
    assert.throws(
      () => mouthLayers(ink, smile, { face, point: [40, 26] }),
      (e: unknown) => e instanceof MouthGapIssue && !e.alternative,
    );
    const parts = mouthLayers(ink, smile, { face, teethBand: [40, 22] });
    const { at } = movingJaw(face, parts);
    const still = at(0);
    for (const amount of [0.15, 0.36, 1]) {
      const frame = at(amount);
      for (let x = 16; x <= 64; x++)
        for (let y = top(x); y < bottom(x); y++) {
          const i = 4 * (y * face.w + x);
          assert.deepEqual(frame.slice(i, i + 4), still.slice(i, i + 4));
        }
      const read = (y: number) => frame[4 * (y * face.w + 40)];
      assert.equal(read(26), 37);
      assert.equal(read(26 + Math.round(8 * amount)), lip[0]);
    }
    assert.throws(() => mouthLayers(ink, smile, { face, teethBand: [40, 22], point: [40, 26] }));
    assert.throws(() => mouthLayers(ink, smile, { face, teethBand: [40, 29] }), /露齿/);
    assert.throws(() => mouthLayers(ink, smile, { face: smilingFace(), teethBand: [40, 22] }), /分区/);
    assert.throws(() => refillFace(smilingFace(), face, undefined, parts), /笔触/);
  }
});

test('a lip highlight, a pen stroke or bare skin cannot stand in for a marked strip of teeth', () => {
  for (const depth of [0, 1, 3]) {
    const ink = raster(96, 86, (x, y) => {
      if (y === 20) return [29, 14, 9, 255];
      if (Math.abs(x - 40) <= 4 && y > 20 && y <= 20 + depth) return [241, 238, 224, 255];
      return y >= 16 && y < 27 ? [160, 64, 70, 255] : [201, 162, 121, 255];
    });
    const face = { id: 'p0', x: 0, y: 0, w: 96, h: 86, name: 'face', texture: ink };
    assert.throws(() => mouthLayers(ink, smile, { face, teethBand: [40, 21] }), /露齿/);
    assert.throws(() => mouthLayers(ink, smile, { face, teethBand: [40, 33] }), /露齿/);
  }
});

test('an unsupported mark can suggest a separate line below enamel without changing either layer', () => {
  const face = smilingFace();
  let suggestion: MouthGapIssue['alternative'];
  assert.throws(
    () => mouthLayers(face.texture, smile, { face, point: [40, 18] }),
    (e: unknown) => {
      if (!(e instanceof MouthGapIssue)) return false;
      suggestion = e.alternative;
      return true;
    },
  );
  assert.ok(suggestion);
  assert.ok(suggestion[1] >= 21 && suggestion[1] < 25);
  const result = mouthLayers(face.texture, smile, { face, point: suggestion });
  assert.ok(result.every((part) => part.jaw));
  const closed = smilingFace(false);
  assert.throws(() => mouthLayers(closed.texture, smile, { point: [40, 23], face: closed }),
    (e: unknown) => e instanceof MouthGapIssue && !e.alternative);
});

test('a smile marker cannot force a closed drawing, exposed tooth, or interrupted jaw onto a live face', () => {
  const face = smilingFace();
  const closed = smilingFace(false);
  for (const point of [
    [40, 18],
    [40, 15],
    [40, 27],
    [2, 23],
    [40, 46],
    [40.5, 23],
  ] as [number, number][]) {
    assert.throws(() => mouthLayers(face.texture, smile, { point, face }), /口腔/);
  }
  assert.throws(() => mouthLayers(closed.texture, smile, { point: [40, 23], face: closed }), /口腔/);
  assert.throws(
    () => mouthLayers(face.texture, smile, { point: [40, 23], face: smilingFace(true, true) }),
    /分区/,
  );
  const parts = mouthLayers(face.texture, smile, { point: [40, 23], face });
  assert.throws(() => refillFace(smilingFace(true, true), face, undefined, parts), /笔触/);
  const ink = face.texture.getContext('2d')!;
  const point = (x: number, y: number) => [...ink.getImageData(x, y, 1, 1).data];
  // A fully opaque face can be underpainting. The visible lower tooth
  // may belong to a separate foreground layer, not the moving jaw.
  const base = {
    ...face,
    texture: raster(96, 86, (x, y) => (x === 40 && y === 25 ? point(40, 26) : point(x, y))),
  };
  assert.throws(() => mouthLayers(face.texture, smile, { point: [40, 23], face: base }), /分区/);
  const author = {
    ...face,
    texture: raster(96, 86, (x, y) => (x === 42 && y === 3 ? [11, 23, 52, 255] : point(x, y))),
  };
  const kept = refillFace(author, face, undefined, parts);
  const rgba = kept.texture.getContext('2d')!.getImageData(0, 0, 96, 86).data;
  const at = (x: number, y: number) => [...rgba.slice(4 * (y * 96 + x), 4 * (y * 96 + x + 1))];
  assert.deepEqual(at(42, 3), [11, 23, 52, 255]);
  assert.deepEqual(at(40, 17), point(40, 17));
  assert.notDeepEqual(at(40, 25), point(40, 25));
});
function profile(teeth?: number[]) {
  return raster(80, 48, (x, y) => {
    const u = (x - 40) / 36;
    const dy = y - Math.round(22 + 4 * u - 7 * u * u);
    if (dy === 0 || dy === 4) return [14, 7, 4, 255];
    if (teeth && Math.abs(u) < 0.6 && dy > 0 && dy < 4) return teeth;
    if (dy > 0 && dy < 4) return [62, 23, 16, 255];
    if (dy > -5 && dy < 9) return [145, 60, 50, 255];
    return [183, 123, 88, 255];
  });
}

test('preserve the upper smile band, lip colour and a shaded cavity without whitening a toothless drawing', () => {
  for (const enamel of [[234, 216, 191, 255], [143, 125, 114, 255], undefined]) {
    const ink = profile(enamel);
    const [rest, open] = mouthLayers(ink, smile);
    const teeth: number[][] = [[], []];
    const heights: number[][] = [[], []];
    const inside = new Set<number>();
    for (const [i, piece] of [rest, open].entries()) {
      let lip = 0;
      scan(piece, (x, y, c) => {
        if (!i) assert.deepEqual(c, [...ink.getContext('2d')!.getImageData(x, y, 1, 1).data]);
        if (c[0] === 145 && c[1] === 60) lip++;
        if (c[0] === enamel?.[0] && c[1] === enamel[1]) {
          teeth[i].push(x);
          heights[i].push(y);
        }
        if (!enamel) assert.ok(c[2] <= 88);
        if (i && x === 40 && c[0] > 14 && c[0] < 145) inside.add(c[0]);
      });
      assert.ok(lip > 0);
    }
    assert.deepEqual(teeth[1].sort(), teeth[0].sort());
    if (enamel) {
      assert.ok(teeth[0].length > 50);
      assert.ok(Math.max(...heights[1]) < Math.max(...heights[0]));
    }
    assert.ok(inside.size > 4);
  }
});

test('an explicit lip selection spans broken ink but cannot cross a transparent gap or invent a mouth', () => {
  const drawing = (gap: number, clear = false) => raster(80, 48, (x, y) => {
    if (Math.abs(x - 40) < gap) return [178, 102, 88, clear ? 0 : 255];
    return y === 22 ? [20, 17, 13, 255] : [175, 105, 82, 255];
  });
  assert.throws(() => mouthLayers(drawing(5), smile), /完整唇线/);
  const [lips, opened] = mouthLayers(drawing(5), smile, undefined, true);
  assert.equal(lips.x, smile.x);
  assert.equal(lips.w, smile.w);
  assert.equal(opened.w, lips.w);
  assert.ok(opened.h > lips.h);
  assert.throws(() => mouthLayers(drawing(5, true), smile, undefined, true), /完整唇线/);
  assert.throws(() => mouthLayers(drawing(25), smile, undefined, true), /完整唇线/);
  const dots = raster(80, 48, (x, y) =>
    y === 22 && x % 3 !== 0 ? [20, 17, 13, 255] : [175, 105, 82, 255],
  );
  assert.throws(
    () => mouthLayers(dots, smile, undefined, true),
    /暗线 24 段覆盖 48 列，最长连续 2 列/,
  );
});

test('a one-pixel curved pen stroke in a tall crop keeps its original corners and opens without new white ink', () => {
  const input = raster(80, 48, (x, y) =>
    y === 22 - Math.round(((x - 40) / 14) ** 2) ? [20, 17, 13, 255] : [169, 99, 70, 255],
  );
  const [base, opened] = mouthLayers(input, smile);
  const ends: number[][] = [[], []];
  for (const [i, part] of [base, opened].entries())
    scan(part, (x, y, c) => {
      assert.ok(c[0] <= 169 && c[1] <= 99 && c[2] <= 70);
      if (x === smile.x || x === smile.x + smile.w - 1) ends[i].push(y);
    });
  assert.equal(ends[0].length, 2);
  assert.deepEqual(ends[1], ends[0]);
  assert.ok(opened.h > base.h);
});

function smileDrawing() {
  const pieces = mouthLayers(profile([234, 216, 191, 255]), smile);
  const layers = pieces.map((part, i) => ({ ...part, id: 'p' + i }));
  const page = { w: 80, h: 48, warnings: [], layers };
  const edits = layers.map(
    (l): Redraw => ({
      kind: 'redraw',
      layer: l.id,
      sourceName: l.name,
      generated: true,
      fromSelection: true,
      bounds: [l.x, l.y, l.w, l.h],
      png: '',
      digest: 'a'.repeat(64),
      keepShade: true,
      settings: { role: classify(l.name) },
    }),
  );
  return { layers, edits, page };
}

test('speech folds the mouth on a turning cheek between exported keys', () => {
  const face = closedFace();
  const jaw = movingJaw(face, mouthLayers(face.texture, smile, { face }));
  const pair = smileDrawing();
  const eye = {
    id: 'p8', name: 'eye', x: 56, y: 8, w: 9, h: 3,
    texture: raster(9, 3, () => [40, 18, 12, 255]),
  };
  for (const mode of ['articulated', 'matched', 'fold', 'separate']) {
    const cut = mode === 'articulated' ? jaw : pair;
    const layers = cut === jaw ? jaw.layers : [{ ...face, id: 'p7' }, ...pair.layers];
    const page = { ...jaw.page, layers: [...layers, eye] };
    const motion = { ...defaultMotion, turn: mode === 'separate' ? 0 : 0.6, yaw: -0.8, preserveLipShape: mode === 'matched' };
    const edits = mode === 'separate' ? [] : cut.edits;
    const f = buildFigure(page, structure(page, [...edits, { kind: 'motion', motion }]));
    const parts = f.parts.filter((p) => p.joint.role === 'lips' || p.joint.role === 'mouth');
    assert.equal(parts.length, 2);
    for (const part of parts) {
      const { joint, layer } = part;
      assert.ok(joint.cheek);
      assert.equal(!!joint.jaw, mode === 'articulated' || mode === 'matched');
      assert.equal(!!joint.lipLine, mode === 'fold');
      const { mesh, track } = bakeSurface(part, f, 0);
      const mixer = new AnimationMixer(new Group().add(mesh));
      mixer.clipAction(new AnimationClip('Listening', 3.2, [track])).play();
      const role = joint.role === 'lips' && !joint.jaw ? 'lips' : 'mouth';
      const key = mesh.morphTargetDictionary![role === 'lips' ? 'mouthClose' : 'jawOpen'];
      const point = new Vector3();
      for (const ms of [0, 790, 803.5, 1435, 2800]) {
        mixer.setTime(ms / 1000);
        const pose = sample(motion, ms);
        const weights = mesh.morphTargetInfluences!;
        const authored = weights[key];
        for (const mouth of [0, 0.42, 1]) {
          const driven = { ...pose, mouth };
          weights[key] = mouthWeight(role, driven);
          const xy = poseMesh(part.mesh, layer, joint, driven, motion.leftCorrection);
          let error = 0;
          for (const v of new Set(mesh.geometry.index!.array)) {
            mesh.getVertexPosition(v, point);
            const dx = (point.x * page.h + page.w) / 2 - xy[2 * v];
            const dy = (1 - point.y) * page.h / 2 - xy[2 * v + 1];
            error = Math.max(error, Math.hypot(dx, dy));
          }
          assert.ok(error < (ms === 790 ? 0.001 : 0.2), [mode, layer.name, ms, mouth, error].join(' '));
        }
        weights[key] = authored;
      }
      mixer.stopAllAction();
      mesh.geometry.dispose();
      mesh.material.map?.dispose();
      mesh.material.dispose();
    }
  }
});

test('a matched smile keeps the painted lips and enamel through small openings and full speech', () => {
  const { page, edits, layers } = smileDrawing();
  const motion = { ...defaultMotion, preserveLipShape: true, reduceLipOverlap: true };
  const settings = structure(page, [...edits, { kind: 'motion', motion }]);
  const figure = buildFigure(page, settings);
  assert.ok(figure.matchedLips);
  const at = (mouth: number) => {
    const result = new Uint32Array(page.w * page.h);
    for (const { joint, layer, mesh, map } of figure.parts) {
      const image = map.getContext('2d')!.getImageData(0, 0, map.width, map.height);
      const ink = new Uint32Array(image.data.buffer);
      const xy = poseMesh(mesh, layer, joint, { ...neutral, mouth }, 0);
      rasterize({ mesh, xy, image }, { x: 0, y: 0, ...page }, page.w, page.h, (to, from) => {
        result[to] = ink[from];
      });
    }
    return result;
  };
  for (const [amount, layer] of layers.entries()) {
    const expected = new Uint32Array(page.w * page.h);
    scan(layer, (x, y, rgba) => {
      expected[y * page.w + x] = new Uint32Array(Uint8Array.from(rgba).buffer)[0];
    });
    assert.deepEqual(at(amount), expected);
  }
  const enamel = new Uint32Array(Uint8Array.of(234, 216, 191, 255).buffer)[0];
  const count = (mouth: number) => at(mouth).filter((pixel) => pixel === enamel).length;
  const initial = count(0);
  assert.ok(initial > 50);
  // Centre sampling a half-pixel translation can drop a border texel.
  // Check the actual stroke thickness as well, including every half-pixel tie.
  for (const amount of [0.06, 0.11, 0.28, 0.45, 0.67]) assert.equal(count(amount), initial);
  const lip = figure.parts.find((p) => p.joint.role === 'lips')!;
  for (let percent = 0; percent <= 100; percent++) {
    const posed = poseMesh(lip.mesh, lip.layer, lip.joint, { ...neutral, mouth: percent / 100 }, 0);
    for (let i = 0; i < posed.length; i += 4) {
      const original = lip.mesh.rest[i + 3] - lip.mesh.rest[i + 1];
      assert.ok(Math.abs(posed[i + 3] - posed[i + 1] - original) < 0.00001);
    }
  }
  for (const part of figure.parts) {
    const { mesh } = bakeSurface(part, figure, 0);
    const shapes = mesh.morphTargetDictionary!;
    assert.ok('jawOpen' in shapes && !('mouthClose' in shapes));
    assert.ok(mesh.geometry.morphAttributes.position![shapes.jawOpen].array.some((v) => v !== 0));
  }

  const changed = { ...page, layers: [layers[0], { ...layers[1], x: layers[1].x + 1 }] };
  assert.throws(() => buildFigure(changed, settings), /无法对应/);
  const tinted = layers[1].texture.getContext('2d')!;
  const data = tinted.getImageData(0, 0, layers[1].w, layers[1].h);
  const first = data.data.findIndex((v, i) => i % 4 === 3 && v === 255);
  data.data[first - 3] ^= 1;
  tinted.putImageData(data, 0, 0);
  assert.throws(() => buildFigure(page, settings), /无法对应/);
});

test('generated smile shares the same folded curve during a head turn and has no visible triangles at zero weight', () => {
  const { page, edits } = smileDrawing();
  const { parts } = buildFigure(page, structure(page, edits));
  for (const turn of [-1, 0, 1]) {
    const folds = parts.map(({ mesh, layer, joint }) => {
      const mouth = joint.role === 'mouth' ? 0 : 1;
      const xy = poseMesh(mesh, layer, joint, { ...neutral, turn, mouth }, 0);
      for (let i = 0; i < mesh.triangles.length; i += 3) {
        const [a, b, c] = mesh.triangles.slice(i, i + 3).map((j) => j * 2);
        const area = (xy[b] - xy[a]) * (xy[c + 1] - xy[a + 1]) - (xy[c] - xy[a]) * (xy[b + 1] - xy[a + 1]);
        assert.equal(Math.abs(area), 0);
      }
      return xy;
    });
    assert.deepEqual(folds[0], folds[1]);
    const ys = folds[0].filter((_, i) => i % 2 === 1);
    assert.ok(Math.max(...ys) - Math.min(...ys) > 4);
  }
});

test('a blank, a gradient, an isolated stroke or invalid box do not qualify as a complete eye or mouth', () => {
  const blank = raster(60, 40, () => [200, 180, 20, 255]);
  const ramp = raster(60, 40, (_x, y) => [6 * y, 5 * y, 4 * y, 255]);
  const line = raster(60, 40, (_x, y) => (y === 16 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  for (const source of [blank, ramp]) {
    assert.throws(() => eyeLayers(source, box, 'R'), /眼/);
    assert.throws(() => mouthLayers(source, box), /唇/);
  }
  assert.throws(() => eyeLayers(line, box, 'L'), /眼/);
  assert.throws(() => mouthLayers(blank, { ...box, x: -2 }), /唇/);
});

test('the moving mouth has one continuous opening with the same painted edge on both lips', () => {
  const { page, edits } = smileDrawing();
  const motion = { ...defaultMotion, preserveLipShape: true };
  const { parts } = buildFigure(page, structure(page, [...edits, { kind: 'motion', motion }]));
  const lips = parts.find((p) => p.joint.role === 'lips')!;
  const opening = parts.find((p) => p.joint.role === 'mouth')!;
  for (const mouth of [0, 0.4, 1]) {
    const pose = { ...neutral, mouth, turn: -0.6 };
    const lip = poseMesh(lips.mesh, lips.layer, lips.joint, pose, 0);
    const gap = poseMesh(opening.mesh, opening.layer, opening.joint, pose, 0);
    const edges = new Map<number, Set<number>>();
    const lipPoints = new Set<string>();
    for (let i = 0; i < lip.length; i += 2) lipPoints.add(lip[i] + ',' + lip[i + 1]);
    for (const index of opening.mesh.triangles) {
      const x = gap[2 * index], y = gap[2 * index + 1];
      assert.ok(lipPoints.has(x + ',' + y), 'the cavity and lip separated');
      if (!edges.has(x)) edges.set(x, new Set());
      edges.get(x)!.add(y);
    }
    // Two independent quads ending at different heights leave a step.
    // At a shared x there can only be a top and a bottom, or one closed point.
    assert.ok(edges.size > 2);
    assert.equal(Math.max(...[...edges.values()].map(s => s.size)), mouth ? 2 : 1);
  }

  const { w, h, texture } = lips.layer;
  const raw = texture.getContext('2d')!.getImageData(0, 0, w, h).data;
  const display = lips.map.getContext('2d')!.getImageData(0, 0, w, h).data;
  assert.ok(raw.some((v, i) => i % 4 === 3 && !v), 'the authored cut retains transparent pixels');
  for (let i = 0; i < raw.length; i += 4) {
    if (raw[i + 3]) assert.deepEqual(display.slice(i, i + 4), raw.slice(i, i + 4));
    else assert.equal(display[i + 3], 255, 'bilinear filtering must not sample transparent black');
  }
});
