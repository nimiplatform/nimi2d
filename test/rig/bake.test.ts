import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bakePart, finishTextures } from '../../src/rig/stage';
import { parseGLB } from '../../src/glb';
import { poseMesh, sample, skeleton, structure, triangulate, type Layer, type Page } from '../../src/rig/rig';

function layer(name: string, x: number, y: number, w: number, h: number): Layer {
  return { id: name, name, x, y, w, h, texture: {} as HTMLCanvasElement };
}
const page: Page = {
  w: 864,
  h: 1152,
  warnings: [],
  layers: [
    layer('face_base', 225, 100, 410, 380),
    layer('shirt', 271, 460, 322, 341),
    layer('eye_L_sclera', 474, 266, 128, 71),
    layer('eye_L_iris', 504, 276, 49, 50),
    layer('eye_L_closed', 471, 310, 134, 26),
    layer('eye_L_lashes', 471, 264, 132, 75),
    layer('mouth_closed', 393, 394, 84, 16),
    layer('mouth_open', 393, 391, 84, 47),
    layer('sleeve_L', 493, 366, 300, 575),
    layer('back_hair', 180, 60, 470, 855),
  ],
};
const settings = structure(page, []);
for (const [id, slot] of settings.bindings) settings.bindings.set(id, { ...slot, gain: 1.5 });
const rig = skeleton(page, settings);
const parts = page.layers.slice(2).map((layer) => ({
  layer,
  joint: rig.bind(layer),
  mesh: triangulate(layer, new Uint8ClampedArray(4 * layer.w * layer.h).fill(255), layer.w, layer.h),
}));
const clip = { turn: -1, gaze: -1, mouth: 1, blink: 1, blinkMs: 420, arm: 1, drag: 1, leftCorrection: -1 };
function vertices(part: (typeof parts)[number], ms: number, motion = clip) {
  return poseMesh(part.mesh, part.layer, part.joint, sample(motion, ms), motion.leftCorrection);
}
test('hidden eye and mouth layers have zero height while retaining their horizontal footprint', () => {
  for (const [role, ms] of [
    ['white', 860],
    ['lash', 860],
    ['blink', 770],
    ['mouth', 565],
    ['lips', 860],
  ] as const) {
    const part = parts.find((p) => p.joint.role === role)!;
    const xy = vertices(part, ms);
    const xs = xy.filter((_, i) => i % 2 === 0);
    assert.ok(Math.max(...xs) - Math.min(...xs) > 0.5 * part.layer.w, role);
    assert.equal(new Set(xy.filter((_, i) => i % 2 === 1)).size, 1, role);
  }
});
test('LINEAR playback follows each part through long and short holds and limb extremes', () => {
  for (const blinkMs of [40, 420]) {
    const motion = { ...clip, blinkMs };
    for (const part of parts.filter((p) => p.joint.role !== 'iris')) {
      const times = bakePart(part, motion);
      const positions = times.map((time) => vertices(part, time, motion));
      assert.deepEqual(positions[0], positions.at(-1));
      for (const ms of [
        290, 643, 786, 807, 824, 849, 859, 860, 890, 925, 995, 1030, 1151, 1285, 1363, 1475, 1830, 2300, 2614,
      ]) {
        const j = times.findIndex((time) => time >= ms);
        const alpha = (ms - times[j - 1]) / (times[j] - times[j - 1]);
        const a = positions[j - 1],
          b = positions[j],
          actual = vertices(part, ms, motion);
        let error = 0;
        for (let k = 0; k < a.length; k += 2) {
          const dx = a[k] + (b[k] - a[k]) * alpha - actual[k];
          const dy = a[k + 1] + (b[k + 1] - a[k + 1]) * alpha - actual[k + 1];
          error = Math.max(error, Math.hypot(dx, dy));
        }
        assert.ok(error < 0.25, part.layer.name + ' at ' + ms + ' ms differs by ' + error + ' px');
      }
    }
  }
});

test('async texture completion order cannot change the work digest or attach a PNG to the wrong mesh', () => {
  const inks = [
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWNoAgIABRkCCRR+4mwAAAAASUVORK5CYII=',
      'base64',
    ),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAFUlEQVR4AWP8BQQMUMDEgASYGJAAAI8wA+5QWsdlAAAAAElFTkSuQmCC',
      'base64',
    ),
  ];
  const data = Buffer.from([1, 3, 5, 7]);
  const pack = (order: number[]) => {
    const binary = [
      data,
      ...order.map((i) => Buffer.concat([inks[i], Buffer.alloc((4 - (inks[i].length % 4)) % 4)])),
    ];
    const bin = Buffer.concat(binary);
    let offset = 0;
    const doc = {
      asset: { version: '2.0' },
      extensionsUsed: [],
      nodes: [{}],
      buffers: [{ byteLength: bin.length }],
      images: inks.map((_, i) => ({ bufferView: 1 + order.indexOf(i), mimeType: 'image/png' })),
      bufferViews: binary.map((block) => {
        const v = { buffer: 0, byteOffset: offset, byteLength: block.length };
        offset += block.length;
        return v;
      }),
    };
    const json = Buffer.from(JSON.stringify(doc));
    const n = Math.ceil(json.length / 4) * 4;
    const bytes = Buffer.alloc(28 + n + bin.length, 0x20);
    bytes.write('glTF');
    bytes.writeUInt32LE(2, 4);
    bytes.writeUInt32LE(bytes.length, 8);
    bytes.writeUInt32LE(n, 12);
    bytes.write('JSON', 16);
    json.copy(bytes, 20);
    bytes.writeUInt32LE(bin.length, 20 + n);
    bytes.writeUInt32LE(0x004e4942, 24 + n);
    bin.copy(bytes, 28 + n);
    return Uint8Array.from(bytes).buffer;
  };
  const a = Buffer.from(finishTextures(pack([0, 1]))),
    b = Buffer.from(finishTextures(pack([1, 0])));
  assert.deepEqual(a, b);
  const offset = 28 + b.readUInt32LE(12);
  assert.deepEqual(b.subarray(offset, offset + 4), data);
  const doc = parseGLB(b) as {
    images: { bufferView: number }[];
    bufferViews: { byteOffset: number; byteLength: number }[];
  };
  for (const [index, image] of doc.images.entries()) {
    const view = doc.bufferViews[image.bufferView];
    const start = offset + view.byteOffset;
    assert.deepEqual(b.subarray(start, start + view.byteLength), inks[index]);
  }
});
