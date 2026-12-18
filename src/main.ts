import { waitForNimiShell, type NimiAppScope } from '@nimiplatform/app-shell';
import { createEditor, notice, report } from './editor';
import { library } from './library';
import './studio.css';

const shell = await waitForNimiShell();
const root = document.getElementById('studio')!;
const original = root.innerHTML;
const home = document.getElementById('homeTab')!;
const motion = document.getElementById('motionTab')!;
const rig = document.getElementById('rigTab')!;
let scope: NimiAppScope | null = null;
let editor: ReturnType<typeof createEditor> | undefined;
let art: ReturnType<(typeof import('./rig/index'))['mountRigStudio']> | undefined;
let refresh: (() => Promise<void>) | undefined;

function notifySaved() {
  if (!document.getElementById('library')!.hidden) void refresh?.().catch(report);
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
  if (tab !== 'motion') editor?.away();
  if (tab !== 'rig') art?.away();
  notice('');
  if (tab === 'library') notifySaved();
}
async function artwork() {
  const session = scope;
  const { mountRigStudio } = await import('./rig/index');
  if (!session || session !== scope || session.signal.aborted) return;
  art ??= mountRigStudio(document.getElementById('rig')!, notifySaved);
  switchTab('rig');
  return art;
}
home.onclick = () => switchTab('library');
motion.onclick = () => switchTab('motion');
rig.onclick = () => switchTab('rig');
function connect() {
  const next = shell.scope;
  if (scope === next && editor) return;
  editor?.close();
  editor = undefined;
  art?.close();
  art = undefined;
  refresh = undefined;
  scope = next;
  document.getElementById('top')!.append(document.getElementById('notice')!);
  root.innerHTML = original;
  root.inert = home.inert = !scope;
  rig.hidden = motion.hidden = true;
  if (scope) {
    editor = createEditor(scope, () => switchTab('motion'), notifySaved);
    refresh = library(scope, (kind, path) => {
      if (kind === 'motion') editor?.open(path);
      else
        void artwork()
          .then((a) => a?.open(path))
          .catch(report);
    });
    document.getElementById('layered')!.onclick = () =>
      void artwork()
        .then((a) => a?.pick())
        .catch(report);
    document.getElementById('painting')!.onclick = () =>
      void artwork()
        .then((a) => a?.paint())
        .catch(report);
    const takes = document.getElementById('takes')!;
    takes.hidden = false;
    takes.onclick = () => void artwork().then(a => a?.takes()).catch(report);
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
          .then((a) => a?.importFile(items[0]))
          .catch(report);
      else editor?.importFiles(items);
    };
  }
  switchTab('library');
}
shell.addEventListener('nimi:scope-change', connect);
shell.addEventListener('nimi:revoked', connect);
connect();
