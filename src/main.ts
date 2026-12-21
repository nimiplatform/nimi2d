import { waitForNimiShell, type NimiAppScope, type NimiShellRequireRuntimeOptions } from '@nimiplatform/app-shell';
import { createEditor, notice, report } from './editor';
import { library } from './library';
import {
  classifyScopeChange,
  isDesktopEnvironment,
  requireStudioRuntime,
  requireStudioSlots,
  type ScopeChangeInput,
} from './nimi-runtime';
import './studio.css';

const shell = await waitForNimiShell();
const home = document.getElementById('homeTab')!;
const motion = document.getElementById('motionTab')!;
const rig = document.getElementById('rigTab')!;
let scope: NimiAppScope | null = shell.scope;
let viewKey: string | null = scope?.viewKey ?? null;
let art: ReturnType<(typeof import('./rig/index'))['mountRigStudio']> | undefined;
let loadingArt: Promise<ReturnType<(typeof import('./rig/index'))['mountRigStudio']>> | undefined;

const requireScope = (options: NimiShellRequireRuntimeOptions, signal?: AbortSignal) =>
  requireStudioRuntime(shell, options, signal);

const requireSlots = (feature: string, slotIds: readonly string[], signal?: AbortSignal) =>
  requireStudioSlots(shell, feature, slotIds, signal);

function refreshLibrary() {
  if (!scope || scope.signal.aborted) return;
  if (!document.getElementById('library')!.hidden) {
    void shelf.refresh(scope).catch((error) => {
      if (scope && !scope.signal.aborted) report(error);
    });
  }
}

function switchTab(tab: 'library' | 'motion' | 'rig') {
  for (const [name, button] of [
    ['motion', motion],
    ['rig', rig],
    ['library', home],
  ] as const) {
    const show = name === tab;
    if (show) button.hidden = false;
    button.setAttribute('aria-pressed', String(show));
    document.getElementById(name)!.hidden = !show;
  }
  const info = document.getElementById('notice')!;
  if (tab === 'motion') document.getElementById('exportMotion')!.before(info);
  else document.getElementById('top')!.append(info);
  if (tab !== 'motion') editor.away();
  if (tab !== 'rig') art?.away();
  notice('');
  if (tab === 'library') refreshLibrary();
}

function closeTab(tab: 'motion' | 'rig') {
  const button = tab === 'motion' ? motion : rig;
  const active = !document.getElementById(tab)!.hidden;
  button.hidden = true;
  if (active) switchTab('library');
}

async function artwork() {
  if (art) {
    switchTab('rig');
    return art;
  }
  loadingArt ??= import('./rig/index')
    .then(({ mountRigStudio }) => {
      art = mountRigStudio(document.getElementById('rig')!, refreshLibrary, {
        getScope: () => scope,
        requireScope,
        requireSlots,
        onPrivateClosed: () => closeTab('rig'),
      });
      return art;
    })
    .catch((error) => {
      loadingArt = undefined;
      throw error;
    });
  const mounted = await loadingArt;
  switchTab('rig');
  return mounted;
}

const editor = createEditor(
  {
    getScope: () => scope,
    requireScope,
    isDesktopCarrier: () => isDesktopEnvironment(shell, scope),
    onPrivateClosed: () => closeTab('motion'),
  },
  () => switchTab('motion'),
  refreshLibrary,
);

const shelf = library((kind, path) => {
  if (kind === 'motion') editor.open(path);
  else
    void artwork()
      .then((a) => a.open(path))
      .catch(report);
});

home.onclick = () => switchTab('library');
motion.onclick = () => switchTab('motion');
rig.onclick = () => switchTab('rig');

document.getElementById('layered')!.onclick = () =>
  void artwork()
    .then((a) => a.pick())
    .catch(report);

document.getElementById('painting')!.onclick = () =>
  void artwork()
    .then((a) => a.paint())
    .catch(report);

document.getElementById('sample')!.onclick = () =>
  void artwork()
    .then((a) => a.openSample())
    .catch(report);

document.getElementById('takes')!.onclick = () =>
  void requireScope({ feature: '查看制作记录', action: 'storage' })
    .then(() => artwork())
    .then((a) => a.takes())
    .catch(report);

const files = document.getElementById('imports') as HTMLInputElement;
document.getElementById('open')!.onclick = () => {
  notice('选择一个 .nrig 工程，或同时选择动作工程 JSON 和原始 VRM。');
  files.value = '';
  files.click();
};
files.onchange = () => {
  const items = [...(files.files ?? [])];
  if (!items.length) return;
  if (items.length === 1 && /\.nrig$/i.test(items[0].name))
    void artwork()
      .then((a) => a.importFile(items[0]))
      .catch(report);
  else editor.importFiles(items);
};

function applyScopeChange(detail: ScopeChangeInput) {
  const transition = classifyScopeChange(detail, viewKey);
  scope = detail.scope;
  viewKey = transition.nextViewKey;

  if (transition.clearLibrary) shelf.clearPrivate();
  editor.onScopeChange(scope, transition.reason, transition.retained, transition.clearPrivate);
  art?.onScopeChange(scope, transition.reason, transition.retained, transition.clearPrivate);

  if (transition.shouldRefreshLibrary && scope) {
    refreshLibrary();
  } else if (transition.showGuestEmpty) {
    shelf.showEmpty(false);
  }
}

shell.addEventListener('nimi:scope-change', (event) => {
  applyScopeChange(event.detail);
});

shell.addEventListener('nimi:revoked', () => {
  applyScopeChange({
    scope: null,
    viewKey: null,
    retained: false,
    reason: 'revoked',
  });
});

switchTab('library');
if (scope) {
  refreshLibrary();
} else {
  shelf.showEmpty(false);
}
