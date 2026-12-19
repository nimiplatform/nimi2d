import assert from 'node:assert/strict';
import { test } from 'node:test';
import { subjectPixels } from '../../src/rig/foreground';
import {
  faceDetails,
  assignInk,
  type PartChoice,
  MapIssue,
  mapLabels,
  maskBrief,
  numberedMap,
  planSchema,
  readMap,
  readPalette,
  resolveMap,
} from '../../src/rig/agent/partition';

const width = 80,
  height = 48;
const red = 'FF0000',
  green = '00FF00',
  blue = '0000FF',
  black = '000000';
const rgba = (hex: string) => [...Buffer.from(hex, 'hex'), 255];
const at = (x: number, y: number) => y * width + x;

// The painting has no label colours. Its three adjacent strips have the
// same texture and each spans 16 x 32 opaque pixels on a transparent sheet.
function strips(palette = [black, red, green, blue], shift = 0) {
  const ink = new Uint8ClampedArray(width * height * 4);
  const data = new Uint8ClampedArray(ink.length);
  const colours = palette.map(rgba);
  for (let y = 0; y < height; y++) {
    const part = (x: number) => (x >= 8 && x < 56 && y >= 8 && y < 40 ? 1 + Math.floor((x - 8) / 16) : 0);
    for (let x = 0; x < width; x++) {
      const p = 4 * at(x, y);
      if (part(x)) ink.set([112 + x, 97, 65 + y, 255], p);
      data.set(colours[part(x - shift)], p);
    }
  }
  return { map: { width, height, data, colorSpace: 'srgb' as const }, ink };
}

test('a closed facial mark sharing the hair colour stays on the face without absorbing real accessories', () => {
  const w = 36,
    h = 24,
    labels = new Uint8Array(w * h);
  const roles = ['body', 'face', 'hair', 'fixed'] as const;
  const parts = roles.map((role, i) => ({ role, label: role, region: i + 1, overlap: 0 }));
  const at = (x: number, y: number) => x + y * w;
  for (let y = 1; y < h - 1; y++)
    for (let x = 2; x < w - 2; x++) labels[at(x, y)] = y < 4 ? 3 : y < 21 ? 2 : 1;
  for (let x = 11; x <= 16; x++) labels[at(x, 11)] = 3;
  for (let x = 8; x <= 12; x++) labels[at(x, 4 + x - 8)] = 3;
  labels[at(25, 15)] = 4;
  labels[at(15, 15)] = 0;
  labels[at(16, 15)] = 3;
  const expected = labels.slice();
  for (let x = 11; x <= 16; x++) expected[at(x, 11)] = 2;
  faceDetails(labels, w, parts);
  assert.deepEqual(labels, expected);
});

test('matching paper inside an arm opens only where the colour map also shows empty space', () => {
  const { map, ink } = strips();
  const paper = [233, 207, 195, 255];
  const paint = ink.slice();
  for (let p = 0; p < width * height; p++) if (!paint[p * 4 + 3]) paint.set(paper, p * 4);
  for (let y = 16; y <= 25; y++)
    for (let x = 13; x < 20; x++) {
      // A genuine hole, then pale material of the same colour, then a dark buckle
      // that the guide mistook for a hole. Only the first should be removed.
      paint.set(paper, 4 * at(x, y));
      map.data.set(rgba(black), 4 * at(x, y));
      paint.set(paper, 4 * at(x + 16, y));
      map.data.set(rgba(black), 4 * at(x + 32, y));
    }
  const source = { width, height, data: paint };
  const edge = subjectPixels(source)!;
  assert.equal(edge[4 * at(16, 20) + 3], 255);
  const result = resolveMap(map, edge, source);
  assert.equal(result.labels[at(16, 20)], 0);
  assert.equal(result.ink[4 * at(16, 20) + 3], 0);
  for (const x of [32, 48]) {
    const start = 4 * at(x, 20);
    assert.ok(result.labels[at(x, 20)]);
    assert.deepEqual(result.ink.slice(start, start + 4), paint.slice(start, start + 4));
  }
  assert.equal(paint[4 * at(16, 20) + 3], 255);
});

test('a gradual paper variation is measured outside the guide, while a wrong guide still fails', () => {
  const { map, ink } = strips();
  const data = ink.slice();
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      if (!data[4 * at(x, y) + 3])
        data.set([190 + Math.floor(x / 5), 204 + Math.floor(y / 5), 170 + ((x + y) % 12), 255], 4 * at(x, y));
    }
  const original = { width, height, data };
  const resolved = resolveMap(map, data, original);
  assert.equal(resolved.boxes.length, 3);
  assert.equal(resolved.missed, 0);
  assert.equal(resolved.labels[at(69, 14)], 0);
  assert.deepEqual(
    resolved.ink.slice(at(16, 19) * 4, at(17, 19) * 4),
    ink.slice(at(16, 19) * 4, at(17, 19) * 4),
  );
  const shifted = strips([black, red, green, blue], 14);
  assert.throws(() => resolveMap(shifted.map, data, original), /轮廓/);
});

test('a cropped figure with shaded corners is admitted only with a matching silhouette', () => {
  const { map, ink } = strips();
  const data = ink.slice();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (y >= 40 && x >= 8 && x < 56) {
        data.set(ink.slice(4 * at(x, 39), 4 * at(x, 39) + 4), 4 * at(x, y));
        map.data.copyWithin(4 * at(x, y), 4 * at(x, 39), 4 * at(x, 39) + 4);
      } else if (!ink[4 * at(x, y) + 3]) {
        const shadow = x === 0 || x === width - 1 ? (y === 0 || y === height - 1 ? 7 : 0) : 0;
        data.set([206 - shadow, 196 - shadow, 180 - shadow, 255], 4 * at(x, y));
      }
    }
  }
  const art = { width, height, data };
  const recovered = resolveMap(map, data, art);
  assert.equal(recovered.overlap, 1);
  assert.deepEqual(
    recovered.boxes.map((b) => b.visible),
    [640, 640, 640],
  );
  assert.throws(() => resolveMap(strips(undefined, 16).map, data, art), /背景|轮廓/);
});

test('a unique diagonal stroke retains its own pigment and translucent edge without moving other labels', () => {
  const { map, ink } = strips();
  const pixels = [255, 200, 145, 128].map((alpha, i) => [at(56 + i, 7 - i), alpha]);
  pixels.push([at(60, 4), 71], [at(61, 4), 1]);
  const before = mapLabels(map, ink, black, [red, green, blue]).labels;
  for (const [i, alpha] of pixels) ink.set([31, 78, 117, alpha], i * 4);
  const original = ink.slice();
  const claimed = mapLabels(map, ink, black, [red, green, blue]);
  for (const [i] of pixels) before[i] = 3;
  assert.deepEqual(claimed.labels, before);
  assert.deepEqual(claimed.ink, original);
  map.data.set(rgba(red), 4 * at(57, 6));
  const conflict = mapLabels(map, ink, black, [red, green, blue]);
  assert.ok(pixels.every(([i]) => !conflict.labels[i]));
});

test('a soft bridge, competing corners and a broad orphan cannot take ownership', () => {
  const { map, ink } = strips();
  const paint = (x: number, y: number, a: number) => ink.set([31, 78, 117, a], 4 * at(x, y));
  const labels = () => mapLabels(map, ink, black, [red, green, blue]).labels;
  paint(24, 8, 0);
  paint(24, 7, 255); // Touching both the red and green interiors diagonally.
  assert.equal(labels()[at(24, 7)], 0);
  paint(25, 8, 0);
  paint(26, 8, 0);
  paint(26, 7, 255);
  paint(25, 7, 71);
  for (let y = 5; y < 8; y++) for (let x = 56; x < 59; x++) paint(x, y, 255);
  for (let x = 56; x < 64; x++) paint(x, 22, 127);
  paint(64, 22, 255);
  const result = labels();
  assert.deepEqual(Array.from(result.slice(at(24, 7), at(27, 7))), [1, 0, 2]);
  assert.equal(result[at(56, 7)], 0);
  assert.equal(result[at(64, 22)], 0);
});

test('the plan needs a face and body and provides distinct labels even at the maximum size', () => {
  const parts = Array.from({ length: 16 }, (_, i) => ({
    label: 'part ' + i,
    role: i === 0 ? 'body' : i === 1 ? 'face' : 'arm',
    overlap: i === 0 ? 100 : 0,
  }));
  const brief = maskBrief(planSchema.parse(parts));
  const codes = brief.match(/#[0-9A-F]{6}/g)!;
  assert.equal(new Set(codes).size, 17);
  assert.equal(codes[0], '#000000');
  const lines = brief.split('\n').filter((line) => line.startsWith('#'));
  assert.equal(lines.length, parts.length);
  for (const [i, part] of parts.entries()) {
    assert.ok(
      lines[i].startsWith(codes[i + 1]) && lines[i].includes(part.role) && lines[i].endsWith(part.label),
    );
  }
  // The colours also have to survive the quantisation used on return.
  const { map, ink } = strips();
  for (let n = 0; n < parts.length; n++) {
    const colour = rgba(codes[n + 1].slice(1));
    const x = 8 + (n % 4) * 12,
      y = 8 + Math.floor(n / 4) * 8;
    for (let v = y; v < y + 8; v++) for (let u = x; u < x + 12; u++) map.data.set(colour, 4 * at(u, v));
  }
  const { regions, boxes } = resolveMap(map, ink);
  assert.deepEqual(new Set(regions.map((r) => '#' + r.hex)), new Set(codes.slice(1)));
  assert.ok(boxes.every((b) => b.visible === 96));
  const [body, face, arm] = parts;
  for (const invalid of [
    [body, face],
    [...parts, arm],
    [arm, face, arm],
    [body, arm, arm],
    [body, face, face],
    [body, face, { ...arm, label: '  ' }],
    [body, face, { ...arm, role: 'background' }],
    ...[-1, 0.5, 101].map((overlap) => [body, face, { ...arm, overlap }]),
  ])
    assert.equal(planSchema.safeParse(invalid).success, false);
});

test('a swapped background and black foreground follow the painting, including reordered assignments', () => {
  const { map, ink } = strips([red, black, green, blue]);
  const original = ink.slice(),
    returned = map.data.slice();
  const { background, regions } = readPalette(map, ink);
  assert.equal(background, red);
  assert.deepEqual(new Set(regions.map((r) => r.hex)), new Set([black, green, blue]));
  const keys = [blue, black, green];
  const { labels, boxes, overlap, missed } = mapLabels(map, ink, background, keys);
  assert.equal(overlap, 1);
  assert.equal(missed, 0);
  assert.deepEqual(
    boxes,
    [40, 8, 24].map((left) => ({
      left,
      right: left + 16,
      top: 8,
      bottom: 40,
      visible: 512,
    })),
  );
  for (let i = 0; i < labels.length; i++) {
    const x = i % width;
    assert.equal(labels[i], !ink[i * 4 + 3] ? 0 : x < 24 ? 2 : x < 40 ? 3 : 1);
  }
  assert.deepEqual(ink, original);
  assert.deepEqual(map.data, returned);
});

test('a blend matching a distant third part does not seed an island along a shared edge', () => {
  const olive = '808000';
  const { map, ink } = strips([black, red, green, olive]);
  const mixture = [128, 127, 0, 255];
  for (let y = 8; y < 40; y++) {
    for (const x of [23, 24]) map.data.set(mixture, at(x, y) * 4);
  }
  map.data.set(mixture, at(15, 20) * 4);
  ink.set([99, 94, 75, 60], at(7, 20) * 4);
  const { labels, boxes } = mapLabels(map, ink, black, [red, green, olive]);
  assert.equal(labels[at(7, 20)], 1);
  assert.equal(labels[at(15, 20)], 1);
  for (let y = 8; y < 40; y++) {
    assert.equal(labels[at(23, y)], 1);
    assert.equal(labels[at(24, y)], 2);
  }
  assert.deepEqual(
    boxes.map((b) => b.visible),
    [512, 512, 512],
  );
});

test('a continuous colour ramp is not a new part but a small flat label survives', () => {
  const { map, ink } = strips();
  for (let y = 11; y < 32; y++)
    for (let x = 22; x <= 26; x++) {
      const value = 82 + (x - 22) * 10;
      map.data.set([value, 255 - value, 0, 255], at(x, y) * 4);
    }
  const before = readPalette(map, ink);
  assert.deepEqual(new Set(before.regions.map((v) => v.hex)), new Set([red, green, blue]));
  for (let y = 14; y < 17; y++) for (let x = 12; x < 15; x++) map.data.set([255, 255, 0, 255], at(x, y) * 4);
  const next = readPalette(map, ink);
  assert.ok(next.regions.some((c) => c.hex === 'FFFF00'));
});

test('only usable regions are offered for assignment, including a plate with a transparent pinhole', () => {
  const { map, ink } = strips(['FFFFFF', red, green, blue]);
  for (let y = 14; y < 18; y++)
    for (let x = 13; x < 17; x++) {
      const p = at(x, y) * 4;
      map.data.fill(0, p, p + 4);
    }
  const { regions, boxes, labels } = resolveMap(map, ink);
  assert.deepEqual(new Set(regions.map((r) => r.hex)), new Set([red, green, blue]));
  assert.deepEqual(
    boxes.map((b) => b.visible),
    [512, 512, 512],
  );
  assert.equal(regions[labels[at(15, 15)] - 1].hex, red);
});

test('each printed number falls inside its own region, even around a cutout', () => {
  const { map, ink } = strips();
  // Surround two inner parts with one continuous rectangular frame.
  for (let y = 8; y < 40; y++)
    for (let x = 8; x < 56; x++) {
      const frame = x < 14 || x >= 50 || y < 14 || y >= 34;
      map.data.set(rgba(frame ? red : x < 32 ? green : blue), at(x, y) * 4);
    }
  const layout = resolveMap(map, ink);
  const printed = new Map<number, number>();
  const image = {
    getContext: () => ({
      beginPath() {},
      arc() {},
      fill() {},
      stroke() {},
      fillText(text: string, x: number, y: number) {
        printed.set(Number(text), at(x, y));
      },
    }),
  } as unknown as HTMLCanvasElement;
  const { indices } = numberedMap({ image, map, original: { ...map, data: ink }, crop: false, ...layout });
  assert.equal(printed.size, 3);
  for (const { region, colour } of indices) {
    const p = printed.get(region)!;
    assert.equal(layout.labels[p], region);
    assert.deepEqual([...map.data.slice(4 * p, 4 * p + 4)], rgba(colour));
  }
  assert.deepEqual(indices.find((r) => r.colour === red)?.xywh, [8, 8, 48, 32]);
});

const threeParts: PartChoice[] = [
  { label: 'face', role: 'face', region: 1, overlap: 0 },
  { label: 'body', role: 'body', region: 2, overlap: 0 },
  { label: 'arm', role: 'arm', region: 3, overlap: 0 },
];

test('explicit groups preserve the chosen owner, independent foreground, original ink and D numbering', () => {
  const { map, ink } = strips();
  for (const [x, y, colour, size] of [
    [12, 12, 'FFFF00', 5],
    [12, 22, 'FF00FF', 5],
    [12, 32, '00FFFF', 5],
    [28, 12, 'FFFF00', 8],
    [44, 12, 'FF8000', 5],
  ] as const)
    for (let v = y; v < y + size; v++)
      for (let u = x; u < x + size; u++) map.data.set(rgba(colour), 4 * at(u, v));
  const detached = at(68, 24);
  ink.set([100, 110, 120, 157], 4 * detached);
  const plate = resolveMap(map, ink);
  const before = plate.labels.slice();
  const id = (x: number, y: number) => before[at(x, y)];
  const face = id(19, 12),
    coat = id(32, 28),
    arm = id(52, 28),
    stripe = id(13, 13),
    eye = id(13, 23),
    prop = id(13, 33),
    cuff = id(45, 13);
  assert.equal(plate.regions.length, 7);
  const plan: PartChoice[] = [
    { ...threeParts[1], region: coat, additionalRegions: [stripe] },
    { ...threeParts[2], region: arm, additionalRegions: [cuff] },
    { ...threeParts[0], region: eye, additionalRegions: [face] },
    { label: 'prop', role: 'fixed', region: prop, overlap: 0 },
    { label: 'pin', role: 'features', detachedIds: [1], overlap: 0 },
  ];
  const cut = assignInk(width, plate, plan);
  assert.deepEqual(
    cut.parts.map((p) => p.region),
    [coat, arm, eye, prop, 8],
  );
  assert.deepEqual(
    cut.parts.map((p) => cut.order[p.region]),
    [1, 2, 3, 4, 5],
  );
  assert.equal(cut.labels[detached], 8);
  assert.equal(cut.labels[at(13, 13)], coat);
  assert.equal(cut.labels[at(29, 13)], coat);
  assert.equal(cut.labels[at(45, 13)], arm);
  assert.equal(cut.labels[at(13, 33)], prop);
  assert.equal(cut.labels[at(19, 12)], eye);
  assert.equal(cut.boxes[eye - 1].left, 8);
  assert.equal(cut.boxes[coat - 1].left, 12);
  assert.equal(cut.boxes[coat - 1].visible, plate.boxes[coat - 1].visible + plate.boxes[stripe - 1].visible);
  assert.deepEqual(plate.labels, before);
  assert.deepEqual(cut.ink, ink);
  // Reversing the primary must not move a small island inside the face onto it.
  plan[0] = { ...plan[0], region: stripe, additionalRegions: [coat], detachedIds: [1] };
  const again = assignInk(width, plate, plan.slice(0, 4));
  assert.equal(again.labels[at(13, 13)], stripe);
  assert.equal(again.labels[at(32, 28)], stripe);
  assert.equal(again.labels[detached], stripe);
  assert.equal(again.boxes[stripe - 1].right, 69);
  assert.deepEqual(plate.labels, before);
  const bundled = assignInk(width, plate, [
    { ...plan[0], additionalRegions: [coat, cuff] },
    { ...plan[1], additionalRegions: undefined },
    ...plan.slice(2, 4),
  ]);
  assert.equal(bundled.labels[at(45, 13)], stripe);
  assert.equal(bundled.labels[at(52, 28)], arm);
  assert.equal(bundled.labels[at(13, 33)], prop);
});

test('a group cannot reuse, invent or omit a colour, attach colours to D alone or collapse the rig', () => {
  const { map, ink } = strips();
  const plate = resolveMap(map, ink);
  const [face, body, arm] = threeParts;
  for (const additionalRegions of [[], [1], [2, 2], [4], [0], [2.5]])
    assert.throws(() => assignInk(width, plate, [{ ...face, additionalRegions }, body, arm]));
  assert.throws(() => assignInk(width, plate, [{ ...face, additionalRegions: [3] }, body]));
  assert.throws(() => assignInk(width, plate, [face, body, { ...arm, role: 'face' }]));
  assert.throws(() => assignInk(width, plate, [face, { ...body, role: 'hair' }, arm]));
  ink.set([11, 22, 33, 255], 4 * at(68, 24));
  const withD = resolveMap(map, ink);
  const loose = { ...arm, region: undefined, detachedIds: [1] };
  assert.throws(() => assignInk(width, withD, [face, body, { ...loose, additionalRegions: [3] }]));
  assert.throws(() => assignInk(width, withD, [face, body, loose]));
  assert.throws(() => assignInk(width, withD, [{ ...face, additionalRegions: [2] }, body, loose]));
});

test('a two-part result, a shifted outline or an undecided independent piece cannot enter assembly', () => {
  const merged = strips([black, red, green, green]);
  const shifted = strips(undefined, 12);
  const detached = strips();
  for (let y = 20; y < 25; y++)
    for (let x = 64; x < 69; x++) {
      detached.ink.set([80, 90, 100, 255], at(x, y) * 4);
    }
  assert.throws(() => resolveMap(merged.map, merged.ink));
  assert.throws(() => resolveMap(shifted.map, shifted.ink), /轮廓/);
  assert.throws(() => assignInk(width, resolveMap(detached.map, detached.ink), threeParts), /独立部件/);
  // A trace of translucent paint must not carry a label back into an
  // unassigned opaque island, even though the overall silhouette matches.
  for (let x = 56; x < 64; x++) detached.ink.set([80, 90, 100, 1], at(x, 22) * 4);
  assert.throws(() => assignInk(width, resolveMap(detached.map, detached.ink), threeParts), /独立部件/);
  for (let y = 20; y < 25; y++)
    for (let x = 64; x < 69; x++) {
      detached.map.data.set(rgba(blue), at(x, y) * 4);
    }
  const { regions, labels } = resolveMap(detached.map, detached.ink);
  assert.equal(regions[labels[at(66, 22)] - 1].hex, blue);
  assert.equal(labels[at(61, 21)], 0);
  assert.equal(labels[at(56, 22)], labels[at(55, 22)]);
});

test('a single detached pixel needs a decision, even below the old area cutoff', () => {
  for (const alpha of [1, 120, 255]) {
    const { map, ink } = strips(),
      k = at(68, 24);
    ink.set([32, 44, 129, alpha], 4 * k);
    const copy = ink.slice(),
      p = resolveMap(map, ink);
    assert.deepEqual(
      p.detached.items.map((o) => o.xywh),
      [[68, 24, 1, 1]],
    );
    assert.throws(() => assignInk(width, p, threeParts), /独立部件/);
    const extra: PartChoice = { label: '额饰', role: 'features', overlap: 0, detachedIds: [1] };
    const layer = assignInk(width, p, [extra, ...threeParts]);
    assert.equal(layer.labels[k], 4);
    assert.equal(layer.parts[0].region, 4);
    assert.deepEqual(layer.order, [0, 2, 3, 4, 1]);
    assert.deepEqual(layer.ink, copy);
    const together = assignInk(
      width,
      p,
      threeParts.map((q) => (q.region === 1 ? { ...q, detachedIds: [1] } : q)),
    );
    assert.equal(together.labels[k], 1);
    assert.equal(together.boxes[0].right, 69);
    assert.throws(() => assignInk(width, p, [extra, ...threeParts], [1]), /一次/);
    const scenery = assignInk(width, p, threeParts, [1]);
    assert.equal(scenery.ink[4 * k + 3], 0);
    assert.deepEqual(ink, copy);
  }
});

test('a decoded map with a different aspect ratio is rejected before resampling', async (t) => {
  const { ink } = strips();
  const source = {
    width,
    height,
    getContext: () => ({ getImageData: () => ({ width, height, data: ink }) }),
  } as unknown as HTMLCanvasElement;
  // Stub only the browser decoder and its scratch canvas. No resampling
  // or mask data is necessary to reject this square image.
  const decoded = class {
    naturalWidth = 64;
    naturalHeight = 64;
    async decode() {}
  };
  const document = { createElement: () => ({ getContext: () => ({ drawImage() {} }) }) };
  for (const [key, value] of Object.entries({ Image: decoded, document })) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  await assert.rejects(
    readMap(source, new Uint8Array()),
    (error) => error instanceof MapIssue && /画幅/.test(error.message),
  );
  const error = new Error('unexpected decoder failure');
  decoded.prototype.decode = async () => {
    throw error;
  };
  await assert.rejects(readMap(source, new Uint8Array()), (e) => e === error);
});
