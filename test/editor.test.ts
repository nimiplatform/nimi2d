import assert from 'node:assert/strict';
import { test } from 'node:test';
import { motionQueue, RequestForm } from '../src/editor';
import type { Partner } from '../src/partner';
import { createProject, edit, travel, type PartnerReceipt } from '../src/project';
import { blinkChange } from '../src/timeline';

test('a draft follows its chosen partner through reordering but never a replacement with the same name', () => {
  const a = new RequestForm();
  const b = new RequestForm();
  const first = { agentHandle: 'left', agentBinding: 'one', displayName: 'East' } as Partner;
  const second = { agentHandle: 'right', agentBinding: 'two', displayName: 'West' } as Partner;
  a.partner = first;
  a.draft = { text: 'Keep the first glance' };
  b.partner = second;
  b.draft = { text: 'Lean in' };
  const updated = { ...first, displayName: 'Renamed' };
  assert.equal(a.recipient([second, updated]), updated);
  assert.equal(b.recipient([second, updated]), second);
  assert.equal(a.recipient([{ ...first, agentHandle: second.agentHandle }]), undefined);
  assert.equal(a.recipient([{ ...first, agentBinding: second.agentBinding }]), undefined);
  assert.equal(a.recipient([]), undefined);
  assert.equal(a.draft.text, 'Keep the first glance');
  assert.equal(new RequestForm().recipient([first, second]), undefined);
});

test('a failed pending-work check can retry against the latest revision without replacing the draft', async () => {
  const form = new RequestForm();
  const p = createProject('A', 'a'.repeat(64));
  form.draft = { text: 'Later request' };
  const draft = form.draft;
  const read = Promise.withResolvers<PartnerReceipt[]>();
  const first = form.readPending({ outstanding: () => read.promise }, p);
  assert.equal(form.archiveCheck, 'reading');
  read.reject(new Error('storage unavailable'));
  assert.equal(await first, undefined);
  assert.equal(form.archiveCheck, 'failed');
  const edited = edit(p, { ...p.current.motion, lean: 12 }, 'manual');
  const prior: PartnerReceipt = {
    projectId: p.id,
    bodySha256: p.bodySha256,
    base: p.current,
    workId: crypto.randomUUID(),
    executionId: 'existing',
    ownerDigest: 'b'.repeat(64),
    request: 'Earlier request',
  };
  const retry = form.readPending(
    {
      async outstanding(project) {
        assert.equal(project, edited);
        return [prior];
      },
    },
    edited,
  );
  assert.equal(form.archiveCheck, 'reading');
  assert.deepEqual(await retry, [prior]);
  assert.equal(form.archiveCheck, undefined);
  assert.equal(form.draft, draft);
});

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
