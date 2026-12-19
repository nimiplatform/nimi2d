import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnimationClip, AnimationMixer, Group, Vector3 } from 'three';
import { breezeSites, canBreeze } from '../../src/rig/breeze';
import { edit, matchBasis, pack, start, unpack } from '../../src/rig/document';
import { folded } from '../../src/rig/crop';
import { bakePart, bakeSurface, buildFigure, type Figure } from '../../src/rig/stage';
import {
  poseMesh,
  sample,
  slot,
  structure,
  type Layer,
  type Page,
  type Breeze,
  type Edit,
} from '../../src/rig/rig';

function layer(
  name: string,
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
  ink = (_x: number, _y: number) => true,
): Layer {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let k = 0; k < w * h; k++) if (ink(k % w, Math.floor(k / w))) d[4 * k + 3] = 255;
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ data: d, width: w, height: h }) }),
  } as unknown as HTMLCanvasElement;
  return { id, name, x, y, w, h, texture };
}
const art: Page = {
  w: 240,
  h: 200,
  warnings: [],
  layers: [
    layer('face', 'p0', 14, 10, 64, 52),
    layer('body', 'p1', 12, 58, 72, 128),
    layer('scarf', 'p2', 55, 80, 152, 50, (_, y) => y < 18 || y > 32),
    layer('arm', 'p3', 10, 95, 20, 75),
  ],
};
const build = (edits: Edit[] = [], page = art) => buildFigure(page, structure(page, edits));
const initial = build();
const sites = breezeSites(initial, 'p2');
const settings = (wind: Partial<Breeze> = {}): Edit => ({
  kind: 'bind',
  layer: 'p2',
  settings: {
    role: 'collar',
    breeze: {
      root: sites[0].root,
      tip: sites[0].tip,
      startMs: 350,
      endMs: 2600,
      direction: 'up',
      strength: 1,
      ...wind,
    },
  },
});
const at = (f: Figure, t: number, id = 'p2') => {
  const p = f.parts.find((q) => q.layer.id === id)!;
  return poseMesh(p.mesh, p.layer, p.joint, sample(f.structure.motion, t), 0);
};

test('only an anchored, visible free stroke moves, then the original motion resumes', async () => {
  assert.equal(sites.length, 2);
  assert.ok(!canBreeze(initial, 'p3'));
  assert.ok(sites.every((s) => s.root.target === 'p1' && s.root.point[0] < 84 && s.tip[0] > 190));
  const op = settings(),
    next = build([op]),
    part = next.parts[2],
    info = part.joint.breezeReview!;
  assert.equal(info.issue, undefined);
  assert.ok(info.travelPx > 1 && info.peakMs > 350 && info.peakMs < 2600);
  const keys = bakePart(part, next.structure.motion);
  for (const t of [350, info.peakMs, 2600]) assert.ok(keys.includes(t));
  for (const t of [0, 350, 2600, 3200]) assert.deepEqual(at(next, t), at(initial, t));
  const top = sites[0].tip[1] < 110;
  for (let t = 0; t <= 3200; t += 20) {
    const xy = at(next, t),
      base = at(initial, t);
    assert.equal(folded(part.mesh, xy), false);
    for (let i = 0; i < xy.length; i += 2)
      if (part.mesh.rest[i] < 84 || part.mesh.rest[i + 1] < 110 !== top)
        assert.deepEqual(xy.slice(i, i + 2), base.slice(i, i + 2));
    for (const id of ['p0', 'p1', 'p3']) assert.deepEqual(at(next, t, id), at(initial, t, id));
  }
  const source = await start(new Uint8Array([2]), 'flow', 'psd');
  const saved = await unpack(pack({ ...source, doc: edit(source.doc, op), basis: initial.basis }));
  const reopen = (edits: Edit[]) =>
    buildFigure(art, structure(art, edits, matchBasis(art, saved.basis)), saved.basis);
  assert.deepEqual(at(reopen(saved.doc.past), info.peakMs), at(next, info.peakMs));
  assert.deepEqual(at(reopen(edit(saved.doc, 'undo').past), info.peakMs), at(initial, info.peakMs));
});

test('a gap or a stale anchor never acquires a different support', () => {
  const bad = build([settings({ root: { target: 'p1', point: [90, 85] } })]);
  assert.ok(bad.parts[2].joint.breezeReview?.issue);
  assert.deepEqual(at(bad, 1300), at(initial, 1300));
  const empty = { ...art, layers: art.layers.map((p) => (p.id === 'p1' ? { ...p, x: 210 } : p)) };
  assert.equal(breezeSites(build([], empty), 'p2').length, 0);
  assert.throws(
    () => build([settings(), { kind: 'bind', layer: 'p3', settings: { role: 'fixed', follow: 'p2' } }]),
    /轻风/,
  );
  for (const x of [{ strength: 0 }, { strength: 1.1 }, { endMs: 100 }, { startMs: -1 }, { endMs: 3201 }]) {
    const op = settings(x);
    assert.ok(op.kind === 'bind' && !slot.safeParse(op.settings).success);
  }
});

test('additional wind keys do not resample the original seam or frames outside the gust', () => {
  const player = (f: Figure) => {
    const { mesh, track } = bakeSurface(f.parts[2], f, 0);
    const group = new Group();
    group.add(mesh);
    const mixer = new AnimationMixer(group);
    mixer.clipAction(new AnimationClip('wind', 3.2, [track])).play();
    return (t: number) => {
      mixer.setTime(t / 1000);
      return (v: number) => mesh.getVertexPosition(v, new Vector3()).multiplyScalar(art.h / 2);
    };
  };
  const before = player(initial),
    after = player(build([settings()]));
  const { rest } = initial.parts[2].mesh;
  for (let t = 0; t <= 3200; t += 10) {
    const a = before(t),
      b = after(t);
    for (let i = 0; i < rest.length; i += 2) {
      if (t > 350 && t < 2600 && rest[i] >= 84) continue;
      assert.ok(a(i / 2).distanceTo(b(i / 2)) < 0.001, 'fixed area moved at ' + t);
    }
  }
});

test('reversing or softening a gust preserves its fixed edge and changes the free tip', () => {
  const rise = build([settings()]),
    down = build([settings({ direction: 'down' })]),
    light = build([settings({ strength: 0.5 })]);
  const t = rise.parts[2].joint.breezeReview!.peakMs;
  const before = at(initial, t);
  const change = (f: Figure) =>
    at(f, t)
      .filter((_, i) => i % 2 === 1)
      .map((v, i) => v - before[2 * i + 1]);
  const up = change(rise),
    reverse = change(down),
    half = change(light);
  assert.ok(Math.min(...up) < Math.min(...half) && Math.min(...half) < 0);
  assert.ok(Math.max(...reverse) > 0);
  const covered = { ...art, layers: [...art.layers, layer('foreground', 'p4', 0, 0, 240, 200)] };
  assert.deepEqual(breezeSites(build([], covered), 'p2'), []);
  const tooShort = build([settings({ startMs: 20, endMs: 21 })]);
  assert.ok(tooShort.parts[2].joint.breezeReview?.issue);
  assert.deepEqual(at(tooShort, 21), at(initial, 21));
});
