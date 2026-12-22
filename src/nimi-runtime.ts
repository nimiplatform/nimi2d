import type {
  NimiAppScope,
  NimiAppSessionSnapshot,
  NimiRequireRuntimeBlockedResult,
  NimiScopeChangeReason,
  NimiShellElement,
  NimiShellEvents,
  NimiShellRequireRuntimeOptions,
} from '@nimiplatform/app-shell';
import type { NimiLocalAppClient } from '@nimiplatform/sdk/app';

export class NimiConnectionRequiredError extends Error {
  readonly result: NimiRequireRuntimeBlockedResult;

  constructor(result: NimiRequireRuntimeBlockedResult) {
    super(connectionNotice(result));
    this.name = 'NimiConnectionRequiredError';
    this.result = result;
  }
}

export function isNimiConnectionRequiredError(error: unknown): error is NimiConnectionRequiredError {
  return error instanceof NimiConnectionRequiredError;
}

export function connectionNotice(result: NimiRequireRuntimeBlockedResult): string {
  switch (result.reason) {
    case 'slot-unconfigured':
      return '请在 Nimi Center 中配置所需模型后重试。';
    case 'slot-blocked':
      return '当前所选模型不可用，请在 Nimi Center 中更换后重试。';
    case 'connecting':
      return '正在连接 Nimi，请稍后再试。';
    case 'revoked':
      return '当前 Nimi 会话已失效，请重新连接。';
    case 'shell-unavailable':
    case 'unavailable':
      return '当前无法连接 Nimi 运行时。本地编辑和导出仍可继续使用。';
    case 'signed-out':
    case 'disconnected':
    default:
      return '请先连接 Nimi 后使用本机工程库或 AI 功能。';
  }
}

export function isDesktopNativeClient(client: NimiAppScope['client']): client is NimiLocalAppClient {
  return 'auth' in client;
}

export function isDesktopEnvironment(
  shell: Pick<NimiShellElement, 'bootstrap'> | null | undefined,
  scope: NimiAppScope | null,
): boolean {
  const carrier = shell?.bootstrap?.carrier;
  if (carrier === 'hosted-web' || carrier === 'mobile') return false;
  if (scope) return isDesktopNativeClient(scope.client);
  return carrier === 'managed-web' || carrier === 'native';
}

export type RuntimeShellLike = Pick<NimiShellElement, 'requireRuntime'> &
  Partial<Pick<NimiShellElement, 'refreshSlot'>>;

export async function requireStudioRuntime(
  shell: RuntimeShellLike,
  options: NimiShellRequireRuntimeOptions,
  signal?: AbortSignal,
): Promise<NimiAppScope> {
  signal?.throwIfAborted();
  let result = shell.requireRuntime(options);
  if (!result.ok && result.reason === 'connecting' && options.slotId && typeof shell.refreshSlot === 'function') {
    await shell.refreshSlot(options.slotId, signal).catch(() => {});
    signal?.throwIfAborted();
    result = shell.requireRuntime(options);
  }
  if (!result.ok) throw new NimiConnectionRequiredError(result);
  signal?.throwIfAborted();
  return result.scope;
}

export async function requireStudioSlots(
  shell: RuntimeShellLike,
  feature: string,
  slotIds: readonly string[],
  signal?: AbortSignal,
): Promise<NimiAppScope> {
  if (!slotIds.length) {
    return requireStudioRuntime(shell, { feature, action: 'ai' }, signal);
  }
  let scope!: NimiAppScope;
  for (const slotId of slotIds) {
    scope = await requireStudioRuntime(shell, { feature, action: 'ai', slotId }, signal);
  }
  return scope;
}

export interface ScopeChangeInput {
  readonly scope: NimiAppScope | null;
  readonly viewKey: string | null;
  readonly retained: boolean;
  readonly reason: NimiScopeChangeReason;
}

export interface ScopeTransition {
  readonly reason: NimiScopeChangeReason;
  readonly retained: boolean;
  readonly clearLibrary: boolean;
  readonly clearPrivate: boolean;
  readonly shouldRefreshLibrary: boolean;
  readonly showGuestEmpty: boolean;
  readonly nextViewKey: string | null;
}

export function classifyScopeChange(
  detail: ScopeChangeInput,
  previousViewKey: string | null,
): ScopeTransition {
  const { scope, viewKey, retained, reason } = detail;
  if (reason === 'revoked') {
    return {
      reason: 'revoked',
      retained: false,
      clearLibrary: true,
      clearPrivate: true,
      shouldRefreshLibrary: false,
      showGuestEmpty: true,
      nextViewKey: null,
    };
  }
  if (scope) {
    const accountSwitched = Boolean(previousViewKey && viewKey && previousViewKey !== viewKey);
    return {
      reason: 'connected',
      retained: false,
      clearLibrary: accountSwitched,
      clearPrivate: accountSwitched,
      shouldRefreshLibrary: true,
      showGuestEmpty: false,
      nextViewKey: viewKey ?? previousViewKey,
    };
  }
  if (retained || reason === 'transient-disconnect') {
    return {
      reason: 'transient-disconnect',
      retained: true,
      clearLibrary: false,
      clearPrivate: false,
      shouldRefreshLibrary: false,
      showGuestEmpty: false,
      nextViewKey: viewKey ?? previousViewKey,
    };
  }
  if (reason === 'manual-disconnect') {
    return {
      reason: 'manual-disconnect',
      retained: false,
      clearLibrary: true,
      clearPrivate: false,
      shouldRefreshLibrary: false,
      showGuestEmpty: true,
      nextViewKey: previousViewKey,
    };
  }
  // signed-out, revoked, or non-retained session-changed: clear all private Nimi account state.
  return {
    reason,
    retained: false,
    clearLibrary: true,
    clearPrivate: true,
    shouldRefreshLibrary: false,
    showGuestEmpty: true,
    nextViewKey: null,
  };
}

export type StudioShellLifecycleTarget = Pick<
  NimiShellElement,
  'snapshot' | 'addEventListener' | 'removeEventListener'
>;

export interface StudioShellController {
  readonly getScope: () => NimiAppScope | null;
  readonly getViewKey: () => string | null;
  readonly isRevoked: () => boolean;
  readonly start: () => void;
  readonly dispose: () => void;
}

export function createStudioShellController(
  shell: StudioShellLifecycleTarget,
  onTransition: (scope: NimiAppScope | null, transition: ScopeTransition) => void,
): StudioShellController {
  const initialSnapshot = shell.snapshot;
  let revoked = initialSnapshot.revoked;
  let scope: NimiAppScope | null = revoked ? null : (initialSnapshot.view?.scope ?? null);
  let lastSnapshotViewKey: string | null = revoked ? null : (initialSnapshot.view?.viewKey ?? null);
  let accountViewKey: string | null = lastSnapshotViewKey;
  let started = false;

  function applyRevoked(forceNotify = false) {
    const needsClear =
      forceNotify || !revoked || scope !== null || lastSnapshotViewKey !== null || accountViewKey !== null;
    if (!needsClear) return;
    const transition = classifyScopeChange(
      { scope: null, viewKey: null, retained: false, reason: 'revoked' },
      accountViewKey,
    );
    revoked = true;
    scope = null;
    lastSnapshotViewKey = null;
    accountViewKey = null;
    onTransition(null, transition);
  }

  function syncSnapshot(snapshot: NimiAppSessionSnapshot, options?: { readonly forceRevoked?: boolean }) {
    if (options?.forceRevoked || snapshot.revoked) {
      applyRevoked();
      return;
    }

    const nextView = snapshot.view;
    const nextScope = nextView?.scope ?? null;
    const nextSnapshotViewKey = nextView?.viewKey ?? null;
    const signedOutWithRetainedAccount =
      nextScope === null && snapshot.identity.status === 'signed-out' && accountViewKey !== null;

    if (nextScope === scope && nextSnapshotViewKey === lastSnapshotViewKey && !signedOutWithRetainedAccount) {
      revoked = false;
      return;
    }

    const disconnectReason = snapshot.runtime.status === 'disconnected' ? snapshot.runtime.reason : undefined;
    const retained = nextScope === null && nextSnapshotViewKey !== null && nextSnapshotViewKey === accountViewKey;
    const reason: NimiScopeChangeReason =
      nextScope !== null
        ? 'connected'
        : snapshot.identity.status === 'signed-out'
          ? 'signed-out'
          : disconnectReason === 'manual-disconnect'
            ? 'manual-disconnect'
            : retained
              ? 'transient-disconnect'
              : 'session-changed';

    const transition = classifyScopeChange(
      { scope: nextScope, viewKey: nextSnapshotViewKey, retained, reason },
      accountViewKey,
    );
    revoked = false;
    scope = nextScope;
    lastSnapshotViewKey = nextSnapshotViewKey;
    accountViewKey = transition.nextViewKey;
    onTransition(nextScope, transition);
  }

  const onScopeChange = (event: NimiShellEvents['nimi:scope-change']) => {
    syncSnapshot(shell.snapshot, { forceRevoked: event.detail.reason === 'revoked' });
  };
  const onRevoked = () => {
    syncSnapshot(shell.snapshot, { forceRevoked: true });
  };
  const onReady = (event: NimiShellEvents['nimi:ready']) => {
    syncSnapshot(shell.snapshot ?? event.detail.snapshot);
  };
  const onStateChange = (event: NimiShellEvents['nimi:state-change']) => {
    syncSnapshot(shell.snapshot ?? event.detail.snapshot);
  };

  return {
    getScope: () => scope,
    getViewKey: () => accountViewKey,
    isRevoked: () => revoked,
    start() {
      if (started) return;
      started = true;
      shell.addEventListener('nimi:scope-change', onScopeChange);
      shell.addEventListener('nimi:revoked', onRevoked);
      shell.addEventListener('nimi:ready', onReady);
      shell.addEventListener('nimi:state-change', onStateChange);
      if (shell.snapshot.revoked) {
        applyRevoked(true);
      } else {
        syncSnapshot(shell.snapshot);
      }
    },
    dispose() {
      if (!started) return;
      started = false;
      shell.removeEventListener('nimi:scope-change', onScopeChange);
      shell.removeEventListener('nimi:revoked', onRevoked);
      shell.removeEventListener('nimi:ready', onReady);
      shell.removeEventListener('nimi:state-change', onStateChange);
    },
  };
}
