import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectUnderlap, completeUnderlap } from '../../src/rig/agent/underlap';
import { defaultMotion, skeleton, structure, triangulate, type Page, type Role } from '../../src/rig/rig';
import { edit, start } from '../../src/rig/document';
import { paintedTriangles } from '../../src/rig/seam';
import type { Figure } from '../../src/rig/stage';

type Paint = (x: number, y: number) => number;
function illustration(scale = 1, variant = 'normal') {
  const page: Page = { w: 130 * scale, h: 158 * scale, layers: [], warnings: [] };
  const roles: Role[] = [];
  function add(role: Role, x: number, y: number, width: number, height: number, alpha: Paint = () => 255) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++)
      for (let col = 0; col < width; col++) {
        data.set([40 + col, 80 + row, 125, alpha(col, row)], 4 * (row * width + col));
      }
    const texture = {
      width,
      height,
      getContext: () => ({ getImageData: () => ({ width, height, data: data.slice() }) }),
    } as unknown as HTMLCanvasElement;
    const index = roles.length;
    roles.push(role);
    const layer = {
      id: 'p' + index,
      name: 'part-' + index,
      x: x * scale,
      y: y * scale,
      w: width * scale,
      h: height * scale,
      texture,
    };
    page.layers.push(layer);
    return layer;
  }
  const torso = variant === 'torso';
  const face = add(torso ? 'body' : 'face', 23, 17, 80, 80, (x, y) => {
    if (x === 13 && y === 25) return 71; // a translucent authored eyelid stroke
    if (x >= 10 && x < 26 && y >= 24 && y < 32) return 0;
    if (x >= 32 && x < 48 && y >= 56 && y < 60) return 0;
    if ((x === 15 && y < 24 && variant === 'notch') || (x === 5 && y === 8)) return 0;
    return 255;
  });
  add(torso ? 'arm' : 'eye', 33, 41, 16, 8, (x) => (variant === 'transparent' && x < 8 ? 0 : 255));
  if (!torso) add('blink', 33, 47, 16, 1, (x) => (variant === 'transparent' && x < 8 ? 0 : 255));
  add('lips', 55, 73, 16, 4);
  if (variant === 'hidden') add('fixed', 33, 41, 16, 8);
  const motion = {
    ...defaultMotion,
    turn: 0,
    gaze: 0,
    arm: torso ? 1 : 0,
    drag: 0,
    mouth: variant === 'normal' ? 0.7 : 0,
    blink: variant === 'static' ? 0 : 1,
  };
  const control = structure(page, [], {
    bindings: new Map(page.layers.map((l, i) => [l.id, { role: roles[i] }])),
    motion,
  });
  const { bind } = skeleton(page, control);
  const parts = page.layers.map((layer) => {
    const { texture: map } = layer;
    const image = map.getContext('2d')!.getImageData(0, 0, map.width, map.height);
    const all = triangulate(layer, image.data, map.width, map.height);
    return { layer, joint: bind(layer), map, mesh: { ...all, triangles: paintedTriangles(all, image) } };
  });
  if (variant === 'behind') parts.push(parts.shift()!);
  const figure: Figure = {
    page,
    structure: control,
    parts,
    basis: { motion, layers: [] },
    issues: [],
    changed: 0,
    missedMasks: new Map(),
  };
  return { figure, face };
}

test('inspection follows the actual eye and mouth opening at different document scales', () => {
  for (const scale of [0.5, 1, 3]) {
    const { figure } = illustration(scale);
    const [gap] = inspectUnderlap(figure);
    assert.equal(gap.base, 'p0');
    assert.deepEqual(gap.covers, ['p1', 'p3']);
    assert.equal(gap.pixels, 16 * 8 - 1 + 16 * 4);
    assert.ok(gap.ms >= 565 && gap.ms <= 775);
    assert.deepEqual(
      gap.bounds,
      [33, 41, 38, 36].map((x) => x * scale),
    );
  }
});

test('inspect respects real alpha, stationary paint, upper occlusion, draw order and open contours', () => {
  for (const variant of ['static', 'hidden', 'notch', 'behind']) {
    assert.deepEqual(inspectUnderlap(illustration(1, variant).figure), [], variant);
  }
  const [gap] = inspectUnderlap(illustration(1, 'transparent').figure);
  assert.equal(gap.pixels, 8 * 8);
  assert.deepEqual(gap.bounds, [41, 41, 8, 8]);
});

test('a moving arm must cover the torso cutout at rest before it is a repair target', () => {
  const { figure } = illustration(2, 'torso');
  const [gap] = inspectUnderlap(figure);
  assert.deepEqual(gap.covers, ['p1']);
  assert.ok(gap.ms > 0);
  assert.equal(gap.pixels, 127);
});

test('only the chosen opening receives local pigment; original pixels, another gap, skin edge and history survive', async (t) => {
  const { figure, face } = illustration();
  const prior = face.texture.getContext('2d')!.getImageData(0, 0, 80, 80).data;
  // Node has no DOM. Capture the pixel buffer before the browser's PNG
  // encoder, which is independently exercised with real layered projects.
  let painted: Uint8ClampedArray | undefined;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => ({
        getContext: () => ({
          putImageData: (image: ImageData) => {
            painted = image.data.slice();
          },
        }),
        toDataURL: () => 'data:image/png;base64,' + btoa('local canvas boundary'),
      }),
    },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const patch = await completeUnderlap(figure, 'p0', ['p1']);
  assert.ok(painted && patch.kind === 'redraw');
  assert.equal(patch.layer, face.id);
  assert.equal(patch.keepShade, true);
  assert.deepEqual(patch.settings, figure.structure.bindings.get(face.id));
  assert.deepEqual(patch.bounds, [face.x, face.y, face.w, face.h]);
  let changes = 0;
  for (let i = 0; i < prior.length; i += 4) {
    const x = (i / 4) % 80,
      y = Math.floor(i / 320);
    if (prior[i + 3] === 0 && x >= 10 && x < 26 && y >= 24 && y < 32) {
      assert.deepEqual([...painted.subarray(i, i + 4)], [40 + x, 80 + y, 125, 255]);
      changes++;
    } else assert.deepEqual(painted.subarray(i, i + 4), prior.subarray(i, i + 4));
  }
  assert.equal(changes, 127);
  assert.deepEqual(face.texture.getContext('2d')!.getImageData(0, 0, 80, 80).data, prior);
  const { doc } = await start(Uint8Array.of(1), 'example', 'svg');
  const next = edit(doc, patch);
  assert.deepEqual(edit(next, 'undo').past, doc.past);
  assert.deepEqual(edit(edit(next, 'undo'), 'redo').past, next.past);
});

test('stale targets, mixed invalid sets and unrelated surfaces are refused', async () => {
  const { figure } = illustration();
  for (const covers of [[], ['p1', 'p1'], ['p1', 'p99'], ['p0'], ['p2']]) {
    await assert.rejects(completeUnderlap(figure, 'p0', covers), /遮挡/);
  }
  await assert.rejects(completeUnderlap(figure, 'p1', ['p0']), /遮挡/);
});
