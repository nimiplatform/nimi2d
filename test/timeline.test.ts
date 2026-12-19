import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blinkChange, expressionChange, eyeLockChange, insertClip } from '../src/timeline';
import {
  createProject,
  decide,
  edit,
  makeBlink,
  makeExpression,
  makeSuggestion,
  offer,
  projectSchema,
  travel,
} from '../src/project';

const open = () => createProject('倾听', 'e'.repeat(64));

test('a queued eye lock survives a late blink edit and rejects stale targets or failed writes', () => {
  const p = open(),
    m = p.current.motion;
  const candidate = makeSuggestion(p, 'Studio', 'lighter and slower', [
    { kind: 'lean', value: 5 },
    { kind: 'hold', id: m.blinks[1].id, value: 140 },
  ]);
  const draft = { ...m, targetCm: 2, enter: 480 };
  const lock = eyeLockChange(draft, true);
  assert.throws(() => lock(m), /眼球曲线/);
  const pending = offer(edit(p, draft, 'retarget'), candidate);
  assert.throws(() => lock(decide(pending, candidate.id, [0, 1], false).current.motion), /眼球曲线/);
  const locked = lock(decide(pending, candidate.id, [1], false).current.motion);
  assert.equal(locked.locked?.targetCm, 2);
  assert.equal(locked.blinks[1].hold, 140);
  const unlock = eyeLockChange(locked, false);
  assert.throws(() => unlock(draft), /锁定状态/);
  assert.throws(() => unlock(eyeLockChange(m, true)(m)), /眼球曲线/);
  assert.equal(unlock(locked).locked, null);
});

test('undo restoring an eye lock prevents a pending duration edit from moving the return keys', () => {
  const p = open(),
    m = p.current.motion;
  const locked = eyeLockChange(m, true)(m);
  const first = edit(p, locked, 'lock');
  const unlocked = edit(first, eyeLockChange(locked, false)(locked), 'unlock');
  const restored = travel(unlocked, 'past');
  const resize = (project: typeof p) =>
    edit(project, { ...project.current.motion, duration: 4500 }, 'resize');
  assert.throws(() => resize(restored), /片段长度/);
  const reopened = projectSchema.parse(JSON.parse(JSON.stringify(restored)));
  assert.throws(() => resize(reopened), /片段长度/);
  assert.equal(resize(travel(reopened, 'future')).current.motion.duration, 4500);
});

test('queued removal keeps its click target if selection and order change while saving', () => {
  const p = open(),
    [first, second] = p.current.motion.blinks;
  const remove = blinkChange(first.id, null);
  const revised = blinkChange(first.id, { hold: 110 })(p.current.motion);
  const extra = makeBlink(1050);
  const next = insertClip(revised, extra);
  const saved = edit(p, remove(next), 'remove');
  const reopened = projectSchema.parse(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(reopened.current.motion.blinks, [extra, second]);
  assert.throws(() => remove(reopened.current.motion), /已被移除/);
  assert.throws(() => blinkChange(first.id, { hold: 120 })(reopened.current.motion), /已被移除/);
  assert.throws(
    () => blinkChange(second.id, null)(blinkChange(extra.id, null)(reopened.current.motion)),
    /至少保留/,
  );
});

test('a new expression can be edited immediately by ID and queued movement keeps intervening edits', () => {
  const p = open(),
    first = makeExpression('aa', 2275),
    added = makeExpression('aa', 1050);
  const before = edit(p, insertClip(p.current.motion, first), 'first');
  const move = expressionChange(added.id, { start: 1160 });
  const amended = expressionChange(first.id, { start: 2010 })(before.current.motion);
  const created = edit(before, insertClip(amended, added), 'second');
  const held = expressionChange(added.id, { hold: 350 })(created.current.motion);
  const saved = edit(created, move(held), 'move');
  const reopened = projectSchema.parse(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(reopened.current.motion.expressions, [
    { ...added, start: 1160, hold: 350 },
    { ...first, start: 2010 },
  ]);
  assert.deepEqual(travel(reopened, 'past').current, created.current);
  assert.throws(() => move(before.current.motion), /已移除/);
});
