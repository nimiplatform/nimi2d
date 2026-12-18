import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { createSuggestionReceiver, receiveSuggestion } from '../src/integration';
import { createProject } from '../src/project';

// The Host orders requests as sent. Runtime reuses the same target across
// projects, so unregistering by target always withdraws the latest registration.
const targetRef = 'studio-motion';
function fixture(pollProvider: () => Promise<unknown> = async () => assert.fail('unexpected poll')) {
  const events: string[] = [];
  const registering = Promise.withResolvers<void>();
  const registration = Promise.withResolvers<void>();
  const withdrawal = Promise.withResolvers<void>();
  const integration = {
    async registerProvider() {
      events.push('register');
      if (events.length === 1) {
        registering.resolve();
        await registration.promise;
      }
      return { targetRef };
    },
    async unregisterProvider(input: { targetRef: string }) {
      assert.equal(input.targetRef, targetRef);
      events.push('unregister');
      await withdrawal.promise;
      events.push('removed');
      return { removed: true };
    },
    pollProvider,
    async completeProvider() {
      events.push('complete');
      return { accepted: true };
    },
  };
  const scope = {
    signal: new AbortController().signal,
    client: { auth: {}, integration },
  } as unknown as NimiAppScope;
  const open = createSuggestionReceiver(scope);
  function reopen() {
    const next = new AbortController();
    return open(
      next.signal,
      () => {
        events.push('ready');
        next.abort();
      },
      async () => assert.fail('unexpected call'),
    );
  }
  return { events, registering, registration, withdrawal, open, reopen };
}

test('stopping during registration withdraws that target before the next project registers', async () => {
  const f = fixture();
  const first = new AbortController();
  const previous = f.open(
    first.signal,
    () => assert.fail('stopped project became ready'),
    async () => {},
  );
  await f.registering.promise;
  first.abort();
  const next = f.reopen();
  f.registration.resolve();
  f.withdrawal.resolve();
  await Promise.all([previous, next]);
  assert.deepEqual(f.events, [
    'register',
    'unregister',
    'removed',
    'register',
    'ready',
    'unregister',
    'removed',
  ]);
});

test('a stopped queued project never registers or polls', async () => {
  const f = fixture();
  const first = new AbortController();
  const previous = f.open(
    first.signal,
    () => assert.fail('stopped project became ready'),
    async () => {},
  );
  await f.registering.promise;
  first.abort();
  const second = new AbortController();
  const skipped = f.open(
    second.signal,
    () => assert.fail('stopped project became ready'),
    async () => {},
  );
  second.abort();
  f.registration.resolve();
  f.withdrawal.resolve();
  await Promise.all([previous, skipped]);
  assert.deepEqual(f.events, ['register', 'unregister', 'removed']);
});

test('stopping during a save withdraws immediately without confirming or losing the candidate', async () => {
  let project = createProject('Listener', 'b'.repeat(64));
  const request = { projectId: project.id, requestId: crypto.randomUUID() };
  const call = {
    targetRef,
    callId: 'attempt',
    consumerRef: 'author-tool',
    consumerDisplayName: 'Motion',
    operation: 'motion.propose',
    inputJson: JSON.stringify({ ...request, revision: project.revision, lean: 6 }),
  };
  const f = fixture(async () => ({ calls: [call], canceledCallIds: [] }));
  const writing = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  const first = new AbortController();
  f.registration.resolve();
  const previous = f.open(
    first.signal,
    () => {},
    async (incoming) => {
      const pending = await receiveSuggestion(project, incoming);
      writing.resolve();
      await save.promise;
      project = pending.project;
      return pending.result;
    },
  );
  await writing.promise;
  first.abort();
  assert.deepEqual(f.events, ['register', 'unregister']);
  const next = f.reopen();
  save.resolve();
  f.withdrawal.resolve();
  await Promise.all([previous, next]);
  assert.deepEqual(f.events, [
    'register',
    'unregister',
    'removed',
    'register',
    'ready',
    'unregister',
    'removed',
  ]);
  assert.equal(project.candidates.length, 1);
  const receipt = { ...call, operation: 'motion.receipt', inputJson: JSON.stringify(request) };
  assert.equal((await receiveSuggestion(project, receipt)).result.savedRevision, project.revision);
  await assert.rejects(receiveSuggestion(project, { ...receipt, consumerRef: 'other' }));
});

test('registration failure reaches the caller and only an explicit reopen tries again', async () => {
  const f = fixture();
  const previous = f.open(
    new AbortController().signal,
    () => assert.fail('denied project became ready'),
    async () => {},
  );
  await f.registering.promise;
  f.registration.reject(new Error('registration denied'));
  await assert.rejects(previous, /registration denied/);
  assert.deepEqual(f.events, ['register']);
  f.withdrawal.resolve();
  await f.reopen();
  assert.deepEqual(f.events, ['register', 'register', 'ready', 'unregister', 'removed']);
});
