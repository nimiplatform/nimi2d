import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiRequireRuntimeResult,
  NimiShellEvents,
} from '@nimiplatform/app-shell';
import { MotionView } from '../src/motion-view';
import {
  classifyScopeChange,
  connectionNotice,
  createStudioShellController,
  isDesktopEnvironment,
  isNimiConnectionRequiredError,
  requireStudioRuntime,
  requireStudioSlots,
  type RuntimeShellLike,
  type ScopeTransition,
  type StudioShellLifecycleTarget,
} from '../src/nimi-runtime';
import { createProject } from '../src/project';
import { Archive } from '../src/storage';

function fakeScope(viewKey: string, native = false): NimiAppScope {
  return {
    viewKey,
    signal: new AbortController().signal,
    features: {},
    client: native ? { auth: {}, integration: {} } : {},
  } as unknown as NimiAppScope;
}

test('requireStudioRuntime returns live scope and throws structured error without redundant toast when shell prompts', async () => {
  const scope = fakeScope('user-a');
  const calls: unknown[] = [];
  const connectedShell: RuntimeShellLike = {
    requireRuntime(options) {
      calls.push(options);
      return { ok: true, scope };
    },
  };
  const resolved = await requireStudioRuntime(connectedShell, { feature: '保存工程', action: 'storage' });
  assert.equal(resolved, scope);
  assert.deepEqual(calls, [{ feature: '保存工程', action: 'storage' }]);

  const disconnectedShell: RuntimeShellLike = {
    requireRuntime() {
      return {
        ok: false,
        reason: 'signed-out',
        reasonCode: 'NIMI_CONNECTION_REQUIRED',
        prompted: true,
      };
    },
  };
  await assert.rejects(
    requireStudioRuntime(disconnectedShell, { feature: '保存工程', action: 'storage' }),
    (error: unknown) => {
      assert.equal(isNimiConnectionRequiredError(error), true);
      if (isNimiConnectionRequiredError(error)) {
        assert.equal(error.result.reason, 'signed-out');
        assert.equal(error.result.reasonCode, 'NIMI_CONNECTION_REQUIRED');
        assert.equal(error.result.prompted, true);
      }
      return true;
    },
  );
});

test('requireStudioRuntime retries slot refresh once when slot state is connecting, then fails closed if unset', async () => {
  const scope = fakeScope('user-a');
  let refreshed: string[] = [];
  let attempts = 0;
  const recoveringShell: RuntimeShellLike = {
    requireRuntime(options): NimiRequireRuntimeResult {
      attempts++;
      if (attempts === 1) {
        return {
          ok: false,
          reason: 'connecting',
          reasonCode: 'NIMI_CONNECTION_REQUIRED',
          prompted: false,
          slotId: options?.slotId,
        };
      }
      return { ok: true, scope };
    },
    async refreshSlot(slotId) {
      refreshed.push(slotId);
    },
  };
  assert.equal(
    await requireStudioRuntime(recoveringShell, { feature: 'AI 制作', action: 'ai', slotId: 'director' }),
    scope,
  );
  assert.deepEqual(refreshed, ['director']);
  assert.equal(attempts, 2);

  refreshed = [];
  let unsetAttempts = 0;
  const unsetShell: RuntimeShellLike = {
    requireRuntime(options): NimiRequireRuntimeResult {
      unsetAttempts++;
      if (unsetAttempts === 1) {
        return {
          ok: false,
          reason: 'connecting',
          reasonCode: 'NIMI_CONNECTION_REQUIRED',
          prompted: false,
          slotId: options?.slotId,
        };
      }
      return {
        ok: false,
        reason: 'slot-unconfigured',
        reasonCode: 'NIMI_CONNECTION_REQUIRED',
        prompted: true,
        slotId: options?.slotId,
      };
    },
    async refreshSlot(slotId) {
      refreshed.push(slotId);
    },
  };
  await assert.rejects(
    requireStudioSlots(unsetShell, '让原画动起来', ['director', 'illustrate']),
    (error: unknown) => {
      assert.equal(isNimiConnectionRequiredError(error), true);
      if (isNimiConnectionRequiredError(error)) {
        assert.equal(error.result.reason, 'slot-unconfigured');
        assert.equal(error.result.slotId, 'director');
        assert.equal(error.result.prompted, true);
        assert.match(connectionNotice(error.result), /Nimi Center/);
      }
      return true;
    },
  );
  assert.deepEqual(refreshed, ['director']);
});

test('isDesktopEnvironment strictly keeps desktop-only integration hidden on hosted-web and non-native clients', () => {
  const nativeScope = fakeScope('user-a', true);
  const remoteScope = fakeScope('user-a', false);
  assert.equal(isDesktopEnvironment({ bootstrap: { carrier: 'hosted-web' } }, null), false);
  assert.equal(isDesktopEnvironment({ bootstrap: { carrier: 'hosted-web' } }, remoteScope), false);
  assert.equal(isDesktopEnvironment({ bootstrap: { carrier: 'hosted-web' } }, nativeScope), false);
  assert.equal(isDesktopEnvironment({ bootstrap: { carrier: 'managed-web' } }, null), true);
  assert.equal(isDesktopEnvironment({ bootstrap: { carrier: 'managed-web' } }, nativeScope), true);
  assert.equal(isDesktopEnvironment({ bootstrap: { carrier: 'managed-web' } }, remoteScope), false);
});

test('classifyScopeChange retains workspace on transient disconnect and clears private state on sign-out, revoke, or account switch', () => {
  const scopeA = fakeScope('acct-a');
  const scopeB = fakeScope('acct-b');

  // Guest -> initial connect preserves local work and loads PC library.
  const initial = classifyScopeChange(
    { scope: scopeA, viewKey: 'acct-a', retained: false, reason: 'connected' },
    null,
  );
  assert.deepEqual(initial, {
    reason: 'connected',
    retained: false,
    clearLibrary: false,
    clearPrivate: false,
    shouldRefreshLibrary: true,
    showGuestEmpty: false,
    nextViewKey: 'acct-a',
  });

  // Transient disconnect retains workspace and library intact.
  const transient = classifyScopeChange(
    { scope: null, viewKey: 'acct-a', retained: true, reason: 'transient-disconnect' },
    'acct-a',
  );
  assert.deepEqual(transient, {
    reason: 'transient-disconnect',
    retained: true,
    clearLibrary: false,
    clearPrivate: false,
    shouldRefreshLibrary: false,
    showGuestEmpty: false,
    nextViewKey: 'acct-a',
  });

  // Reconnect to same account preserves open editors and refreshes library.
  const reconnected = classifyScopeChange(
    { scope: scopeA, viewKey: 'acct-a', retained: false, reason: 'connected' },
    transient.nextViewKey,
  );
  assert.equal(reconnected.clearPrivate, false);
  assert.equal(reconnected.clearLibrary, false);
  assert.equal(reconnected.shouldRefreshLibrary, true);

  // Manual disconnect clears PC shelf cache while keeping open local work intact.
  const manual = classifyScopeChange(
    { scope: null, viewKey: 'acct-a', retained: false, reason: 'manual-disconnect' },
    'acct-a',
  );
  assert.equal(manual.clearLibrary, true);
  assert.equal(manual.clearPrivate, false);
  assert.equal(manual.showGuestEmpty, true);

  // Signed-out and revoked clear all private account state.
  for (const reason of ['signed-out', 'revoked'] as const) {
    const cleared = classifyScopeChange({ scope: null, viewKey: null, retained: false, reason }, 'acct-a');
    assert.equal(cleared.clearLibrary, true);
    assert.equal(cleared.clearPrivate, true);
    assert.equal(cleared.nextViewKey, null);
    assert.equal(cleared.showGuestEmpty, true);
  }

  // Cross-account viewKey switch clears prior account private state before loading new library.
  const switched = classifyScopeChange(
    { scope: scopeB, viewKey: 'acct-b', retained: false, reason: 'connected' },
    'acct-a',
  );
  assert.equal(switched.clearLibrary, true);
  assert.equal(switched.clearPrivate, true);
  assert.equal(switched.shouldRefreshLibrary, true);
  assert.equal(switched.nextViewKey, 'acct-b');

  // Missing detail.viewKey must NEVER fall back to ephemeral scope.viewKey (connectionKey).
  const ephemeralReconnectScope = fakeScope('connection-2');
  const withoutExplicitViewKey = classifyScopeChange(
    { scope: ephemeralReconnectScope, viewKey: null, retained: false, reason: 'connected' },
    'web-1-1',
  );
  assert.equal(withoutExplicitViewKey.clearPrivate, false);
  assert.equal(withoutExplicitViewKey.clearLibrary, false);
  assert.equal(withoutExplicitViewKey.nextViewKey, 'web-1-1');

  // Revoked reason fails closed even if a stale scope reference is passed.
  const revokedWithStaleScope = classifyScopeChange(
    { scope: scopeA, viewKey: 'acct-a', retained: false, reason: 'revoked' },
    'acct-a',
  );
  assert.equal(revokedWithStaleScope.reason, 'revoked');
  assert.equal(revokedWithStaleScope.clearLibrary, true);
  assert.equal(revokedWithStaleScope.clearPrivate, true);
  assert.equal(revokedWithStaleScope.nextViewKey, null);
});

class FakeShell extends EventTarget {
  snapshot: NimiAppSessionSnapshot;

  constructor(initial: NimiAppSessionSnapshot) {
    super();
    this.snapshot = initial;
  }

  emit<K extends keyof NimiShellEvents>(type: K, detail: NimiShellEvents[K]['detail']) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}

function makeSnapshot(overrides: Partial<NimiAppSessionSnapshot> = {}): NimiAppSessionSnapshot {
  return {
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected' },
    busy: 'none',
    issue: null,
    pendingRevocation: false,
    revoked: false,
    view: null,
    webView: null,
    ...overrides,
  };
}

function signedInIdentity(accountId: string) {
  return {
    status: 'signed-in' as const,
    user: { displayName: accountId, accountId },
    viewKey: `identity-${accountId}`,
    signal: new AbortController().signal,
  };
}

test('studio shell preserves workspace across transient disconnect and reconnect when snapshot.view.viewKey differs from ephemeral scope.viewKey', () => {
  const scope1 = fakeScope('connection-1');
  const scope2 = fakeScope('connection-2');
  const stableView = { viewKey: 'web-1-1', scope: scope1 };
  const fakeShell = new FakeShell(
    makeSnapshot({
      identity: signedInIdentity('acct-a'),
      runtime: { status: 'connected', scope: scope1 },
      view: stableView,
      webView: stableView,
    }),
  );

  let unsavedDraft = 'Hero Walk v3 (unsaved)';
  let privateTabOpen = true;
  let libraryCleared = 0;
  const events: Array<{ scope: NimiAppScope | null; transition: ScopeTransition }> = [];

  const controller = createStudioShellController(
    fakeShell as unknown as StudioShellLifecycleTarget,
    (nextScope, transition) => {
      events.push({ scope: nextScope, transition });
      if (transition.clearLibrary) libraryCleared++;
      if (transition.clearPrivate) {
        unsavedDraft = '';
        privateTabOpen = false;
      }
    },
  );

  // Initial mount must capture stable snapshot.view.viewKey, NOT ephemeral scope.viewKey.
  assert.equal(controller.getScope(), scope1);
  assert.equal(controller.getViewKey(), 'web-1-1');
  assert.equal(controller.isRevoked(), false);

  controller.start();
  assert.equal(events.length, 0);

  // Transient disconnect retains viewKey 'web-1-1' with scope: null.
  const retainedView = { viewKey: 'web-1-1', scope: null };
  fakeShell.snapshot = makeSnapshot({
    identity: signedInIdentity('acct-a'),
    runtime: { status: 'recovering' },
    view: retainedView,
    webView: retainedView,
  });
  fakeShell.emit('nimi:scope-change', {
    scope: null,
    viewKey: 'web-1-1',
    retained: true,
    reason: 'transient-disconnect',
  });
  fakeShell.emit('nimi:state-change', { snapshot: fakeShell.snapshot });

  assert.equal(events.length, 1);
  assert.equal(events[0].scope, null);
  assert.equal(events[0].transition.reason, 'transient-disconnect');
  assert.equal(events[0].transition.retained, true);
  assert.equal(events[0].transition.clearLibrary, false);
  assert.equal(events[0].transition.clearPrivate, false);
  assert.equal(unsavedDraft, 'Hero Walk v3 (unsaved)');
  assert.equal(privateTabOpen, true);
  assert.equal(libraryCleared, 0);

  // Reconnect arrives with a NEW ephemeral scope.viewKey ('connection-2') under the SAME stable viewKey ('web-1-1').
  // Even if event.detail carried a mismatched viewKey, validation against shell.snapshot.view keeps it authoritative.
  const reconnectedView = { viewKey: 'web-1-1', scope: scope2 };
  fakeShell.snapshot = makeSnapshot({
    identity: signedInIdentity('acct-a'),
    runtime: { status: 'connected', scope: scope2 },
    view: reconnectedView,
    webView: reconnectedView,
  });
  fakeShell.emit('nimi:scope-change', {
    scope: scope2,
    viewKey: 'connection-2',
    retained: true,
    reason: 'connected',
  });
  fakeShell.emit('nimi:state-change', { snapshot: fakeShell.snapshot });

  assert.equal(events.length, 2);
  assert.equal(events[1].scope, scope2);
  assert.equal(events[1].transition.reason, 'connected');
  assert.equal(events[1].transition.clearLibrary, false);
  assert.equal(events[1].transition.clearPrivate, false);
  assert.equal(events[1].transition.shouldRefreshLibrary, true);
  assert.equal(controller.getScope(), scope2);
  assert.equal(controller.getViewKey(), 'web-1-1');
  assert.equal(unsavedDraft, 'Hero Walk v3 (unsaved)');
  assert.equal(privateTabOpen, true);
  assert.equal(libraryCleared, 0);

  controller.dispose();
});

test('studio shell clears private library and closes private tabs on genuine account switch or post-disconnect sign-out', () => {
  const scopeA = fakeScope('connection-1');
  const scopeB = fakeScope('connection-2');
  const viewA = { viewKey: 'web-1-1', scope: scopeA };
  const fakeShell = new FakeShell(
    makeSnapshot({
      identity: signedInIdentity('acct-a'),
      runtime: { status: 'connected', scope: scopeA },
      view: viewA,
      webView: viewA,
    }),
  );

  let privateTabsClosed = 0;
  let libraryCleared = 0;
  const events: ScopeTransition[] = [];

  const controller = createStudioShellController(
    fakeShell as unknown as StudioShellLifecycleTarget,
    (_scope, transition) => {
      events.push(transition);
      if (transition.clearLibrary) libraryCleared++;
      if (transition.clearPrivate) privateTabsClosed++;
    },
  );
  controller.start();

  // Genuine account switch: snapshot.view.viewKey changes from 'web-1-1' to 'web-2-1'.
  const viewB = { viewKey: 'web-2-1', scope: scopeB };
  fakeShell.snapshot = makeSnapshot({
    identity: signedInIdentity('acct-b'),
    runtime: { status: 'connected', scope: scopeB },
    view: viewB,
    webView: viewB,
  });
  fakeShell.emit('nimi:scope-change', {
    scope: scopeB,
    viewKey: 'web-2-1',
    retained: false,
    reason: 'connected',
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].clearLibrary, true);
  assert.equal(events[0].clearPrivate, true);
  assert.equal(events[0].shouldRefreshLibrary, true);
  assert.equal(events[0].nextViewKey, 'web-2-1');
  assert.equal(libraryCleared, 1);
  assert.equal(privateTabsClosed, 1);

  // Manual disconnect clears shelf but retains account identity until explicit sign-out.
  fakeShell.snapshot = makeSnapshot({
    identity: signedInIdentity('acct-b'),
    runtime: { status: 'disconnected', reason: 'manual-disconnect' },
    view: null,
    webView: null,
  });
  fakeShell.emit('nimi:scope-change', {
    scope: null,
    viewKey: null,
    retained: false,
    reason: 'manual-disconnect',
  });
  fakeShell.emit('nimi:state-change', { snapshot: fakeShell.snapshot });
  assert.equal(events.length, 2);
  assert.equal(events[1].reason, 'manual-disconnect');
  assert.equal(events[1].clearLibrary, true);
  assert.equal(events[1].clearPrivate, false);
  assert.equal(privateTabsClosed, 1);

  // Subsequent sign-out (only nimi:state-change fires because view was already null) must isolate private tabs!
  fakeShell.snapshot = makeSnapshot({
    identity: { status: 'signed-out' },
    runtime: { status: 'disconnected', reason: 'signed-out' },
    view: null,
    webView: null,
  });
  fakeShell.emit('nimi:state-change', { snapshot: fakeShell.snapshot });
  assert.equal(events.length, 3);
  assert.equal(events[2].reason, 'signed-out');
  assert.equal(events[2].clearPrivate, true);
  assert.equal(privateTabsClosed, 2);
  assert.equal(controller.getViewKey(), null);

  controller.dispose();
});

test('studio shell isolates private state immediately on late mount when snapshot.revoked is true, without treating view === null as revoked', () => {
  // 1. Guest / signed-out initial mount (view === null, revoked === false) must NOT be treated as revoked.
  const guestShell = new FakeShell(makeSnapshot());
  const guestTransitions: ScopeTransition[] = [];
  const guestController = createStudioShellController(
    guestShell as unknown as StudioShellLifecycleTarget,
    (_scope, transition) => guestTransitions.push(transition),
  );
  assert.equal(guestController.getScope(), null);
  assert.equal(guestController.getViewKey(), null);
  assert.equal(guestController.isRevoked(), false);
  guestController.start();
  assert.equal(guestTransitions.length, 0);

  // Later nimi:ready delivering a connected view updates state cleanly.
  const liveScope = fakeScope('connection-1');
  const liveView = { viewKey: 'web-1-1', scope: liveScope };
  guestShell.snapshot = makeSnapshot({
    identity: signedInIdentity('acct-a'),
    runtime: { status: 'connected', scope: liveScope },
    view: liveView,
    webView: liveView,
  });
  guestShell.emit('nimi:ready', {
    shell: guestShell as unknown as NimiShellEvents['nimi:ready']['detail']['shell'],
    snapshot: guestShell.snapshot,
  });
  assert.equal(guestTransitions.length, 1);
  assert.equal(guestTransitions[0].reason, 'connected');
  assert.equal(guestController.getScope(), liveScope);
  assert.equal(guestController.getViewKey(), 'web-1-1');
  guestController.dispose();

  // 2. Late mount when snapshot.revoked is ALREADY true must clear/isolate private state immediately.
  const revokedShell = new FakeShell(
    makeSnapshot({
      identity: { status: 'signed-out' },
      runtime: { status: 'unavailable' },
      revoked: true,
      view: null,
      webView: null,
    }),
  );
  const revokedTransitions: ScopeTransition[] = [];
  const revokedController = createStudioShellController(
    revokedShell as unknown as StudioShellLifecycleTarget,
    (_scope, transition) => revokedTransitions.push(transition),
  );
  assert.equal(revokedController.getScope(), null);
  assert.equal(revokedController.getViewKey(), null);
  assert.equal(revokedController.isRevoked(), true);

  revokedController.start();
  assert.equal(revokedTransitions.length, 1);
  assert.equal(revokedTransitions[0].reason, 'revoked');
  assert.equal(revokedTransitions[0].clearLibrary, true);
  assert.equal(revokedTransitions[0].clearPrivate, true);
  assert.equal(revokedTransitions[0].showGuestEmpty, true);
  assert.equal(revokedTransitions[0].nextViewKey, null);

  // Duplicate nimi:revoked / nimi:state-change while already revoked does not double-fire.
  revokedShell.emit('nimi:revoked', { reasonCode: 'RUNTIME_CLIENT_SOURCE_PAUSED' });
  revokedShell.emit('nimi:state-change', { snapshot: revokedShell.snapshot });
  assert.equal(revokedTransitions.length, 1);
  revokedController.dispose();
});

test('MotionView supports guest in-memory editing without storage warnings and attaches to Archive on save', async () => {
  const project = createProject('GuestClip', 'c'.repeat(64));
  const view = new MotionView(undefined, project);
  assert.equal(await view.restore(project), undefined);
  assert.equal(view.warning, '');
  view.cursor = {
    time: 420,
    panel: 'inspect',
    track: 'body',
    selected: project.current.motion.blinks[0].id,
    selectedExpression: '',
  };
  await view.save({ text: 'Soften lean' });
  assert.equal(view.warning, '');
  assert.equal(await view.reopen(project), undefined);

  const written: string[] = [];
  const fakeArchive = {
    async write(relativePath: string) {
      written.push(relativePath);
      return 'sha256:' + 'd'.repeat(64);
    },
  } as unknown as Archive;
  view.attach(fakeArchive);
  await view.save({ text: 'Soften lean' });
  assert.deepEqual(written, ['motion/view/' + project.id + '.json']);
  assert.equal(view.warning, '');
});
