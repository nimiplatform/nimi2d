import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNimiError } from '@nimiplatform/sdk/types';
import { readMotionForOpen } from '../src/editor';
import { sha256 } from '../src/glb';
import { askPartner, PartnerBusy, recoverPartner, WorkEnded, type Partner } from '../src/partner';
import { conflict, createProject, decide, edit, offer, travel, type PartnerReceipt } from '../src/project';
import { Archive, encode } from '../src/storage';

function workFixture() {
  const agent = { agentHandle: 'session-specific-handle', displayName: 'West' } as Partner;
  const project = createProject('Listening', 'a'.repeat(64));
  const lifetime = new AbortController();
  const stop = new AbortController();
  const execution = {
    executionId: 'accepted-execution',
    workId: '',
    state: 'succeeded',
    outputText: '{"changes":[{"kind":"lean","value":3}]}',
  };
  const events: string[] = [];
  let disconnect = true;
  let unreadable = false;
  let tool = false;
  let cancelFailed = false;
  let stall = false;
  let release!: () => void;
  const closed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let handle = agent.agentHandle;
  const client = {
    async listReferences() {
      events.push('list');
      return [{ ...agent, agentHandle: handle }];
    },
    async start(input: { requestId: string; work: { workId: string } }) {
      events.push('start');
      assert.equal(input.requestId, input.work.workId);
      execution.workId = input.work.workId;
      return { executionId: execution.executionId };
    },
    async subscribe() {
      events.push('subscribe');
      return {
        async *[Symbol.asyncIterator]() {
          if (stall) {
            stop.abort();
            await closed;
            return;
          }
          if (tool) yield { type: 'tool-call' };
          if (disconnect) throw new Error('stream disconnected');
          yield { type: 'snapshot', execution: { ...execution } };
        },
        async cancel() {
          release();
          events.push('unsubscribe');
          throw new Error('stream close receipt lost');
        },
      };
    },
    async get(ref: unknown) {
      events.push('get');
      assert.deepEqual(ref, { agentHandle: agent.agentHandle, executionId: 'accepted-execution' });
      if (unreadable) throw new Error('temporarily unavailable');
      return { ...execution };
    },
    async cancel(ref: unknown) {
      events.push('cancel');
      assert.deepEqual(ref, { agentHandle: agent.agentHandle, executionId: 'accepted-execution' });
      if (cancelFailed) throw new Error('cancel receipt lost');
      execution.state = 'cancelled';
      return { ...execution };
    },
  };
  const scope = { signal: lifetime.signal, client: { agentWork: client } } as unknown as Parameters<
    typeof askPartner
  >[0];
  const ask = (track: (receipt: PartnerReceipt) => Promise<void> | void) =>
    askPartner(scope, agent, project, 'Use a lighter lean', stop.signal, track);
  return {
    scope,
    project,
    execution,
    events,
    ask,
    stop,
    lifetime,
    finishStream() {
      disconnect = false;
    },
    loseRead(value = true) {
      unreadable = value;
    },
    waitForTool() {
      tool = true;
    },
    loseCancel() {
      cancelFailed = true;
    },
    stopWhileListening() {
      stall = true;
    },
    changeSession() {
      handle = 'new-session-handle' as typeof handle;
    },
  };
}

function archiveFixture() {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const assets = {
    async list({ prefix }: { prefix: string }) {
      const entries = [...files.keys()].filter((path) => path.startsWith(prefix));
      return { assets: entries.map((relativePath) => ({ relativePath, updatedAt: '2026-01-01' })) };
    },
    async read({ relativePath }: { relativePath: string }) {
      const bytes = files.get(relativePath);
      if (!bytes) throw new Error('missing');
      return {
        asset: { relativePath, sizeBytes: bytes.length, sha256: 'sha256:' + (await sha256(bytes)) },
        body: (async function* () {
          yield bytes;
        })(),
      };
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
      const before = files.get(relativePath);
      if (before && 'sha256:' + (await sha256(before)) !== expectedSha256) throw new Error('revision conflict');
      files.set(relativePath, body.slice());
      // The write reached durable storage but the response did not.
      throw new Error('lost write response');
    },
    async remove(path: string) {
      return { removed: files.delete(path) };
    },
  };
  return { open: () => new Archive(assets as unknown as ConstructorParameters<typeof Archive>[0]), files };
}

test('reselecting an active project recovers a newer edit and pending work after a stale undo', async () => {
  const storage = archiveFixture(),
    archive = storage.open(),
    f = workFixture();
  const body = new Uint8Array([1, 2, 3]);
  f.project.bodySha256 = await sha256(body);
  const model = 'motion/models/' + f.project.bodySha256 + '.vrm';
  const path = 'motion/projects/' + f.project.id + '.json';
  storage.files.set(model, body);
  const motion = f.project.current.motion;
  const opened = await archive.save(edit(f.project, { ...motion, lean: 5 }, 'first edit'));
  assert.equal(await readMotionForOpen(archive, path, opened), undefined);
  const pending = offer(opened.project, await f.ask((r) => archive.track(r)));
  const latest = await archive.save(edit(pending, { ...motion, lean: 7 }, 'later edit'), opened);
  await assert.rejects(archive.save(travel(opened.project, 'past'), opened), /revision conflict/);
  const fresh = await readMotionForOpen(archive, path, opened);
  assert.deepEqual(fresh, { ...latest, data: body });
  assert.equal(fresh.project.candidates.length, 1);
  const [candidate] = fresh.project.candidates;
  assert.ok(conflict(fresh.project.current.motion, candidate, candidate.changes[0]));
  storage.files.set(model, new Uint8Array([3, 2, 1]));
  await assert.rejects(readMotionForOpen(archive, path, fresh), /模型已改变/);
  storage.files.delete(model);
  await assert.rejects(readMotionForOpen(archive, path, fresh), /missing/);
  assert.deepEqual(storage.files.get(path), encode(latest.project));
});

test('a shelf reopen still projects an unconfirmed initial write to review at the same digest', async () => {
  const storage = archiveFixture(),
    archive = storage.open(),
    f = workFixture();
  const body = new Uint8Array([1, 2, 3]);
  f.project.bodySha256 = await sha256(body);
  storage.files.set('motion/models/' + f.project.bodySha256 + '.vrm', body);
  const origin = await archive.save(f.project);
  const suggestion = await f.ask((r) => archive.track(r));
  const pending = offer(f.project, suggestion);
  const adopted = offer(f.project, suggestion, { initialRevision: 1, untouched: true, validated: true });
  const written = await archive.saveInitial(origin, adopted, pending, () => true);
  const file = 'motion/projects/' + f.project.id + '.json';
  const reopened = await readMotionForOpen(archive, file, written);
  assert.ok(reopened);
  assert.equal(reopened.digest, written.digest);
  assert.deepEqual(reopened.project.current, f.project.current);
  assert.deepEqual(reopened.project.candidates, pending.candidates);
  assert.equal(await readMotionForOpen(archive, file, reopened), undefined);
});

test('subscription and close failures still read the original successful execution once', async () => {
  const f = workFixture();
  const c = await f.ask((receipt) => {
    f.events.push('persist');
    assert.equal(receipt.workId, f.execution.workId);
  });
  assert.deepEqual(f.events, ['start', 'persist', 'subscribe', 'unsubscribe', 'get']);
  assert.equal(c.id, f.execution.workId);
  assert.equal(c.base.id, f.project.current.id);
});

test('an exact terminal snapshot survives a lost get and a lost unsubscribe receipt', async () => {
  const f = workFixture();
  f.finishStream();
  f.loseRead();
  const c = await f.ask(() => {});
  assert.equal(c.id, f.execution.workId);
  assert.deepEqual(f.events, ['start', 'subscribe', 'unsubscribe', 'get']);
});

test('lost cancellation never discards success, and an unexpected tool is immediately cancelled', async () => {
  const f = workFixture();
  f.loseCancel();
  const c = await f.ask(() => f.stop.abort());
  assert.equal(c.id, f.execution.workId);
  assert.deepEqual(f.events, ['start', 'cancel', 'get']);
  const tool = workFixture();
  tool.waitForTool();
  tool.loseRead();
  await assert.rejects(
    tool.ask(() => {}),
    WorkEnded,
  );
  assert.deepEqual(tool.events, ['start', 'subscribe', 'unsubscribe', 'cancel', 'get']);
});

test('reopen recovers from a private receipt, preserves later edits and reconciles a lost project save response', async () => {
  const f = workFixture();
  const storage = archiveFixture();
  const archive = storage.open();
  const opened = await archive.save(f.project);
  f.loseRead();
  await assert.rejects(
    f.ask((r) => archive.track(r)),
    /结果未知/,
  );
  assert.equal((await archive.list()).length, 1);
  for (const content of storage.files.values())
    assert.doesNotMatch(new TextDecoder().decode(content), /session-specific-handle/);
  const manual = edit(f.project, { ...f.project.current.motion, lean: 7 }, 'manual');
  const saved = await archive.save(manual, opened);
  const reopened = storage.open();
  const live = await reopened.open('motion/projects/' + f.project.id + '.json');
  const [receipt] = await reopened.outstanding(live.project);
  assert.equal(receipt.executionId, 'accepted-execution');
  assert.doesNotMatch(new TextDecoder().decode(encode(live.project)), /accepted-execution|ownerDigest/);
  f.loseRead(false);
  const candidate = await recoverPartner(f.scope, live.project, receipt);
  assert.equal(candidate.base.id, f.project.current.id);
  const next = offer(live.project, candidate);
  assert.equal(next.current, live.project.current);
  assert.equal(next.current.motion.lean, 7);
  assert.match(conflict(next.current.motion, candidate, candidate.changes[0])!, /已更改/);
  await archive.save(next, saved);
  // Simulate closing after the candidate write but before removing its receipt.
  const after = await archive.open('motion/projects/' + f.project.id + '.json');
  assert.deepEqual(await archive.outstanding(after.project), []);
  assert.equal(storage.files.size, 1);
  assert.equal(after.project.candidates.length, 1);
  assert.equal(offer(after.project, candidate), after.project);
  const adopted = decide(next, candidate.id, [0], true);
  assert.equal(travel(adopted, 'past').current.id, manual.current.id);
  assert.equal(offer(adopted, candidate), adopted);
  await archive.track(receipt);
  assert.deepEqual(await archive.outstanding(adopted), []);
  assert.equal(storage.files.size, 1);
  assert.equal(f.events.filter((event) => event === 'start').length, 1);
});

test('a failed execution or malformed final response cannot produce a suggestion', async () => {
  const f = workFixture();
  f.execution.state = 'failed';
  await assert.rejects(
    f.ask(() => {}),
    WorkEnded,
  );
  const invalid = workFixture();
  invalid.execution.outputText = '{"changes":[';
  await assert.rejects(
    invalid.ask(() => {}),
    WorkEnded,
  );
});

test('unknown outcomes never authorize another execution, another project, or a new session', async () => {
  const f = workFixture();
  const archive = archiveFixture().open();
  f.execution.state = 'running';
  await assert.rejects(
    f.ask((r) => archive.track(r)),
    /仍在处理/,
  );
  const [r] = await archive.outstanding(f.project);
  const check = () => recoverPartner(f.scope, f.project, r);
  const workId = f.execution.workId;
  f.execution.state = 'succeeded';
  f.execution.workId = crypto.randomUUID();
  await assert.rejects(check(), /未知/);
  f.execution.workId = workId;
  f.execution.executionId = 'unrelated';
  await assert.rejects(check(), /未知/);
  f.execution.executionId = r.executionId;
  const before = f.events.length;
  await assert.rejects(recoverPartner(f.scope, { ...f.project, id: crypto.randomUUID() }, r), /工程/);
  await assert.rejects(recoverPartner(f.scope, { ...f.project, bodySha256: 'b'.repeat(64) }, r), /工程/);
  assert.equal(f.events.length, before);
  f.changeSession();
  await assert.rejects(recoverPartner(f.scope, f.project, r, true), /会话/);
  assert.deepEqual(f.events.slice(before), ['list']);
  await archive.forget(r);
  assert.deepEqual(await archive.outstanding(f.project), []);
  assert.equal(f.events.filter((event) => event === 'start').length, 1);
});

test('stopping an idle subscription releases the reader, then checks before claiming cancellation', async () => {
  const f = workFixture();
  const archive = archiveFixture().open();
  f.stopWhileListening();
  f.loseCancel();
  f.execution.state = 'running';
  await assert.rejects(
    f.ask((receipt) => archive.track(receipt)),
    /尚未确认取消/,
  );
  assert.deepEqual(f.events, ['start', 'subscribe', 'unsubscribe', 'cancel', 'get']);
  const [receipt] = await archive.outstanding(f.project);
  f.execution.state = 'succeeded';
  const result = await recoverPartner(f.scope, f.project, receipt, true);
  assert.deepEqual(f.events.slice(5), ['list', 'get']);
  const reviewed = offer(f.project, result);
  assert.equal(reviewed.current.id, f.project.original.id);
  assert.equal(reviewed.candidates[0].id, receipt.workId);
});

test('a known running work can be explicitly cancelled without starting another job', async () => {
  const f = workFixture();
  f.execution.state = 'running';
  const archive = archiveFixture().open();
  await assert.rejects(
    f.ask((r) => archive.track(r)),
    /仍在处理/,
  );
  const [r] = await archive.outstanding(f.project);
  await assert.rejects(recoverPartner(f.scope, f.project, r, true), {
    name: 'Error',
    message: '伙伴任务已取消。',
  });
  assert.deepEqual(f.events.slice(-4), ['list', 'get', 'cancel', 'get']);
  assert.equal(f.events.filter((event) => event === 'start').length, 1);
});

test('scope loss after acceptance prevents any reading or reuse of that session', async () => {
  const f = workFixture();
  const archive = archiveFixture().open();
  await assert.rejects(
    f.ask(async (r) => {
      await archive.track(r);
      f.lifetime.abort();
    }),
    { name: 'AbortError' },
  );
  const [r] = await archive.outstanding(f.project);
  await assert.rejects(recoverPartner(f.scope, f.project, r), { name: 'AbortError' });
  assert.deepEqual(f.events, ['start']);
});

test('busy start refusal never probes, tracks or cancels another execution or retries', async () => {
  for (const rejection of [
    createNimiError({ reasonCode: 'AGENT_BUSY', message: 'private diagnostic' }),
    Object.assign(new Error('private diagnostic'), { reasonCode: 'agent-busy' }),
  ]) {
    const f = workFixture();
    Object.assign(f.scope.client.agentWork, {
      async start() {
        f.events.push('start');
        throw rejection;
      },
      async status() {
        f.events.push('status');
        return { busy: true, ownExecutionId: f.execution.executionId };
      },
    });
    await assert.rejects(
      f.ask(() => {
        f.events.push('tracked');
      }),
      (error) => error instanceof PartnerBusy && /^伙伴正忙.*未受理.*稍后再提交。$/.test(error.message),
    );
    assert.deepEqual(f.events, ['start']);
  }
});

test('a lost start acknowledgement can follow only the matching execution, never start another one', async () => {
  const uncertain = createNimiError({
    reasonCode: 'AGENT_BUSY',
    message: 'start acknowledgement lost',
    interruption: { cause: 'runtime-restart', resubmitDisposition: 'outcome-uncertain' },
  });
  for (const [matches, rejection] of [
    [true, new Error('AGENT_BUSY: start acknowledgement lost')],
    [true, uncertain],
    [false, uncertain],
  ] as const) {
    const f = workFixture();
    const work = f.scope.client.agentWork;
    const original = work.start;
    Object.assign(work, {
      async start(input: Parameters<typeof original>[0]) {
        await original(input);
        if (!matches) f.execution.workId = crypto.randomUUID();
        throw rejection;
      },
      async status() {
        f.events.push('status');
        return { busy: true, ownExecutionId: f.execution.executionId };
      },
    });
    const done = f.ask(() => {
      f.events.push('tracked');
    });
    if (matches) {
      const candidate = await done;
      assert.equal(candidate.id, f.execution.workId);
      assert.deepEqual(f.events, ['start', 'status', 'get', 'tracked', 'get']);
    } else {
      await assert.rejects(done, (error) => error === rejection);
      assert.deepEqual(f.events, ['start', 'status', 'get']);
    }
  }
});

test('switching author position during hashing or an unacknowledged initial write reopens as a candidate', async () => {
  for (const when of ['hash', 'write', 'unchanged']) {
    const f = workFixture(),
      storage = archiveFixture(),
      archive = storage.open();
    const opened = await archive.save(f.project);
    const suggestion = await f.ask((r) => archive.track(r));
    const [receipt] = await archive.outstanding(f.project);
    const adopted = offer(f.project, suggestion, { initialRevision: 1, untouched: true, validated: true });
    const pending = offer(f.project, suggestion);
    const path = 'motion/projects/' + f.project.id + '.json';
    const result = await archive.saveInitial(opened, adopted, pending, () => {
      const stored = JSON.parse(new TextDecoder().decode(storage.files.get(path)));
      return when === 'unchanged' || (when === 'write' && stored.revision === 1);
    });
    if (!result.deferred) await archive.forget(receipt);
    const actual = await storage.open().open(path);
    assert.deepEqual(result.project, actual.project);
    assert.equal(actual.project.revision, when === 'hash' ? 2 : 3);
    assert.equal(actual.project.current.motion.lean, when === 'unchanged' ? 3 : 10);
    assert.equal(actual.project.candidates.length, when === 'unchanged' ? 0 : 1);
    assert.equal(actual.project.decisions.length, when === 'unchanged' ? 1 : 0);
    assert.deepEqual(await storage.open().outstanding(actual.project), []);
    assert.equal(f.events.filter((e) => e === 'start').length, 1);
  }
});

test('an unconfirmed initial draft never overwrites a concurrent document revision', async () => {
  const f = workFixture(),
    storage = archiveFixture(),
    archive = storage.open();
  const opened = await archive.save(f.project);
  const suggestion = await f.ask((r) => archive.track(r));
  const adopted = offer(f.project, suggestion, { initialRevision: 1, untouched: true, validated: true });
  const pending = offer(f.project, suggestion);
  const concurrent = edit(adopted, { ...adopted.current.motion, lean: 7 }, 'Manual revision');
  const path = 'motion/projects/' + f.project.id + '.json';
  let checks = 0;
  await assert.rejects(
    archive.saveInitial(opened, adopted, pending, () => {
      if (++checks === 1) return true;
      storage.files.set(path, encode(concurrent));
      return false;
    }),
    /revision conflict/,
  );
  assert.deepEqual((await storage.open().open(path)).project, concurrent);
});

test('exiting after a committed draft but before acknowledgement stays in review over repeated reopens', async () => {
  const f = workFixture(),
    storage = archiveFixture(),
    archive = storage.open();
  const initial = await archive.save(f.project);
  const c = await f.ask((r) => archive.track(r));
  const pending = offer(initial.project, c);
  const automatic = offer(initial.project, c, { initialRevision: 1, untouched: true, validated: true });
  const path = 'motion/projects/' + f.project.id + '.json';
  await assert.rejects(
    archive.saveInitial(initial, automatic, pending, () => {
      if (JSON.parse(new TextDecoder().decode(storage.files.get(path))).revision > 1)
        throw new Error('session ended');
      return true;
    }),
    /session ended/,
  );
  for (let i = 0; i < 2; i++) {
    const next = storage.open(),
      { project } = await next.open(path);
    assert.deepEqual(project.current, initial.project.current);
    assert.equal(project.candidates.length, 1);
    assert.equal(project.candidates[0].id, c.id);
    assert.equal(project.past.length, 0);
    assert.equal(project.decisions.length, 0);
    assert.deepEqual(await next.outstanding(project), []);
    assert.doesNotMatch(new TextDecoder().decode(encode(project)), /initialDigest|executionId/);
  }
  const next = await archive.open(path);
  const manual = edit(next.project, { ...next.project.current.motion, lean: 7 }, 'manual');
  await archive.save(manual, next);
  const reopened = await storage.open().open(path);
  assert.deepEqual(reopened.project, manual);
  assert.deepEqual(await archive.outstanding(reopened.project), []);
  assert.equal(storage.files.size, 1);
  assert.equal(f.events.filter((x) => x === 'start').length, 1);
});

test('an explicit decision after recovery is not undone by the unresolved receipt of a prior draft', async () => {
  const f = workFixture(),
    storage = archiveFixture(),
    archive = storage.open();
  const origin = await archive.save(f.project);
  const c = await f.ask((r) => archive.track(r));
  const pending = offer(f.project, c);
  const automatic = offer(f.project, c, { initialRevision: 1, untouched: true, validated: true });
  const path = 'motion/projects/' + f.project.id + '.json';
  const saved = await archive.saveInitial(
    origin,
    automatic,
    pending,
    () => JSON.parse(new TextDecoder().decode(storage.files.get(path))).revision === 1,
  );
  assert.ok(saved.deferred);
  const restored = await storage.open().open(path);
  const author = decide(restored.project, c.id, [0], false);
  await archive.save(author, restored);
  const reopened = await storage.open().open(path);
  assert.equal(reopened.project.current.motion.lean, 3);
  assert.deepEqual(reopened.project.decisions, author.decisions);
  assert.equal(reopened.project.candidates.length, 0);
  assert.deepEqual(await archive.outstanding(reopened.project), []);
  assert.equal(storage.files.size, 1);
});
