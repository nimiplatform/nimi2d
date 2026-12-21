import type {
  NimiAppScope,
  NimiRequireRuntimeBlockedResult,
  NimiScopeChangeReason,
  NimiShellElement,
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
  if (scope) {
    const accountSwitched = Boolean(previousViewKey && viewKey && previousViewKey !== viewKey);
    return {
      reason: 'connected',
      retained: false,
      clearLibrary: accountSwitched,
      clearPrivate: accountSwitched,
      shouldRefreshLibrary: true,
      showGuestEmpty: false,
      nextViewKey: viewKey ?? scope.viewKey ?? previousViewKey,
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
      nextViewKey: previousViewKey,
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
