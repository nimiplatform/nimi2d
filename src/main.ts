import { waitForNimiShell, type NimiAppScope } from '@nimiplatform/app-shell';
import { createEditor, notice, report } from './editor';
import './studio.css';

const shell = await waitForNimiShell();
const root = document.getElementById('studio')!;
const original = root.innerHTML;
const motion = document.getElementById('motionTab')!;
const rig = document.getElementById('rigTab')!;
let scope: NimiAppScope | null = null;
let editor: ReturnType<typeof createEditor> | undefined;
let disposeRig: (() => void) | undefined;

function switchTab(two: boolean) {
  const area = document.getElementById('rig')!;
  motion.setAttribute('aria-pressed', String(!two));
  rig.setAttribute('aria-pressed', String(two));
  area.hidden = !two;
  document.getElementById('motion')!.hidden = two;
  if (two) {
    editor?.away();
    if (!disposeRig)
      void import('./rig/index')
        .then(({ mountRigStudio }) => {
          if (scope && !scope.signal.aborted && area.isConnected && !disposeRig) disposeRig = mountRigStudio(area);
        })
        .catch(report);
  }
}
motion.onclick = () => switchTab(false);
rig.onclick = () => switchTab(true);
function connect() {
  const next = shell.scope;
  if (scope === next && editor) return;
  editor?.close();
  editor = undefined;
  disposeRig?.();
  disposeRig = undefined;
  scope = next;
  root.innerHTML = original;
  root.inert = !scope;
  rig.inert = motion.inert = !scope;
  switchTab(false);
  notice('');
  if (scope) editor = createEditor(scope);
}
shell.addEventListener('nimi:scope-change', connect);
shell.addEventListener('nimi:revoked', connect);
connect();
