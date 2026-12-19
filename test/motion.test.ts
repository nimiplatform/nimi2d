import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import type { QuaternionKeyframeTrack } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMAnimationLoaderPlugin, type VRMAnimation } from '@pixiv/three-vrm-animation';
import { inspectBody, parseGLB, sha256, type Body } from '../src/glb';
import { atTime, blinkPreviewTime, exportMotion, expressionAt, posturePreviewTime, shareGaze } from '../src/motion';
import { proposal } from '../src/partner';
import {
  conflict,
  createProject,
  decide,
  edit,
  makeBlink,
  makeSuggestion,
  numericFields,
  offer,
  pose,
  preview,
  projectSchema,
  remaining,
  travel,
} from '../src/project';
import { importBlinks } from '../src/import-blinks';
import { Archive } from '../src/storage';

const start = () => createProject('Listener', 'b'.repeat(64));
const reopened = (p: unknown) => projectSchema.parse(JSON.parse(JSON.stringify(p)));

test('reopening never confuses a pending proposal with another proposal or a past decision', () => {
  const p = start();
  const a = makeSuggestion(p, '甲', '少一点', [{ kind: 'lean', value: 4 }]);
  const b = makeSuggestion(p, '乙', '轻微调整', [{ kind: 'lean', value: 8 }]);
  const pending = offer(offer(p, a), b);
  const other = { ...b, id: a.id };
  assert.throws(() => reopened({ ...pending, candidates: [a, other] }), /建议身份重复/);
  assert.throws(
    () => reopened({ ...p, candidates: [{ ...a, changes: [...a.changes, ...b.changes] }] }),
    /重复修改/,
  );
  const decided = decide(pending, a.id, [], false);
  assert.throws(() => reopened({ ...decided, candidates: [other] }), /建议身份重复/);
  assert.throws(
    () => reopened({ ...decided, decisions: [...decided.decisions, ...decided.decisions] }),
    /建议身份重复/,
  );
  const restored = reopened(decided);
  const view = preview(restored, restored.candidates[0], [0]);
  const accepted = decide(restored, b.id, [0], false);
  assert.equal(view.lean, 8);
  assert.deepEqual(accepted.current.motion, view);
  assert.deepEqual(reopened(accepted).decisions.map((d) => d.candidate.id), [a.id, b.id]);
});

test('posture preview chooses an open hold, or its nearest open boundary, without moving a blink', () => {
  const m = start().current.motion;
  const source = structuredClone(m);
  assert.equal(posturePreviewTime(m), 1433);
  // The whole steady pose fits inside a blink. The first open
  // boundary has 440 / 500 pose progress, the last only 285 / 400.
  const short = { ...m, enter: 500, duration: 1000, leave: 400, blinks: [m.blinks[0]] };
  assert.equal(posturePreviewTime(short), 440);
  assert.equal(posturePreviewTime({ ...short, enter: 650, leave: 330 }), 715);
  assert.deepEqual(m, source);
});

test('numeric controls use the effective project bounds, independent of timing conflicts', () => {
  const p = start(),
    m = p.current.motion;
  const hold = numericFields.blink.hold;
  assert.deepEqual([hold.minValue, hold.maxValue, hold.isInt], [1, 3000, true]);
  for (const value of [NaN, 0, 1.5, 3001, 999999]) assert.equal(hold.safeParse(value).success, false);
  assert.equal(numericFields.angles.lean.safeParse(4.5).success, true);
  assert.equal(numericFields.angles.lean.safeParse(26).success, false);
  const [first, last] = m.blinks;
  const change = (hold: number) => edit(p, { ...m, blinks: [first, { ...last, hold }] }, 'edit');
  assert.equal(change(100).current.motion.blinks[1].hold, 100);
  assert.equal(change(1234).current.motion.blinks[1].hold, 1234);
  assert.throws(() => change(1235), /2150 ms.*3600 ms.*早于.*3600 ms/);
  assert.throws(
    () => edit(p, { ...m, blinks: [first, { ...last, start: 715 }] }, 'edit'),
    /440 ms.*715 ms.*间隔/,
  );
  assert.throws(() => edit(p, { ...m, duration: 1200 }, 'edit'), /进入和回正.*1250 ms.*1200 ms/);
  assert.equal(p.revision, 1);
});

test('a hold comparison finds the opening edge of the same blink, even after an insertion', () => {
  const m = start().current.motion;
  const blink = m.blinks[1];
  const prior = { ...m, blinks: [makeBlink(1), ...m.blinks] };
  const closed = blink.start + blink.close;
  assert.equal(blinkPreviewTime(blink, prior), closed + blink.hold / 2);
  for (const hold of [20, 140, 300]) {
    const next = { ...blink, hold };
    // Compare at the point of greatest visible difference, in either direction.
    const at = blinkPreviewTime(next, prior);
    const weight = (b: typeof blink) => expressionAt({} as Body, { ...m, blinks: [b] }, at).blink;
    const expected = Math.min(1, Math.abs(hold - blink.hold) / blink.open);
    assert.ok(Math.abs(Math.abs(weight(next) - weight(blink)) - expected) < 1e-6);
  }
  assert.equal(blinkPreviewTime({ ...makeBlink(900), hold: 140 }, prior), 1060);
});

test('the same angle can conflict with both an edit and a locked gaze', () => {
  const p = start();
  const suggestion = makeSuggestion(p, 'Studio', 'lighter', [{ kind: 'lean', value: 4 }]);
  const motion = { ...p.current.motion, lean: 12, locked: pose(p.current.motion) };
  const issue = conflict(motion, suggestion, suggestion.changes[0]);
  assert.match(issue!, /你已更改.*锁定.*注视/);
  assert.equal(conflict({ ...motion, lean: 4 }, suggestion, suggestion.changes[0]), null);
  assert.equal(motion.lean, 12);
  assert.equal(motion.locked.lean, 10);
});

test('a late blink insertion and hold may become exclusive without blocking the lean', () => {
  const base = start(),
    m = base.current.motion;
  const [first, second] = m.blinks;
  const c = makeSuggestion(base, 'Studio', 'lighter', [
    { kind: 'lean', value: 5 },
    { kind: 'insert', blink: makeBlink(930) },
    { kind: 'hold', id: first.id, value: 140 },
  ]);
  const moved = edit(base, { ...m, blinks: [{ ...first, start: 600 }, second] }, 'move');
  const saved = reopened(offer(moved, c));
  const warnings = c.changes.map((op) => conflict(moved.current.motion, c, op, c.changes));
  assert.equal(warnings[0], null);
  assert.match(warnings[1]!, /600 ms/);
  assert.match(warnings[2]!, /930 ms/);
  assert.throws(() => preview(saved, c, [0, 1, 2]), /重叠/);
  // If the inserted blink already overlaps on its own, keeping the
  // requested hold cannot have caused the conflict.
  const later = { ...m, blinks: [{ ...first, start: 700 }, second] };
  assert.ok(conflict(later, c, c.changes[1], c.changes));
  assert.equal(conflict(later, c, c.changes[2], c.changes), null);
  for (const i of [1, 2]) {
    const ids = [0, i];
    const next = preview(saved, c, ids);
    const accepted = reopened(decide(saved, c.id, ids, false));
    assert.equal(next.lean, 5);
    assert.equal(next.blinks[0].start, 600);
    assert.equal(next.blinks[0].hold, i === 2 ? 140 : 60);
    assert.equal(next.blinks.length, i === 1 ? 3 : 2);
    assert.deepEqual(next.blinks.at(-1), second);
    assert.deepEqual(accepted.current.motion, next);
    const undone = travel(accepted, 'past');
    assert.deepEqual(undone.current, moved.current);
    assert.deepEqual(travel(undone, 'future').current.motion, next);
  }
});

test('revisit only the unused parts of a late suggestion using the original blink identities', () => {
  const p = start();
  const [first, last] = p.current.motion.blinks;
  const extra = makeBlink(930);
  const c = makeSuggestion(p, 'Partner', 'A gentler lean and a slower first blink', [
    { kind: 'lean', value: 5 },
    { kind: 'hold', id: first.id, value: 140 },
    { kind: 'insert', blink: extra },
  ]);
  const moved = edit(p, { ...p.current.motion, blinks: [{ ...first, start: 600 }, last] }, 'move');
  const partial = reopened(decide(offer(moved, c), c.id, [0], false));
  const [prior] = partial.decisions;
  assert.deepEqual(prior.candidate, c);
  assert.deepEqual(remaining(prior), [1, 2]);
  assert.equal(offer(partial, c), partial);
  assert.throws(() => decide(partial, prior, [0], true), /已处理/);
  assert.throws(() => decide(partial, prior, [1, 2], true), /重叠/);
  const changed = edit(partial, { ...partial.current.motion, lean: 7 }, 'author');
  const continued = reopened(decide(changed, prior, [1], false));
  assert.equal(continued.current.motion.lean, 7);
  assert.deepEqual(continued.current.motion.blinks, [{ ...first, start: 600, hold: 140 }, last]);
  assert.deepEqual(continued.decisions.map(remaining), [[2]]);
  assert.match(conflict(continued.current.motion, c, c.changes[2])!, /600 ms 与 930 ms.*955 ms/);
  assert.deepEqual(continued.decisions[0].accepted, c.changes.slice(0, 2));
  assert.deepEqual(continued.decisions[0].candidate, c);
  assert.deepEqual(continued.candidates, []);
  assert.throws(() => decide(continued, prior, [2], true), /已处理/);
  assert.throws(() => decide(continued, continued.decisions[0], [2], false), /冲突/);
  const undone = reopened(travel(continued, 'past'));
  assert.deepEqual(undone.current, changed.current);
  assert.deepEqual(travel(undone, 'future').current, continued.current);
  const alternative = reopened(decide(undone, undone.decisions[0], [2], false));
  assert.deepEqual(alternative.current.motion.blinks, [{ ...first, start: 600 }, extra, last]);
  assert.deepEqual(remaining(alternative.decisions[0]), []);
  assert.throws(() => decide(alternative, alternative.decisions[0], [2], true), /已处理/);
});

test('revisiting a declined suggestion rechecks later edits and preserves unrelated choices', () => {
  const p = start();
  const c = makeSuggestion(p, 'Partner', 'Lean less', [{ kind: 'lean', value: 5 }]);
  const other = makeSuggestion(p, 'Partner', 'Nod', [{ kind: 'nod', value: 1 }]);
  const declined = reopened(decide(offer(offer(p, c), other), c.id, [], false));
  assert.deepEqual(declined.current, p.current);
  assert.deepEqual(declined.past, []);
  const edited = reopened(edit(declined, { ...p.current.motion, lean: 8 }, 'manual'));
  const [prior] = edited.decisions;
  assert.deepEqual(remaining(prior), [0]);
  assert.throws(() => decide(edited, prior, [0], false), /冲突/);
  const expected = preview(edited, prior.candidate, [0]);
  const result = reopened(decide(edited, prior, [0], true));
  assert.deepEqual(result.current.motion, expected);
  assert.equal(result.current.motion.lean, 5);
  assert.deepEqual(result.candidates, [other]);
  assert.deepEqual(travel(result, 'past').current, edited.current);
});

test('accepting the existing pose and blink values records only the decision and preserves redo', () => {
  const p = start();
  const [first, last] = p.current.motion.blinks;
  const c = makeSuggestion(p, 'Partner', 'Reduce lean', [
    { kind: 'lean', value: 5 },
    { kind: 'nod', value: 0 },
    { kind: 'hold', id: first.id, value: 60 },
  ]);
  const a = edit(p, { ...p.current.motion, lean: 5 }, 'lean');
  const b = edit(a, { ...a.current.motion, blinks: [first, { ...last, hold: 140 }] }, 'blink');
  const offered = offer(travel(b, 'past'), c);
  const partial = decide(offered, c.id, [0], false);
  const done = decide(partial, partial.decisions[0], [1, 2], false);
  for (const after of [partial, done]) {
    assert.equal(after.current, offered.current);
    assert.equal(after.past, offered.past);
    assert.equal(after.future, offered.future);
    assert.deepEqual(travel(reopened(after), 'future').current, b.current);
  }
  assert.equal(done.revision, offered.revision + 2);
  assert.deepEqual(reopened(done).decisions[0].accepted, c.changes);
});

test('an insertion can depend on a shorter hold, even if listed before it', () => {
  const p = start(),
    m = p.current.motion;
  const c = makeSuggestion(p, 'Studio', 'closer', [
    { kind: 'insert', blink: makeBlink(700) },
    { kind: 'hold', id: m.blinks[0].id, value: 30 },
  ]);
  assert.ok(conflict(m, c, c.changes[0]));
  assert.equal(conflict(m, c, c.changes[0], c.changes), null);
  const accepted = decide(offer(p, c), c.id, [0, 1], false);
  assert.deepEqual(
    accepted.current.motion.blinks.map((b) => b.start),
    [440, 700, 2150],
  );
  assert.deepEqual(
    offer(p, c, { initialRevision: 1, untouched: true, validated: true }).current.motion,
    accepted.current.motion,
  );
});

test('two late inserts can compete for the last available slot', () => {
  const base = start();
  const m = {
    ...base.current.motion,
    duration: 60000,
    blinks: Array.from({ length: 78 }, (_, i) => makeBlink(500 * (i + 1))),
  };
  const p = edit(base, m, 'sequence');
  const c = makeSuggestion(p, 'Studio', 'two more', [
    { kind: 'insert', blink: makeBlink(41000) },
    { kind: 'insert', blink: makeBlink(42000) },
  ]);
  const late = { ...m, blinks: [...m.blinks, makeBlink(40000)] };
  for (const op of c.changes) {
    assert.match(conflict(late, c, op, c.changes)!, /80/);
    assert.equal(conflict(late, c, op, [op]), null);
  }
});

test('late AI edits the selected blink by ID after insertion and respects a newer manual change', () => {
  const p = start(),
    m = p.current.motion,
    selected = m.blinks[1].id;
  const modified = edit(
    p,
    { ...m, blinks: m.blinks.map((b) => (b.id === selected ? { ...b, hold: b.hold + 80 } : b)) },
    'manual +80',
  );
  const advice = proposal(
    modified,
    'Kai',
    'lean and blink',
    JSON.stringify({
      changes: [
        { kind: 'lean', value: 5 },
        { kind: 'hold', id: selected, value: 190 },
      ],
    }),
    crypto.randomUUID(),
  );
  const newMotion = modified.current.motion;
  const updated = edit(
    modified,
    { ...newMotion, blinks: [makeBlink(1), newMotion.blinks[0], { ...newMotion.blinks[1], hold: 160 }] },
    'local',
  );
  const saved = reopened(offer(updated, advice));
  assert.equal(saved.current.id, updated.current.id);
  assert.equal(conflict(saved.current.motion, advice, advice.changes[0]), null);
  assert.ok(conflict(saved.current.motion, advice, advice.changes[1]));
  assert.throws(() => decide(saved, advice.id, [0, 1], false));
  assert.equal(preview(saved, advice, [1]).blinks[2].hold, 190);
  const committed = reopened(decide(saved, advice.id, [0], false));
  assert.equal(committed.current.motion.lean, 5);
  assert.deepEqual(
    committed.current.motion.blinks.map((b) => b.hold),
    [60, 60, 160],
  );
  assert.equal(committed.current.motion.blinks[2].id, selected);
  assert.deepEqual(committed.original, p.original);
  assert.equal(offer(committed, advice), committed);
  const undone = reopened(travel(committed, 'past'));
  assert.ok(undone.revision > committed.revision);
  assert.equal(undone.current.motion.lean, 10);
  assert.deepEqual(travel(undone, 'future').current, committed.current);
});

test('first production requires explicit opt-in, all checks and the original edit position', () => {
  const p = start(),
    c = makeSuggestion(p, 'AI', 'soften', [{ kind: 'lean', value: 5 }]);
  const approved = { initialRevision: 1, untouched: true, validated: true };
  assert.equal(offer(p, c, approved).current.motion.lean, 5);
  for (const config of [undefined, { ...approved, untouched: false }, { ...approved, validated: false }])
    assert.equal(offer(p, c, config).candidates.length, 1);
  const returned = travel(edit(p, { ...p.current.motion, lean: 8 }, 'manual'), 'past');
  assert.equal(offer(returned, c, approved).current.motion.lean, 10);
  assert.throws(() =>
    proposal(p, 'AI', 'test', '{"changes":[{"kind":"lean","value":8,"voice":true}]}', crypto.randomUUID()),
  );
  assert.throws(() =>
    proposal(p, 'AI', 'test', '{"changes":[{"kind":"insert","start":440}]}', crypto.randomUUID()),
  );
  assert.throws(() => makeSuggestion(p, 'AI', 'test', [{ kind: 'hold', id: crypto.randomUUID(), value: 90 }]));
});

test('saving with lost receipt verifies exact bytes, a stale writer cannot undo newer work', async () => {
  let file = new Uint8Array();
  let writes = 0;
  const archive = new Archive({
    async write({ body, expectedSha256 }: { body: Uint8Array; expectedSha256?: string }) {
      if (file.length && expectedSha256 !== 'sha256:' + (await sha256(file))) throw new Error('conflict');
      writes++;
      file = body.slice();
      throw new Error('lost reply');
    },
    async read({ relativePath }: { relativePath: string }) {
      return {
        asset: { sizeBytes: file.length, sha256: 'sha256:' + (await sha256(file)), relativePath },
        body: (async function* () {
          yield file;
        })(),
      };
    },
  } as unknown as ConstructorParameters<typeof Archive>[0]);
  const p = start();
  const a = await archive.save(p);
  const b = edit(p, { ...p.current.motion, lean: 2 }, 'changed');
  await archive.save(b, a);
  await assert.rejects(archive.save(edit(p, { ...p.current.motion, lean: 4 }, 'stale'), a), /conflict/);
  assert.equal(writes, 2);
  assert.equal((await archive.open('motion/projects/' + p.id + '.json')).project.current.motion.lean, 2);
});

test('rejects malformed body input before use', () => {
  assert.throws(() => inspectBody(new Uint8Array(20)));
  assert.throws(() => inspectBody(new Uint8Array(40)));
});

const sample = process.env.NIMI_TEST_VRM;
test('head-assisted gaze only proposes a nod and does not displace signed-off timing or late edits', { skip: !sample }, () => {
  const body = inspectBody(new Uint8Array(readFileSync(sample!)));
  const p = start();
  const original = p.current.motion;
  const current = { ...original, blinks: [original.blinks[0], { ...original.blinks[1], hold: 140 }] };
  const before = edit(p, current, 'extend');
  const proposed = shareGaze(body, current)!;
  assert.ok(proposed.nod < current.nod);
  assert.deepEqual({ ...proposed, nod: current.nod }, current);
  assert.equal(shareGaze(body, proposed), undefined);
  assert.equal(shareGaze(body, { ...current, locked: pose(original) }), undefined);
  assert.equal(shareGaze(body, { ...current, lean: 0 }), undefined);
  assert.equal(shareGaze(body, { ...current, lean: 25, nod: -15 }), undefined);
  const wide = { ...body, lookAt: { ...body.lookAt!, rangeMapVerticalDown: { inputMaxValue: 90, outputScale: 40 } } };
  assert.equal(shareGaze(wide, current), undefined);
  for (let time = 0; time <= current.duration; time += 10) {
    const old = atTime(body, current, time);
    const next = atTime(body, proposed, time);
    assert.equal(old.blink, next.blink);
    assert.equal(old.spine, next.spine);
    assert.ok(Math.abs(next.error) < 0.001);
    if (old.spine === current.lean) assert.ok(Math.abs(next.required) < Math.abs(old.required));
  }
  const candidate = makeSuggestion(before, 'AI', 'tilt', [{ kind: 'nod', value: 5 }]);
  const pending = offer(before, candidate);
  assert.equal(pending.current, before.current);
  const accepted = reopened(edit(pending, proposed, '头眼配合'));
  assert.equal(accepted.candidates[0].id, candidate.id);
  assert.ok(conflict(accepted.current.motion, candidate, candidate.changes[0]));
  assert.deepEqual(travel(accepted, 'past').current.motion, current);
});

function pitchAt(track: QuaternionKeyframeTrack, ms: number) {
  const q = track.InterpolantFactoryMethodLinear().evaluate(ms / 1000);
  return (2 * Math.atan2(q[0], q[3]) * 180) / Math.PI;
}

test('export preserves eased head and eye motion between keys on a quick glance', { skip: !sample }, async () => {
  const bytes = new Uint8Array(readFileSync(sample!));
  const body = inspectBody(bytes);
  const motion = { ...start().current.motion, nod: -6.9, enter: 100, leave: 120, targetCm: 20 };
  const hash = await sha256(bytes);
  const loader = new GLTFLoader().register((p) => new VRMAnimationLoaderPlugin(p));
  async function load(nod: number): Promise<VRMAnimation> {
    const binary = exportMotion(body, hash, { ...motion, nod });
    return (await loader.parseAsync(binary.buffer, '')).userData.vrmAnimations[0];
  }
  const clip = await load(motion.nod);
  const before = (await load(0)).humanoidTracks.rotation.get('spine')!;
  const after = clip.humanoidTracks.rotation.get('spine')!;
  assert.deepEqual(after.times, before.times);
  assert.deepEqual(after.values, before.values);
  for (let i = 0; i <= 120; i++) {
    for (const ms of [i, motion.duration - i]) {
      const expected = atTime(body, motion, ms);
      for (const name of ['spine', 'head'] as const) {
        const actual = pitchAt(clip.humanoidTracks.rotation.get(name)!, ms);
        assert.ok(Math.abs(actual - expected[name]) < 0.01, name + ' at ' + ms + ' ms');
      }
      assert.ok(Math.abs(pitchAt(clip.lookAtTrack!, ms) - expected.input) < 0.01, 'eyes at ' + ms + ' ms');
    }
  }
});

test('VRMA blink strengths survive export, import and editing at the lower bound and between steps', { skip: !sample }, async () => {
  const raw = new Uint8Array(readFileSync(sample!));
  const body = inspectBody(raw);
  const hash = await sha256(raw);
  const p = createProject(body.meta.name, hash);
  const m = p.current.motion;
  const [first, second] = m.blinks;
  const fine = Math.fround(0.25123);
  for (const weight of [0.01, 0.02, 0.29, 0.99, 1]) {
    const blinks = [{ ...first, weight }, { ...second, weight: fine }];
    const work = edit(p, { ...m, blinks }, '调整力度');
    const binary = exportMotion(body, hash, work.current.motion);
    const imported = importBlinks(binary, hash);
    const next = reopened(edit(p, { ...m, blinks: imported }, '导入眨眼'));
    assert.deepEqual(next.current.motion.blinks.map(b => b.weight), [weight, fine]);
    assert.deepEqual(exportMotion(body, hash, next.current.motion), binary);
  }
  const weak = exportMotion(body, hash, { ...m, blinks: [{ ...first, weight: 0.00999 }] });
  assert.throws(() => importBlinks(weak, hash), /权重/);
});

test('real VRM 1.0 and VRMA loader preserve blink, effective gaze and local lock', { skip: !sample }, async () => {
  const raw = new Uint8Array(readFileSync(sample!));
  const body = inspectBody(raw),
    hash = await sha256(raw);
  assert.equal(body.limitations.length, 0);
  const p = createProject(body.meta.name, hash);
  const m = p.current.motion;
  const revised = { ...m, lean: 5, blinks: [m.blinks[0], { ...m.blinks[1], hold: 140 }] };
  const locked = { ...revised, locked: pose(m) };
  const retimed = { ...locked, enter: 550, leave: 420 };
  const clips: VRMAnimation[] = [];
  for (const motion of [m, revised, locked, retimed]) {
    const binary = exportMotion(body, hash, motion);
    assert.deepEqual(
      importBlinks(binary, hash).map(({ id, ...b }) => b),
      motion.blinks.map(({ id, ...b }) => b),
    );
    assert.throws(() => importBlinks(binary, 'c'.repeat(64)), /不匹配/);
    const nonLinear = binary.slice();
    const offset = Buffer.from(nonLinear).indexOf('"LINEAR"');
    nonLinear.set(new TextEncoder().encode('"STEP"  '), offset);
    assert.throws(() => importBlinks(nonLinear, hash), /LINEAR/);
    const rawDoc = parseGLB(binary) as { asset: { extras: object } };
    assert.deepEqual(rawDoc.asset.extras, { bodySha256: hash, trigger: 'listening', end: 'return' });
    const loader = new GLTFLoader().register((p) => new VRMAnimationLoaderPlugin(p));
    const gltf = await loader.parseAsync(binary.buffer, '');
    const clip: VRMAnimation = gltf.userData.vrmAnimations[0];
    clips.push(clip);
    const blink = clip.expressionTracks.preset.get('blink')!;
    const intervals = [...blink.times].flatMap((t, i) =>
      blink.values[i] === 1 && blink.values[i + 1] === 1 ? [Math.round((blink.times[i + 1] - t) * 1000)] : [],
    );
    assert.deepEqual(intervals, [60, motion === m ? 60 : 140]);
    assert.equal(Math.round(pitchAt(clip.humanoidTracks.rotation.get('spine')!, motion.enter)), motion.lean);
    assert.equal(atTime(body, motion, 3600).spine, 0);
  }
  assert.notDeepEqual(clips[0].lookAtTrack!.values, clips[1].lookAtTrack!.values);
  assert.deepEqual(clips[0].lookAtTrack!.values, clips[2].lookAtTrack!.values);
  assert.deepEqual(clips[0].lookAtTrack!.times, clips[3].lookAtTrack!.times);
  assert.deepEqual(clips[0].lookAtTrack!.values, clips[3].lookAtTrack!.values);
  assert.notDeepEqual(
    clips[2].humanoidTracks.rotation.get('spine')!.times,
    clips[3].humanoidTracks.rotation.get('spine')!.times,
  );
  assert.ok(Math.abs(atTime(body, revised, 2300).error) < 0.01);
  assert.ok(Math.abs(atTime(body, locked, 2300).error) > 3);
});

test('scoped cross-app receipt survives review and rejects a different consumer, project or payload', async () => {
  const { receiveSuggestion } = await import('../src/integration');
  const p = start();
  const key = { projectId: p.id, requestId: crypto.randomUUID() };
  const input = { ...key, revision: p.revision, lean: 4 };
  const call = {
    operation: 'motion.propose',
    consumerRef: 'one',
    consumerDisplayName: 'Another Studio',
    inputJson: JSON.stringify(input),
  };
  const saved = await receiveSuggestion(p, call);
  assert.equal(saved.project.current.id, p.current.id);
  const reviewed = reopened(decide(saved.project, saved.project.candidates[0].id, [0], false));
  const receipt = { ...call, operation: 'motion.receipt', inputJson: JSON.stringify(key) };
  const declined = reopened(decide(saved.project, saved.project.candidates[0].id, [], false));
  const continued = reopened(decide(declined, declined.decisions[0], [0], false));
  assert.deepEqual((await receiveSuggestion(continued, receipt)).result, saved.result);
  assert.equal((await receiveSuggestion(continued, call)).project, continued);
  assert.deepEqual(continued.decisions[0].candidate, saved.project.candidates[0]);
  assert.deepEqual((await receiveSuggestion(reviewed, receipt)).result, saved.result);
  assert.equal((await receiveSuggestion(reviewed, call)).project, reviewed);
  await assert.rejects(receiveSuggestion(reviewed, { ...receipt, consumerRef: 'two' }));
  await assert.rejects(receiveSuggestion(start(), call));
  await assert.rejects(
    receiveSuggestion(reviewed, { ...call, inputJson: JSON.stringify({ ...input, lean: 11 }) }),
  );
});

test(
  'real VRM admission distinguishes missing required bones from optional neck and external references',
  { skip: !sample },
  () => {
    const model = new Uint8Array(readFileSync(sample!));
    const doc = parseGLB(model) as {
      extensions: { VRMC_vrm: { humanoid: { humanBones: Record<string, { node: number }> } } };
      images: { uri?: string; bufferView: number }[];
    };
    function mutate(change: (copy: typeof doc) => void) {
      const copy = structuredClone(doc);
      change(copy);
      const json = Buffer.from(JSON.stringify(copy));
      const padded = (json.length + 3) & ~3;
      const binary = Buffer.from(model.subarray(20 + new DataView(model.buffer).getUint32(12, true)));
      const header = Buffer.from(model.subarray(0, 20));
      header.writeUInt32LE(20 + padded + binary.length, 8);
      header.writeUInt32LE(padded, 12);
      return Buffer.concat([header, json, Buffer.alloc(padded - json.length, 32), binary]);
    }
    const bones = (copy: typeof doc) => copy.extensions.VRMC_vrm.humanoid.humanBones;
    assert.throws(
      () =>
        inspectBody(
          mutate((copy) => {
            delete bones(copy).leftHand;
          }),
        ),
      /leftHand/,
    );
    assert.doesNotThrow(() =>
      inspectBody(
        mutate((copy) => {
          delete bones(copy).neck;
        }),
      ),
    );
    assert.throws(
      () =>
        inspectBody(
          mutate((copy) => {
            bones(copy).rightEye.node = bones(copy).leftEye.node;
          }),
        ),
      /重复/,
    );
    assert.throws(() =>
      inspectBody(
        mutate((copy) => {
          copy.images[0].uri = 'https://invalid.example/image';
        }),
      ),
    );
    assert.throws(() => inspectBody(model.subarray(0, model.length - 16)));
  },
);

test('partner work completes before review and sends only bounded motion controls', async () => {
  const { askPartner } = await import('../src/partner');
  const p = start(),
    events: string[] = [];
  let workId = '';
  const scope = {
    signal: new AbortController().signal,
    client: {
      agentWork: {
        async start(input: { requestId: string; work: { sources: { content: string }[]; tools: unknown[] } }) {
          workId = input.requestId;
          assert.deepEqual(input.work.tools, []);
          assert.deepEqual(JSON.parse(input.work.sources[0].content), p.current.motion);
          assert.ok(!JSON.stringify(input.work).includes(p.bodySha256));
          events.push('start');
          return { executionId: 'one' };
        },
        async subscribe() {
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'snapshot', execution: { state: 'succeeded' } };
            },
            async cancel() {
              events.push('closed');
            },
          };
        },
        async get() {
          events.push('terminal');
          return {
            executionId: 'one',
            workId,
            state: 'succeeded',
            outputText: '{"changes":[{"kind":"lean","value":5}]}',
          };
        },
      },
    },
  };
  const candidate = await askPartner(
    scope as unknown as Parameters<typeof askPartner>[0],
    { agentHandle: 'handle', displayName: 'Partner' } as Parameters<typeof askPartner>[1],
    p,
    'softer',
    new AbortController().signal,
    () => {},
  );
  const updated = offer(p, candidate);
  assert.deepEqual(events, ['start', 'closed', 'terminal']);
  assert.equal(updated.current.motion.lean, 10);
  assert.equal(updated.candidates[0].id, workId);
});
