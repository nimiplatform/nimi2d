import assert from 'node:assert/strict';
import { test } from 'node:test';
import { motionQueue } from '../src/editor';
import { createProject, edit, travel } from '../src/project';
import { blinkChange } from '../src/timeline';

test('an undo requested in the previous editor cannot alter a newly opened project', async () => {
  const a = createProject('A', 'a'.repeat(64));
  const b = createProject('B', a.bodySha256);
  const other = edit(b, { ...b.current.motion, lean: 5 }, 'an earlier edit');
  let project = edit(a, { ...a.current.motion, lean: 8 }, 'an earlier edit');
  let opened = 1;
  const queue = motionQueue(new AbortController().signal, () => opened);
  const read = Promise.withResolvers<void>();
  const opening = queue.enqueue(async () => {
    await read.promise;
    project = other;
    opened++;
  });
  const undo = () =>
    queue.inProject(async () => {
      project = travel(project, 'past');
    });
  const previous = undo();
  read.resolve();
  await opening;
  await assert.rejects(previous, /切换/);
  assert.equal(project, other);
  await undo();
  assert.equal(project.current, b.current);
});

test('edits in the same editor use the latest saved motion and continue after a failed write', async () => {
  let p = createProject('A', 'a'.repeat(64));
  const queue = motionQueue(new AbortController().signal, () => 1);
  const [first, second] = p.current.motion.blinks;
  const write = (id: string, hold: number, fail = false) =>
    queue.inProject(async () => {
      const next = edit(p, blinkChange(id, { hold })(p.current.motion), 'blink');
      if (fail) throw new Error('not saved');
      p = next;
    });
  await Promise.all([
    write(first.id, 140),
    assert.rejects(write(second.id, 80, true), /not saved/),
    write(second.id, 200),
  ]);
  assert.deepEqual(
    p.current.motion.blinks.map((b) => b.hold),
    [140, 200],
  );
  assert.deepEqual(
    p.past.at(-1)?.motion.blinks.map((b) => b.hold),
    [140, 60],
  );
});
