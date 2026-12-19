import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../src/glb';
import { MotionView, type MotionCursor } from '../src/motion-view';
import { createProject, decide, makeSuggestion, offer } from '../src/project';
import { Archive, encode } from '../src/storage';

function storage() {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const digest = async (b: Uint8Array<ArrayBuffer>) => 'sha256:' + (await sha256(b));
  const events = { written: 0, loseReceipt: false, delay: undefined as Promise<void> | undefined };
  const archive = new Archive({
    async list({ prefix }: { prefix: string }) {
      return {
        assets: [...files.keys()]
          .filter((k) => k.startsWith(prefix))
          .map((relativePath) => ({ relativePath, updatedAt: 'today' })),
      };
    },
    async read({ relativePath }: { relativePath: string }) {
      const bytes = files.get(relativePath)!;
      return { asset: { relativePath, sizeBytes: bytes.length, sha256: await digest(bytes) }, body: [bytes] };
    },
    async write({
      relativePath,
      body,
      expectedSha256,
    }: {
      relativePath: string;
      body: Uint8Array<ArrayBuffer>;
      expectedSha256?: string;
    }) {
      await events.delay;
      const old = files.get(relativePath);
      if ((old ? await digest(old) : undefined) !== expectedSha256) throw Error('stale');
      files.set(relativePath, body.slice());
      events.written++;
      if (events.loseReceipt) throw Error('ack lost');
      return { sha256: await digest(body) };
    },
  } as unknown as ConstructorParameters<typeof Archive>[0]);
  return { archive, files, events };
}

function project() {
  const base = createProject('Listening', 'a'.repeat(64));
  const suggestion = makeSuggestion(base, 'Writer', 'Keep the gaze', [
    { kind: 'lean', value: 4 },
    { kind: 'nod', value: 2 },
  ]);
  const p = offer(base, suggestion);
  const cursor: MotionCursor = {
    time: 1357,
    panel: 'suggest',
    track: 'eye',
    selected: p.current.motion.blinks[0].id,
    selectedExpression: '',
  };
  return { base, p, cursor, suggestion, path: 'motion/view/' + p.id + '.json' };
}

test('restores only the local cursor, draft and remaining exclusions by suggestion UUID', async () => {
  const { archive, files } = storage(),
    { p, cursor, suggestion, path } = project();
  const original = encode(p);
  const view = new MotionView(archive, p);
  assert.equal(await view.restore(p), undefined);
  view.cursor = cursor;
  view.excluded.set(suggestion.id, new Set([1]));
  const input = { text: 'Draft', agentHandle: 'private', auto: true };
  await view.save(input);
  assert.deepEqual([...files.keys()], [path]);
  assert.deepEqual(encode(p), original);
  const saved = JSON.parse(new TextDecoder().decode(files.get(path)));
  assert.deepEqual(saved, {
    projectId: p.id,
    bodySha256: p.bodySha256,
    cursor,
    draft: { text: 'Draft' },
    excluded: { [suggestion.id]: [1] },
  });
  const reopened = new MotionView(archive, p);
  assert.deepEqual(await reopened.restore(p), { text: 'Draft' });
  assert.deepEqual(reopened.cursor, cursor);
  assert.deepEqual(reopened.excluded.get(suggestion.id), new Set([1]));
  const decided = decide(p, suggestion.id, [0], false);
  const later = new MotionView(archive, decided);
  await later.restore(decided);
  assert.deepEqual(later.excluded.get(suggestion.id), new Set([1]));
  const done = decide(decided, decided.decisions[0], [1], false);
  const reopenedAgain = new MotionView(archive, done);
  await reopenedAgain.restore(done);
  assert.equal(reopenedAgain.excluded.size, 0);
});

test('receipts clear only the submitted copy, even when the author retypes exactly the same words', async () => {
  const { archive } = storage(),
    { base, p, cursor, suggestion } = project();
  const view = new MotionView(archive, base);
  view.cursor = cursor;
  const text = suggestion.request;
  await view.save({ text, workId: suggestion.id });
  assert.deepEqual(await new MotionView(archive, base).restore(base), { text, workId: suggestion.id });
  assert.equal(await new MotionView(archive, p).restore(p), undefined);
  await view.save({ text });
  assert.deepEqual(await new MotionView(archive, p).restore(p), { text });
});

test('competing editors cannot replace newer local work, including on first write or lost acknowledgement', async () => {
  const { archive, events } = storage(),
    { p, cursor } = project();
  const a = new MotionView(archive, p),
    b = new MotionView(archive, p);
  await Promise.all([a.restore(p), b.restore(p)]);
  a.cursor = cursor;
  b.cursor = cursor;
  events.loseReceipt = true;
  await a.save({ text: 'First' });
  assert.equal(a.warning, '');
  events.loseReceipt = false;
  await b.save({ text: 'Other' });
  assert.match(b.warning, /未保存/);
  const c = new MotionView(archive, p);
  await c.restore(p);
  await a.save({ text: 'Second' });
  await c.save({ text: 'Stale' });
  assert.match(c.warning, /未保存/);
  assert.deepEqual(await new MotionView(archive, p).restore(p), { text: 'Second' });
  assert.equal(events.written, 2);
});

test('a delayed write keeps the newest draft and an invalid or foreign local file is left intact', async () => {
  const { archive, events, files } = storage(),
    { p, cursor, path } = project();
  const delay = Promise.withResolvers<void>();
  events.delay = delay.promise;
  const view = new MotionView(archive, p);
  view.cursor = cursor;
  const first = view.save({ text: 'First' });
  await Promise.resolve();
  view.save({ text: 'Second' });
  const last = view.save({ text: 'Last' });
  delay.resolve();
  await Promise.all([first, last]);
  assert.equal(events.written, 2);
  assert.deepEqual(await new MotionView(archive, p).restore(p), { text: 'Last' });
  const saved = JSON.parse(new TextDecoder().decode(files.get(path)));
  for (const data of [
    null,
    { ...saved, projectId: crypto.randomUUID() },
    { ...saved, bodySha256: 'b'.repeat(64) },
    { ...saved, auto: true },
  ]) {
    const original = encode(data);
    files.set(path, original);
    const broken = new MotionView(archive, p);
    assert.equal(await broken.restore(p), undefined);
    assert.match(broken.warning, /读取/);
    broken.cursor = cursor;
    await broken.save({ text: 'Must not overwrite' });
    assert.equal(files.get(path), original);
  }
});
