import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  behindFeatures,
  checkLids,
  checkOpening,
  eyeOpeningMask,
  featureBox,
  featureEdits,
  openEyeEdits,
  refillFace,
  SelectionProblem,
  suggestLidBounds,
} from '../../src/rig/agent/portrait';
import { eyeGrid } from '../../src/rig/agent/eye-grid';
import { eyeStudy } from '../../src/rig/agent/eye-art';
import type { Active } from '../../src/rig/project';
import { buildFigure } from '../../src/rig/stage';
import { structure } from '../../src/rig/rig';

// Same-size document surfaces. Exercise the actual normalized selection
// and mask code, including reading back just the marked pixels.
function surface(width = 0, height = 0) {
  let data = new Uint8ClampedArray(width * height * 4);
  const place = (rgba: Uint8ClampedArray, w: number, h: number, x: number, y: number) => {
    if (data.length !== image.width * image.height * 4)
      data = new Uint8ClampedArray(image.width * image.height * 4);
    for (let v = 0; v < h; v++)
      for (let u = 0; u < w; u++) {
        if (x + u < 0 || y + v < 0 || x + u >= image.width || y + v >= image.height) continue;
        const i = 4 * (v * w + u);
        if (rgba[i + 3]) data.set(rgba.subarray(i, i + 4), 4 * ((y + v) * image.width + x + u));
      }
  };
  const image = {
    width,
    height,
    getContext: () => ({
      scale: (x: number, y: number) => assert.deepEqual([x, y], [1, 1]),
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      getImageData: (x: number, y: number, w: number, h: number) => {
        const copy = new Uint8ClampedArray(w * h * 4);
        if (data.length)
          for (let row = 0; row < h; row++) {
            const start = 4 * ((y + row) * image.width + x);
            copy.set(data.subarray(start, start + w * 4), row * w * 4);
          }
        return { width: w, height: h, data: copy };
      },
      putImageData: (p: ImageData, x: number, y: number) => place(p.data, p.width, p.height, x, y),
      fillRect: (x: number, y: number, w: number, h: number) => {
        const black = new Uint8ClampedArray(w * h * 4);
        for (let i = 3; i < black.length; i += 4) black[i] = 255;
        place(black, w, h, x, y);
      },
      drawImage: (src: HTMLCanvasElement, x: number, y: number, ...args: number[]) => {
        const c = src.getContext('2d')!.getImageData(0, 0, src.width, src.height);
        if (args.length !== 6) return place(c.data, c.width, c.height, x, y);
        const [sw, sh, dx, dy, dw, dh] = args;
        const scaled = new Uint32Array(dw * dh), from = new Uint32Array(c.data.buffer);
        for (let v = 0; v < dh; v++)
          for (let u = 0; u < dw; u++) {
            const sx = x + Math.floor((u + 0.5) * sw / dw);
            const sy = y + Math.floor((v + 0.5) * sh / dh);
            if (sx < c.width && sy < c.height) scaled[v * dw + u] = from[sy * c.width + sx];
          }
        place(new Uint8ClampedArray(scaled.buffer), dw, dh, dx, dy);
      },
    }),
  };
  return image as unknown as HTMLCanvasElement;
}
test.before(() =>
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => surface() },
  }),
);
test.after(() => Reflect.deleteProperty(globalThis, 'document'));

const size = { x: 0, y: 0, w: 64, h: 48 };
const marks = { viewerLeft: [210, 126, 499, 499], viewerRight: [230, 657, 640, 906] };

function portrait(kind = 'lid') {
  const { w, h } = size;
  const plate = surface(w, h),
    front = surface(w, h);
  const face = plate.getContext('2d')!.createImageData(w, h);
  const hair = front.getContext('2d')!.createImageData(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = 4 * (x + w * y);
      const arc = Math.round(5 * (1 - ((x - 19) / 10) ** 2));
      const near = x >= 9 && x <= 29 && Math.abs(y - (kind === 'brow' ? 20 - arc : 13 + arc)) <= 1;
      const far = x >= 42 && x < 54 && Math.abs(y - (17 + Math.floor((x - 42) / 3))) <= 1;
      face.data.set(kind !== 'blank' && (near || far) ? [23, 18, 31, 255] : [211, 158, 141, 255], i);
      if (x >= (kind === 'blocked' ? 49 : 54)) hair.data.set([32, 19, 57, 255], i);
    }
  plate.getContext('2d')!.putImageData(face, 0, 0);
  front.getContext('2d')!.putImageData(hair, 0, 0);
  const layer = { id: 'p0', name: 'face', ...size, texture: plate };
  const map = surface(w, h);
  if (kind === 'manual') face.data.set([92, 51, 41, 255], 4 * (w * 18 + 47));
  map.getContext('2d')!.putImageData(face, 0, 0);
  const work = {
    page: { ...size },
    original: { page: { layers: [layer] } },
    figure: {
      structure: { bindings: new Map([['p0', { role: 'face' }]]) },
      parts: [
        { joint: { role: 'face' }, layer, map },
        { joint: { role: 'hair' }, layer: { ...size, id: 'p1', texture: front }, map: front },
      ],
    },
  } as unknown as Active;
  return { work, plate };
}

test('eye and lip fills use clean donors but leave the visible one-pixel border exactly as painted', () => {
  const texture = surface(11, 10),
    ctx = texture.getContext('2d')!;
  const original = ctx.createImageData(11, 10);
  for (let i = 0; i < 110; i++) original.data.set([131, 80, 44, 255], 4 * i);
  for (let y = 3; y < 7; y++)
    for (let x = 3; x < 8; x++) original.data.set([240, 220, 198, 255], 4 * (11 * y + x));
  original.data.set([12, 8, 6, 255], 4 * (11 * 7 + 5));
  ctx.putImageData(original, 0, 0);
  const eye = surface(5, 4);
  eye.getContext('2d')!.putImageData(ctx.getImageData(3, 3, 5, 4), 0, 0);
  for (const name of ['eye_R_sclera', 'mouth_closed']) {
    const body = behindFeatures({ id: 'p0', name: 'face', x: 0, y: 0, w: 11, h: 10, texture }, [
      { name, x: 3, y: 3, w: 5, h: 4, texture: eye },
    ]);
    const data = body.texture.getContext('2d')!.getImageData(0, 0, 11, 10).data;
    assert.deepEqual([...data.slice(4 * 82, 4 * 83)], [12, 8, 6, 255]);
    assert.deepEqual([...data.slice(4 * 60, 4 * 61)], [131, 80, 44, 255]);
  }
});

test('a blink can carry neighbouring paper grain without copying the eyebrow or changing open edges', () => {
  const w = 24, h = 36;
  const fill = (paper: boolean) => {
    const texture = surface(w, h);
    const ctx = texture.getContext('2d')!;
    const paint = ctx.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const eye = y >= 14 && y < 22 && x >= 4 && x < 20;
        const light = eye ? 230 : y === 8 ? 18 : 174 + (paper && (x + y) % 2 === 0 ? 6 : 0);
        paint.data.set([light, light - 12, light - 16, 255], 4 * (y * w + x));
      }
    }
    ctx.putImageData(paint, 0, 0);
    const eye = surface(16, 8);
    eye.getContext('2d')!.putImageData(ctx.getImageData(4, 14, 16, 8), 0, 0);
    const layer = behindFeatures({ id: 'p0', name: 'face', x: 0, y: 0, w, h, texture }, [
      { name: 'eye_R_sclera', x: 4, y: 14, w: 16, h: 8, texture: eye },
    ]);
    const actual = layer.texture.getContext('2d')!.getImageData(0, 0, w, h).data;
    const values = new Set<number>();
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = 4 * (y * w + x);
        assert.equal(actual[i + 3], 255);
        if (y < 14 || y >= 22 || x < 4 || x >= 20) assert.equal(actual[i], paint.data[i]);
        else {
          assert.ok(Math.abs(actual[i] - 174) < 24);
          if (x >= 7 && x < 17 && y >= 16 && y < 20) values.add(actual[i]);
        }
      }
    return values;
  };
  assert.deepEqual([...fill(false)], [174]);
  assert.ok(fill(true).size > 1);
});

test('first extraction protects existing local paint inside a lid and leaves independent strokes alone', () => {
  const { work, plate } = portrait();
  const face = work.figure.parts[0].layer;
  const paint = (x: number, y: number) => {
    const next = surface(plate.width, plate.height),
      ctx = next.getContext('2d')!;
    ctx.drawImage(plate, 0, 0);
    const dot = ctx.createImageData(1, 1);
    dot.data.set([4, 158, 28, 255]);
    ctx.putImageData(dot, x, y);
    return next;
  };
  const texture = surface(22, 10);
  texture.getContext('2d')!.putImageData(plate.getContext('2d')!.getImageData(9, 11, 22, 10), 0, 0);
  const parts = [{ name: 'eye_R_sclera', x: 9, y: 11, w: 22, h: 10, texture }];
  assert.throws(() => refillFace({ ...face, texture: paint(19, 18) }, face, undefined, parts), SelectionProblem);
  assert.throws(() => refillFace(face, face, undefined, parts, face, paint(19, 18)), SelectionProblem);
  const next = refillFace({ ...face, texture: paint(56, 7) }, face, undefined, parts);
  assert.deepEqual([...next.texture.getContext('2d')!.getImageData(56, 7, 1, 1).data], [4, 158, 28, 255]);
});

test('a tall angled selection can shrink inside its own boundaries without crossing hair or moving the other eye', () => {
  const { work, plate } = portrait();
  const entered = structuredClone(marks);
  assert.throws(() => eyeOpeningMask(work, plate, entered), (error) => {
    assert.ok(error instanceof SelectionProblem);
    assert.equal(error.lidEvidence?.side, 'viewerRight');
    assert.equal(error.lidEvidence?.part, 'selection');
    assert.equal(error.lidEvidence?.spots[0].kind, 'foreground');
    return true;
  });
  const suggestion = suggestLidBounds(work, plate, entered);
  assert.ok(suggestion);
  assert.equal(checkLids(work, plate, entered)?.evidence?.spots[0].kind, 'foreground');
  assert.equal(checkLids(work, plate, suggestion)?.eligible, true);
  assert.equal(checkLids(work, plate, { viewerLeft: marks.viewerLeft }), undefined);
  assert.deepEqual(entered, marks);
  assert.deepEqual(suggestion.viewerLeft, marks.viewerLeft);
  const [top, left, bottom, right] = suggestion.viewerRight;
  const opening = featureBox(size, suggestion.viewerRight);
  assert.equal(top, marks.viewerRight[0]);
  assert.ok(opening.h > opening.w, 'space above the foreshortened lid remains available');
  assert.ok(
    top >= marks.viewerRight[0] &&
      left >= marks.viewerRight[1] &&
      bottom <= marks.viewerRight[2] &&
      right <= marks.viewerRight[3],
  );
  const mask = eyeOpeningMask(work, plate, suggestion);
  const data = mask.getContext('2d')!.getImageData(0, 0, 64, 48).data;
  const bounds = [suggestion.viewerLeft, suggestion.viewerRight].map((q) => featureBox(size, q));
  let found = 0;
  for (let y = 0; y < 48; y++)
    for (let x = 0; x < 64; x++) {
      const value = data[(y * 64 + x) * 4];
      const allowed = bounds.some((b) => x >= b.x && y >= b.y && x < b.x + b.w && y < b.y + b.h);
      assert.equal(value, allowed ? 255 : 0);
      if (value) {
        assert.ok(x < 54);
        found++;
      }
    }
  assert.ok(found > 0);
  assert.equal(suggestLidBounds(work, plate, suggestion), undefined);
});

test('a blocked resting line reports each actual obstacle and preserves the source and edits', () => {
  const { work, plate } = portrait();
  const boxes = suggestLidBounds(work, plate, marks)!;
  const read = (s: HTMLCanvasElement) => s.getContext('2d')!.getImageData(0, 0, s.width, s.height);
  function ink(s: HTMLCanvasElement, edits: [number, number, number][]) {
    const image = read(s);
    for (const [x, red, alpha] of edits) image.data.set([red, 18, 31, alpha], 4 * (18 * image.width + x));
    const result = surface(image.width, image.height);
    result.getContext('2d')!.putImageData(image, 0, 0);
    return result;
  }
  const [face, hair] = work.figure.parts;
  const source = ink(plate, [[16, 23, 254]]);
  const original = ink(plate, [
    [15, 0, 0],
    [19, 0, 0],
    [20, 0, 0],
    [21, 70, 255],
    [22, 23, 144],
  ]);
  // A separate gap in the same row extends all the way to the outer edge.
  const edge = read(original);
  for (let y = 0; y <= 18; y++) edge.data[4 * (y * edge.width + 24) + 3] = 0;
  const cut = surface(original.width, original.height);
  cut.getContext('2d')!.putImageData(edge, 0, 0);
  work.original.page.layers[0] = { ...face.layer, texture: cut };
  face.layer.texture = ink(cut, [[17, 80, 255]]);
  face.map = ink(face.layer.texture, [[18, 90, 255]]);
  hair.map = ink(hair.map, [[15, 30, 1]]);
  const surfaces = [source, cut, face.layer.texture, face.map, hair.map];
  const before = surfaces.map(read);
  assert.throws(
    () => eyeOpeningMask(work, source, boxes),
    (error) => {
      assert.ok(error instanceof SelectionProblem);
      const evidence = error.lidEvidence;
      assert.ok(evidence);
      assert.equal(evidence.side, 'viewerLeft');
      assert.equal(evidence.part, 'blink');
      assert.deepEqual(evidence.boxXYWH, [8, 10, 24, 14]);
      const border = evidence.spots.find((p) => p.kind === 'edge');
      assert.deepEqual(border?.sampleXY, [24, 14]);
      assert.equal(border?.pixels, 5);
      assert.deepEqual(
        evidence.spots.filter((p) => p.kind !== 'edge').map(({ kind, pixels }) => [kind, pixels]),
        [
          ['foreground', 1],
          ['transparent', 1],
          ['edited', 1],
          ['display', 1],
          ['missing', 2],
          ['different', 1],
          ['partial', 1],
        ],
      );
      assert.deepEqual(
        evidence.spots.find((p) => p.kind === 'missing'),
        {
          kind: 'missing',
          pixels: 2,
          sampleXY: [19, 18],
          sourceXY: [19, 18],
          faceYX: [385, 305],
          boxXY: [11, 8],
        },
      );
      return true;
    },
  );
  assert.equal(suggestLidBounds(work, source, boxes), undefined);
  assert.deepEqual(surfaces.map(read), before);
});

test('blank skin, a brow, overwritten paint, an obstructed centre and overlapping eyes cannot produce a suggestion', () => {
  for (const kind of ['blank', 'brow', 'manual', 'blocked']) {
    const { work, plate } = portrait(kind);
    assert.equal(suggestLidBounds(work, plate, marks), undefined, kind);
  }
  const { work, plate } = portrait();
  assert.equal(suggestLidBounds(work, plate, { ...marks, viewerLeft: marks.viewerRight }), undefined);
  assert.equal(suggestLidBounds(work, plate, { ...marks, viewerRight: [0, 800, 0, 850] }), undefined);
  const huge = portrait();
  Object.assign(huge.work.page, { w: 4096, h: 4096 });
  Object.assign(huge.work.figure.parts[0].layer, { w: 4096, h: 4096 });
  assert.equal(
    suggestLidBounds(huge.work, huge.plate, {
      viewerLeft: [0, 0, 900, 450],
      viewerRight: [0, 550, 900, 999],
    }),
    undefined,
  );
});

function rimPortrait(side: 'left' | 'right', kind = 'rim') {
  const { work, plate } = portrait();
  const [face, hair] = work.figure.parts;
  const { w, h } = size;
  const edge = side === 'left' ? 8 : 30;
  const join = side === 'left' ? 9 : 29;
  const outside = side === 'left' ? -1 : 1;
  const image = plate.getContext('2d')!.getImageData(0, 0, w, h);
  // A translucent fringe extends up to, but not over, the outer lash.
  // Its second column reaches the silhouette through another partial pixel.
  const alpha = (x: number, y: number) => 4 * (y * w + x) + 3;
  if (kind === 'island') image.data[alpha(edge, 13)] = 179;
  else
    for (let y = 0; y < h; y++)
      for (let x = edge; x >= 0 && x < w && x < 40; x += outside)
        image.data[alpha(x, y)] = Math.abs(x - edge) < 2 ? 179 : 0;
  if (kind === 'lash') image.data[alpha(join, 13)] = 179;
  const original = surface(w, h);
  original.getContext('2d')!.putImageData(image, 0, 0);
  work.original.page.layers[0] = { ...face.layer, texture: original };
  face.layer.texture = original;
  face.map = original;
  if (kind === 'edit' || kind === 'repaint') {
    image.data[4 * (13 * w + edge)] = 37;
    face.map = surface(w, h);
    face.map.getContext('2d')!.putImageData(image, 0, 0);
    if (kind === 'repaint') face.layer.texture = face.map;
  }
  if (kind === 'fringe') {
    const ink = hair.map.getContext('2d')!.createImageData(1, 1);
    ink.data.set([4, 1, 0, 1]);
    hair.map.getContext('2d')!.putImageData(ink, edge, 13);
  }
  const boxes = { ...marks, viewerRight: [292, 657, 498, 843] };
  return { work, plate, boxes, edge };
}

test('filtering omits only light outer fringe without granting the drawing new pixels', () => {
  for (const side of ['left', 'right'] as const) {
    const { work, plate, boxes, edge } = rimPortrait(side);
    const before = structuredClone(boxes);
    const mask = eyeOpeningMask(work, plate, boxes);
    const { w, h } = size;
    const data = mask.getContext('2d')!.getImageData(0, 0, w, h).data;
    const areas = Object.values(boxes).map((box) => featureBox(size, box));
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const inside = areas.some((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h);
        const outside = side === 'left' ? x <= edge : x >= edge && x < 40;
        assert.equal(data[4 * (y * w + x)], inside && !outside ? 255 : 0);
      }
    assert.deepEqual(boxes, before);
  }
});

test('an actual lid stroke, a foreground, edited paint or enclosed transparency still prevent painting', () => {
  for (const [kind, expected] of [
    ['lash', 'partial'],
    ['fringe', 'foreground'],
    ['edit', 'display'],
    ['repaint', 'edited'],
    ['island', 'partial'],
  ])
    for (const side of ['left', 'right'] as const) {
      const { work, plate, boxes } = rimPortrait(side, kind);
      const verdict = checkLids(work, plate, boxes);
      assert.equal(verdict?.eligible, false, kind);
      assert.ok(verdict?.evidence?.spots.some((spot) => spot.kind === expected), kind);
    }
});

test('a tiny crop reports its actual size before the agent can buy an opening', () => {
  const { work, plate } = portrait();
  for (const [viewerRight, actual] of [
    [[336, 657, 414, 733], '5 × 4'],
    [[336, 657, 373, 828], '11 × 2'],
  ] as const) {
    const boxes = { ...marks, viewerRight: [...viewerRight] };
    const verdict = checkLids(work, plate, boxes);
    assert.equal(verdict?.eligible, false);
    assert.ok(verdict.message.includes('画面右眼') && verdict.message.includes(actual), verdict.message);
    assert.match(verdict.message, /至少 6 × 3/);
  }
});

function oneLid(kind = 'lid', alpha = 255) {
  const { plate } = portrait(kind);
  const face = { id: 'p0', name: 'face', ...size, texture: plate };
  const front = surface(28, 36);
  const ctx = front.getContext('2d')!;
  const image = ctx.createImageData(front.width, front.height);
  for (let i = 0; i < image.data.length; i += 4) image.data.set([45, 28, 32, alpha], i);
  ctx.putImageData(image, 0, 0);
  const card = { id: 'p1', name: 'card', x: 36, y: 1, w: 28, h: 36, texture: front };
  const page = { ...size, layers: [face, card], warnings: [] };
  const figure = buildFigure(
    page,
    structure(page, [{ kind: 'bind', layer: card.id, settings: { role: 'stationary' } }]),
  );
  const src = surface(size.w, size.h);
  src.getContext('2d')!.drawImage(plate, 0, 0);
  src.getContext('2d')!.drawImage(front, card.x, card.y);
  const work = { page, original: figure, figure, doc: { past: [] } } as unknown as Active;
  const selection = { ...marks, covered: { side: 'viewerRight' as const, layer: 'p1' } };
  return { work, src, selection };
}

test('a side view draws one closed lid without painting the adjoining silhouette', () => {
  const { plate } = portrait();
  const texture = surface(35, size.h);
  texture.getContext('2d')!.drawImage(plate, 0, 0);
  const page = { ...size, layers: [{ id: 'p0', name: 'face', ...size, w: 35, texture }], warnings: [] };
  const figure = buildFigure(page, structure(page, []));
  const work = { page, original: figure, figure, doc: { past: [] } } as unknown as Active;
  const box = {
    viewerLeft: [210, 229, 499, 911],
    viewerRight: [310, 930, 430, 1000],
    covered: { side: 'viewerRight' as const, profile: true },
  };
  const mask = eyeOpeningMask(work, plate, box);
  const rect = featureBox(page.layers[0], box.viewerLeft);
  const ink = mask.getContext('2d')!.getImageData(0, 0, size.w, size.h).data;
  for (let y = 0; y < size.h; ++y)
    for (let x = 0; x < size.w; ++x) {
      const selected = x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
      assert.equal(ink[4 * (x + y * size.w)], selected ? 255 : 0);
    }
  assert.throws(() => eyeOpeningMask(work, plate, { ...box, viewerRight: [310, 920, 430, 950] }), /轮廓/);
});

test('a hidden eye never enters the drawing mask, and one real lid is still required', () => {
  const { work, src, selection } = oneLid();
  const mask = eyeOpeningMask(work, src, selection);
  const bytes = mask.getContext('2d')!.getImageData(0, 0, size.w, size.h).data;
  const eye = featureBox(size, selection.viewerLeft);
  for (let y = 0; y < size.h; y++)
    for (let x = 0; x < size.w; x++) {
      const inside = x >= eye.x && x < eye.x + eye.w && y >= eye.y && y < eye.y + eye.h;
      assert.equal(bytes[(y * size.w + x) * 4], inside ? 255 : 0);
    }
  const none = oneLid('blank');
  assert.throws(() => eyeOpeningMask(none.work, none.src, selection), SelectionProblem);
  const partial = oneLid('lid', 254);
  assert.throws(() => eyeOpeningMask(partial.work, partial.src, selection), SelectionProblem);
  assert.throws(
    () => eyeOpeningMask(work, src, { ...selection, covered: { ...selection.covered, layer: 'p0' } }),
    SelectionProblem,
  );
});

test('a dense study preserves subpixel detail and excludes every sample beyond the original mask', () => {
  const { work, src, selection } = oneLid();
  const bounds = featureBox(size, selection.viewerLeft);
  for (const side of [256, 1024]) {
    const scale = side / size.w;
    const drawing = surface(side, side);
    const g = drawing.getContext('2d')!;
    const image = g.createImageData(side, side);
    for (let i = 0; i < side * side; i++) image.data.set([i % 2 ? 239 : 17, 42, 33, 255], 4 * i);
    g.putImageData(image, 0, 0);
    const { paint, original, composite, grid } = eyeStudy(work, src, selection, drawing);
    const read = (s: HTMLCanvasElement, x: number, y: number) => [
      ...s.getContext('2d')!.getImageData(x, y, 1, 1).data,
    ];
    const x = bounds.x * scale,
      y = bounds.y * scale;
    assert.equal(paint.width, side);
    assert.deepEqual(read(paint, x, y), [17, 42, 33, 255]);
    assert.deepEqual(read(paint, x + 1, y), [239, 42, 33, 255]);
    assert.equal(grid.toPage({ x, y, w: 1, h: 1 }).w, 1 / scale);
    for (const u of [x - 1, x + bounds.w * scale, 50 * scale]) {
      assert.deepEqual(read(paint, u, y), [0, 0, 0, 0]);
      assert.deepEqual(read(composite, u, y), read(original, u, y));
      assert.equal(read(drawing, u, y)[3], 255);
    }
    image.data[4 * (y * side + x + 1) + 3] = 254;
    g.putImageData(image, 0, 0);
    assert.throws(() => eyeStudy(work, src, selection, drawing), /未覆盖完整/);
  }
});

test('eye completion cannot change the approved cover, its box or the hidden iris', async () => {
  const { work, src, selection } = oneLid();
  const opening = { grid: eyeGrid(size, src), paint: src, original: src, composite: src };
  const request = { ...selection, mouth: [710, 280, 920, 640] };
  for (const left of [110, 125]) {
    // Both marks exceed the approved bounds. Only the first reaches a new pixel.
    const outer = { ...request, viewerLeft: [210, left, 499, 499] };
    const prior = checkOpening(work, src, opening, outer, selection);
    assert.equal(prior?.eligible, false);
    await assert.rejects(openEyeEdits(work, src, opening, outer, selection), (error) => {
      assert.ok(error instanceof SelectionProblem);
      assert.equal(prior?.message, error.message);
      assert.deepEqual(prior?.evidence, error.lidEvidence);
      if (left === 125) assert.equal(error.lidEvidence, undefined);
      else {
        assert.equal(error.lidEvidence?.part, 'selection');
        const outside = error.lidEvidence?.spots[0];
        assert.equal(outside?.kind, 'outside');
        assert.equal(outside?.pixels, 14);
        assert.deepEqual(outside?.boxXY, [-1, 0]);
      }
      return true;
    });
  }
  for (const changed of [
    { covered: undefined },
    { covered: { ...selection.covered, layer: 'p3' } },
    { covered: { ...selection.covered, side: 'viewerLeft' as const } },
    { viewerRight: [240, 657, 640, 906] },
    { viewerRightIris: [245, 760, 315, 857] },
  ])
    await assert.rejects(
      openEyeEdits(work, src, opening, { ...request, ...changed }, selection),
      SelectionProblem,
    );
  await assert.rejects(openEyeEdits(work, src, opening, request, marks), /遮挡图层/);
  await assert.rejects(
    openEyeEdits(work, src, opening, { ...request, mouth: [525, 650, 750, 840] }, selection),
    /嘴唇框/,
  );
  const binding = work.figure.structure.bindings;
  binding.set('p0', { role: 'face', coveredEye: { layer: 'p1', side: 'left', center: [50, 21] } });
  await assert.rejects(
    featureEdits(work, src, { viewerRightIris: featureBox(size, [245, 760, 315, 857]) }),
    /虹膜/,
  );
  await assert.rejects(featureEdits(work, src, { ...request, viewerRight: [270, 657, 770, 906] }), /位置/);
  binding.set('p0', { role: 'face' });
  binding.set('p2', { role: 'white' });
  await assert.rejects(featureEdits(work, src, request), /原有眼部/);
});
