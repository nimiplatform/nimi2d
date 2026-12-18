import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectSeams, type Overlap, type SeamRisk } from '../../src/rig/agent/seams';
import {
  type Edit,
  type Layer,
  type Page,
  defaultMotion,
  duration,
  poseMesh,
  sample,
  structure,
} from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

function layer(id: string, name: string, x: number, y: number, w: number, h: number): Layer {
  const data = new Uint8ClampedArray(w * h * 4).fill(100 + Number(id.slice(1)));
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ data, width: w, height: h }) }),
  } as unknown as HTMLCanvasElement;
  return { id, name, x, y, w, h, texture };
}

const lift = { ...defaultMotion, arm: 1, turn: 0, drag: 0 };
test('a gap already open at rest is visible in the contact sheet even without an arm', () => {
  const page: Page = {
    w: 200,
    h: 200,
    warnings: [],
    layers: [layer('p0', 'body', 50, 100, 100, 100), layer('p1', 'face', 60, 10, 80, 80)],
  };
  const figure = buildFigure(page, structure(page, []));
  const [gap] = inspectSeams(figure);
  assert.equal(gap.kind, 'gap');
  assert.deepEqual(gap.layers, ['p0', 'p1']);
  assert.equal(gap.ms, 0);
  assert.ok(Math.abs(gap.magnitude - 10) <= 1);
  const [x, y, w, h] = gap.bounds;
  assert.ok(x <= 100 && x + w > 100 && y <= 90 && y + h >= 100);
});

test('a wrist can leave the torso without detaching from the cuff', () => {
  const figure = picture({
    extras: [layer('p3', 'glove', 128, 132, 21, 20)],
    edits: [{ kind: 'bind', layer: 'p3', settings: { role: 'fixed', follow: 'p2' } }],
  });
  const overlaps: Overlap[] = [];
  inspectSeams(figure, overlaps);
  const cuff = overlaps.find((c) => c.layers[0] === 'p2' && c.layers[1] === 'p3');
  assert.ok(cuff && cuff.restPx > 0 && cuff.at1460Px > 0);
  assert.ok(!overlaps.some((c) => c.layers[0] === c.layers[1]));
});
function picture(
  options: {
    armWidth?: number;
    torsoWidth?: number;
    scale?: number;
    motion?: Partial<typeof lift>;
    extras?: Layer[];
    edits?: Edit[];
  } = {},
) {
  const layers = [
    layer('p0', 'face', 80, 0, 40, 40),
    layer('p1', 'body', 40, 34, options.torsoWidth ?? 90, 166),
    layer('p2', 'arm_L', 130, 40, options.armWidth ?? 16, 120),
    ...(options.extras ?? []),
  ];
  const s = options.scale ?? 1;
  const page: Page = {
    w: 240 * s,
    h: 220 * s,
    warnings: [],
    layers: layers.map((l) => ({ ...l, x: l.x * s, y: l.y * s, w: l.w * s, h: l.h * s })),
  };
  return buildFigure(
    page,
    structure(page, [{ kind: 'motion', motion: { ...lift, ...options.motion } }, ...(options.edits ?? [])]),
  );
}

test('the moving seam opens onto paper or underlying paint in artwork coordinates', () => {
  const figure = picture();
  const prior = JSON.stringify(figure.basis);
  const risks = inspectSeams(figure);
  assert.equal(risks.length, 1);
  const [gap] = risks;
  assert.equal(gap.kind, 'gap');
  assert.deepEqual(new Set(gap.layers), new Set(['p1', 'p2']));
  assert.equal(gap.ms, 1460);
  const [x, y, w, h] = gap.bounds;
  assert.ok(x <= 130 && x + w > 140 && y < 120 && y + h > 150);
  assert.ok(gap.magnitude > 5);
  const [large] = inspectSeams(picture({ scale: 4 }));
  assert.ok(Math.abs(large.magnitude / gap.magnitude - 4) < 0.5);
  assert.ok(Math.abs(large.bounds[0] - x * 4) < 8);
  const [slip] = inspectSeams(picture({ torsoWidth: 155 }));
  assert.equal(slip.kind, 'slip');
  assert.deepEqual(new Set(slip.layers), new Set(gap.layers));
  assert.deepEqual(inspectSeams(figure), risks);
  assert.equal(JSON.stringify(figure.basis), prior);
  assert.deepEqual(figure.issues, picture().issues);
  const { mesh, joint, layer } = figure.parts[2];
  const at = (ms: number) => poseMesh(mesh, layer, joint, sample(figure.structure.motion, ms), 0);
  assert.deepEqual(at(duration), at(0));
});

test('only visible flipped triangles are reported, never a hidden limb or still contact', () => {
  const motion = { leftInward: 1 };
  const wide = { armWidth: 100, motion };
  const folded = inspectSeams(picture(wide)).find((entry) => entry.kind === 'fold');
  assert.ok(folded && folded.magnitude > 20);
  assert.deepEqual(folded.layers, ['p2']);
  const cover = layer('p3', 'screen', 0, 0, 240, 220);
  assert.deepEqual(inspectSeams(picture({ ...wide, extras: [cover] })), []);
  assert.deepEqual(inspectSeams(picture({ motion: { arm: 0 } })), []);
});

test('a rigid accessory following the real wrist removes the relative slip without changing the motion', () => {
  const extras = [layer('p3', 'clip', 138, 132, 16, 20)];
  const clip = (r: SeamRisk) => r.layers.includes('p3');
  const free = picture({ extras });
  assert.ok(inspectSeams(free).some(clip));
  const fixed = picture({
    extras,
    edits: [{ kind: 'bind', layer: 'p3', settings: { role: 'fixed', follow: 'p2' } }],
  });
  assert.ok(!inspectSeams(fixed).some(clip));
  assert.deepEqual(free.structure.motion, fixed.structure.motion);
});

test('a busy edge yields a short selection without repeating a contact at every motion sample', () => {
  const extras = Array.from({ length: 8 }, (_, i) => layer('p' + (i + 3), 'pin', 132, 62 + 12 * i, 10, 9));
  const risks = inspectSeams(picture({ extras }));
  assert.equal(risks.length, 5);
  assert.equal(new Set(risks.map((r) => [...r.layers].sort().join('/'))).size, risks.length);
  assert.ok(risks.every((r) => r.ms > 0 && r.ms < duration));
});
