import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, matchBasis, pack, start, unpack } from '../../src/rig/document';
import { defaultMotion, poseMesh, sample, structure, type Edit, type Page } from '../../src/rig/rig';
import { rasterize } from '../../src/rig/seam';
import { canFollowTurn, turnSleeves } from '../../src/rig/sleeve';
import { draftSwing } from '../../src/rig/agent/frames';
import { buildFigure, exportGLB, type Figure } from '../../src/rig/stage';

function portrait(mirror = false, narrow = false) {
  const page: Page = { w: 400, h: 500, layers: [], warnings: [] };
  const add = (name: string, x: number, y: number, w: number, h: number) => {
    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    if (name === 'sleeve') {
      for (let v = 0; v < h; v++) for (let u = 0; u < w; u++) {
        const margin = narrow ? w - 2 : Math.round(17 + 8 * Math.sin(v / 38));
        if ((mirror ? w - 1 - u : u) < margin) data[4 * (v * w + u) + 3] = 0;
      }
    }
    const texture = {
      width: w, height: h,
      getContext: () => ({ getImageData: () => ({ width: w, height: h, data }) }),
    } as unknown as HTMLCanvasElement;
    page.layers.push({ id: 'p' + page.layers.length, name, x: mirror ? page.w - x - w : x, y, w, h, texture });
  };
  add('face', 127, 10, 146, 125);
  add('shirt', 92, 110, 205, 311);
  add('sleeve', 256, 130, 103, 310);
  add('hand', 295, 404, 64, 87);
  add('sleeve', 44, 128, 104, 302);
  return page;
}
const motion = { ...defaultMotion, arm: 0, turn: 0.5 };
const local = (sleeveFollow: number, swayDelayMs?: number): Edit => ({
  kind: 'bind', layer: 'p2', settings: { role: 'sleeve', sleeveFollow, swayDelayMs },
});
function read(page: Page, edits: Edit[]) {
  return buildFigure(page, structure(page, [{ kind: 'motion', motion }, ...edits]));
}
function at(f: Figure, ms: number, i = 2) {
  const p = f.parts[i];
  return poseMesh(p.mesh, p.layer, p.joint, sample(f.structure.motion, ms), 0);
}

test('turning with still hands engages only loose fabric and preserves the full painted inside edge', () => {
  for (const mirror of [false, true]) {
    const page = portrait(mirror);
    const before = read(page, []), after = read(page, [local(1)]), delayed = read(page, [local(1, 180)]);
    assert.ok(canFollowTurn(before, 'p2'));
    assert.ok(!canFollowTurn(before, 'p3'));
    const { map, mesh } = after.parts[2];
    const image = map.getContext('2d')!.getImageData(0, 0, map.width, map.height);
    const edge = (xy: Float32Array) => {
      const line = new Int32Array(page.h).fill(page.w);
      rasterize({ xy, mesh, image }, { x: 0, y: 0, ...page }, page.w, page.h, (i) => {
        const y = Math.floor(i / page.w), x = i % page.w;
        line[y] = Math.min(line[y], mirror ? page.w - x : x);
      });
      return line;
    };
    for (const ms of [0, 562, 742, 1250, 2240, 3200]) {
      const a = at(before, ms), b = at(after, ms);
      for (const i of [0, 1, 3, 4]) assert.deepEqual(at(after, ms, i), at(before, ms, i));
      assert.deepEqual(edge(b), edge(a));
      if (!ms || ms === 3200) assert.deepEqual(a, b);
      for (let i = 0; i < a.length; i += 2)
        if (mesh.rest[i + 1] >= 404 || mesh.rest[i + 1] === 130) assert.equal(b[i], a[i]);
    }
    const lag = (f: Figure, t: number) => {
      const from = at(before, t);
      return Math.max(...at(f, t).map((v, i) => from[i] - v));
    };
    assert.ok(lag(after, 562) > 2);
    assert.ok(Math.abs(lag(delayed, 742) - lag(after, 562)) < 0.001);
    assert.ok(lag(delayed, 562) < lag(after, 562));
  }
});

test('a common turn adjustment preserves separate timings and yields to authored differences', () => {
  const page = portrait();
  const start: Edit[] = [local(0, 150)];
  const control = turnSleeves(read(page, start))!;
  assert.deepEqual(control.ids, ['p2', 'p4']);
  const change: Edit = { kind: 'group', changes: control.change(0.75) };
  const next = read(page, [...start, change]);
  assert.equal(turnSleeves(next)?.strength, 0.75);
  assert.equal(next.structure.bindings.get('p2')?.swayDelayMs, 150);
  assert.equal(next.structure.bindings.get('p4')?.swayDelayMs, undefined);
  assert.equal(turnSleeves(read(page, [change, local(0.4)])), undefined);
  assert.equal(turnSleeves(read(page, [{ kind: 'motion', motion: { ...motion, arm: 1 } }])), undefined);
  assert.equal(turnSleeves(read(page, [{ kind: 'motion', motion: { ...motion, drag: 0 } }])), undefined);
  const cleared = read(page, [...start, change, ...turnSleeves(next)!.change(0)]);
  assert.equal(cleared.structure.bindings.get('p2')?.sleeveFollow, undefined);
  assert.deepEqual(at(cleared, 700), at(read(page, start), 700));
});

test('the director sees free sleeve movement separately from a moving torso before delivery', () => {
  for (const mirror of [false, true]) {
    const page = portrait(mirror);
    const high = { ...motion, clothFlow: 1.5 };
    const turn: Edit = { kind: 'motion', motion: high };
    const still = read(page, [turn]);
    assert.notDeepEqual(at(still, 0), at(still, 700));
    assert.deepEqual(draftSwing(still).map(p => p.peakPx), [0, 0]);
    const moving = read(page, [turn, local(0.8, 150)]);
    const [swing, other] = draftSwing(moving);
    assert.equal(swing.id, 'p2');
    assert.equal(other.peakPx, 0);
    assert.ok(swing.peakPx > 2);
    const a = at(still, swing.peakMs), b = at(moving, swing.peakMs);
    const actual = Math.max(...moving.parts[2].mesh.triangles.map(i =>
      Math.hypot(b[2 * i] - a[2 * i], b[2 * i + 1] - a[2 * i + 1])));
    assert.ok(Math.abs(actual - swing.peakPx) < 0.001);
    const quiet = read(page, [local(0.8, 150), { kind: 'motion', motion: { ...high, drag: 0 } }]);
    assert.deepEqual(draftSwing(quiet).map(p => p.peakPx), [0, 0]);
  }
});

test('sleeve edits round-trip independently, including undo and disabled drives', async () => {
  const page = portrait();
  const source = read(page, []), work = await start(Uint8Array.of(9, 3), '衣袖', 'psd');
  const doc = edit(work.doc, local(0.75));
  const stored = await unpack(pack({ ...work, basis: source.basis, doc }));
  const restored = (history: typeof doc) =>
    buildFigure(page, structure(page, history.past, matchBasis(page, stored.basis)), stored.basis);
  const back = edit(stored.doc, 'undo');
  assert.deepEqual(at(restored(back), 562), at(source, 562));
  assert.deepEqual(at(restored(edit(back, 'redo')), 562), at(read(page, [local(0.75)]), 562));
  assert.deepEqual(at(read(page, [local(0)]), 562), at(source, 562));
  for (const patch of [{ turn: 0 }, { drag: 0 }, { clothFlow: 0 }]) {
    const op: Edit = { kind: 'motion', motion: { ...motion, ...patch } };
    const still = read(page, [local(1), op]);
    assert.ok(!canFollowTurn(still, 'p2'));
    assert.deepEqual(at(still, 562), at(read(page, [op]), 562));
  }
  assert.throws(() => edit(doc, local(1.01)));
  for (const settings of [{ role: 'body' }, { role: 'sleeve', follow: 'p1' }] as const)
    assert.throws(() => edit(doc, { kind: 'bind', layer: 'p2', settings: { ...settings, sleeveFollow: 1 } }));
  const narrow = portrait(false, true);
  assert.ok(!canFollowTurn(read(narrow, []), 'p2'));
  await assert.rejects(exportGLB(read(narrow, [local(1)])), /独立起伏/);
});

test('a requested swing that folds cloth cannot be delivered', async () => {
  const f = read(portrait(), [
    { kind: 'motion', motion: { ...motion, turn: 1, drag: 1, clothFlow: 1.5 } },
    { kind: 'bind', layer: 'p2', settings: { role: 'sleeve', width: 1.5, gain: 1.5, sleeveFollow: 1 } },
  ]);
  await assert.rejects(exportGLB(f), /翻折/);
});

test('turning leaves the boundary of a horizontally cropped sleeve on its original trajectory', () => {
  for (const mirror of [false, true]) {
    const page = portrait(mirror);
    const sleeve = page.layers[2];
    sleeve.x = mirror ? 0 : page.w - sleeve.w;
    const before = read(page, []), after = read(page, [local(1)]);
    const rest = before.parts[2].mesh.rest;
    const a = at(before, 562), b = at(after, 562);
    assert.notDeepEqual(b, a);
    for (let i = 0; i < a.length; i += 2)
      if (rest[i] === (mirror ? 0 : page.w)) assert.equal(b[i], a[i]);
  }
});
