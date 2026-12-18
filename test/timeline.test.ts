import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blinkChange, expressionChange, insertClip } from '../src/timeline';
import { createProject, edit, makeBlink, makeExpression, projectSchema, travel } from '../src/project';

const open = () => createProject('倾听', 'e'.repeat(64));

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
