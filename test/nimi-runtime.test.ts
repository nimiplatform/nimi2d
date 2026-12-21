import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NimiAppScope, NimiRequireRuntimeResult } from '@nimiplatform/app-shell';
import { MotionView } from '../src/motion-view';
import {
  classifyScopeChange,
  connectionNotice,
  isDesktopEnvironment,
  isNimiConnectionRequiredError,
  requireStudioRuntime,
  requireStudioSlots,
  type RuntimeShellLike,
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
