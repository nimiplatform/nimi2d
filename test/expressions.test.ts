import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProject,
  makeExpression,
  withExpression,
  removeExpression,
  travel,
  projectSchema,
  edit,
  offer,
  decide,
} from '../src/project';
import { proposal } from '../src/partner';

const project = createProject('Listening', 'a'.repeat(64));
const happy = { ...makeExpression('happy', 740), weight: 0.6, enter: 200, hold: 1750, leave: 280 };
const aa = { ...makeExpression('aa', 1150), weight: 0.5, enter: 150, hold: 1200, leave: 150 };
const withSmile = edit(project, withExpression(project.current.motion, happy), 'happy');
const both = edit(withSmile, withExpression(withSmile.current.motion, aa), 'mouth');
const reopen = (p: typeof both) => projectSchema.parse(JSON.parse(JSON.stringify(p)));

test('independent authored clips keep their IDs, edits and timing through a late AI change, reopen and undo', () => {
  const ai = proposal(
    project,
    'Muse',
    'lighter lean',
    '{"changes":[{"kind":"lean","value":5}]}',
    crypto.randomUUID(),
  );
  const longer = { ...aa, hold: 1320 };
  const updated = edit(both, withExpression(both.current.motion, longer), 'lengthen aa');
  const adopted = decide(offer(updated, ai), ai.id, [0], false);
  assert.equal(adopted.current.motion.lean, 5);
  assert.deepEqual(reopen(adopted).current.motion.expressions, [happy, longer]);
  const noAi = travel(reopen(adopted), 'past');
  assert.equal(noAi.current.motion.lean, 10);
  const beforeMouth = travel(noAi, 'past');
  assert.deepEqual(beforeMouth.current.motion.expressions, [happy, aa]);
  const redone = travel(travel(reopen(beforeMouth), 'future'), 'future');
  assert.deepEqual(redone.current, adopted.current);
  const onlyMouth = removeExpression(both.current.motion, happy.id);
  assert.deepEqual(onlyMouth.expressions, [aa]);
  assert.deepEqual(removeExpression(onlyMouth, aa.id), project.current.motion);
  assert.deepEqual(project.current.motion, project.original.motion);
});

test('overlap is legal across presets; repeated identity, same-track collisions and invalid timing are refused', () => {
  const add = (v: typeof aa) => edit(both, withExpression(both.current.motion, v), 'edit');
  assert.throws(() => add(makeExpression('aa', 1400)), /1400 ms.*张口.*重叠.*2650 ms/);
  assert.throws(() => add({ ...aa, id: both.current.motion.blinks[0].id }), /重复/);
  assert.throws(() => add({ ...aa, hold: 0 }));
  assert.throws(() => add({ ...aa, start: 3000 }), /3000 ms.*张口.*4500 ms.*超出.*3600 ms/);
  assert.throws(() => add({ ...aa, weight: 2 }));
  assert.equal(add(makeExpression('aa', 2650)).current.motion.expressions?.length, 3);
  assert.deepEqual(reopen(both).current.motion.expressions, [happy, aa]);
});
