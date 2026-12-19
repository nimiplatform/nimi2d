import { canvas } from './artwork';
import { duration, sample } from './rig';
import { Stage } from './stage';
import { compareDelivery } from './agent/take-comparison';
import type { Active } from './project';

// Run the same clock for both real figures. The project playhead, stage
// selection and any in-progress playback belong to the author.
export async function compareTakes(
  dialog: HTMLDialogElement,
  current: Active,
  proposed: Active,
  closeUp: boolean,
  at: number,
) {
  const container = dialog.querySelector<HTMLElement>('#rig-duetFrames')!;
  const play = dialog.querySelector<HTMLButtonElement>('#rig-duetPlay')!;
  const slider = dialog.querySelector<HTMLInputElement>('#rig-duetTime')!;
  const clock = dialog.querySelector<HTMLElement>('#rig-duetClock')!;
  const focus = dialog.querySelectorAll<HTMLButtonElement>('[data-focus]');
  const stages: Stage[] = [];
  const pair = [current.figure, proposed.figure];
  const changes = dialog.querySelector<HTMLButtonElement>('[data-focus=changes]')!;
  let generation = 0;
  let result: Awaited<ReturnType<typeof compareDelivery>>['measurements'] | undefined;
  let frame = 0,
    started = 0;
  function draw(t: number) {
    slider.value = String(t);
    clock.textContent = (t / 1000).toFixed(2) + ' 秒';
    slider.ariaValueText = t + ' 毫秒';
    stages.forEach((stage, i) => stage.draw(sample(pair[i].structure.motion, t)));
  }
  function tick(now: number) {
    draw(Math.round(Math.max(0, now - started)) % duration);
    frame = requestAnimationFrame(tick);
  }
  function pause() {
    cancelAnimationFrame(frame);
    frame = 0;
    play.textContent = '播放';
  }
  function toggle() {
    cancelLocation();
    if (frame) return pause();
    play.textContent = '暂停';
    started = performance.now() - slider.valueAsNumber;
    frame = requestAnimationFrame(tick);
  }
  // A later seek, camera choice or play command owns the comparison
  // even if calculating the region of change finishes afterwards.
  function cancelLocation() {
    generation++;
    changes.disabled = false;
    changes.textContent = '看变化处';
  }
  function view(key: string) {
    cancelLocation();
    for (const button of focus) button.setAttribute('aria-pressed', String(button.dataset.focus === key));
    stages.forEach((stage) => stage.focus(key));
    draw(slider.valueAsNumber);
  }
  async function locate() {
    const key = ++generation;
    changes.disabled = true;
    changes.textContent = '正在对照…';
    try {
      result ??= (await compareDelivery(current, proposed, at)).measurements;
      if (generation !== key || !dialog.open) return;
      const detail = result.detail;
      if (!detail) {
        changes.textContent = '抽样未见差异';
        return;
      }
      const { x, y, width: w, height: h } = detail.boxPx;
      pause();
      for (const button of focus) button.setAttribute('aria-pressed', String(button === changes));
      stages.forEach((s) => s.focus({ x, y, w, h }));
      draw(detail.ms);
    } catch {
      if (generation === key) changes.textContent = '暂时无法定位';
    } finally {
      if (generation === key) {
        changes.disabled = false;
        if (result?.detail) changes.textContent = '看变化处';
      }
    }
  }
  try {
    for (const [i, work] of pair.entries()) {
      const pane = document.createElement('figure'),
        label = document.createElement('figcaption');
      const surface = canvas(1, 1);
      label.textContent = i ? '修改后' : '当前版本';
      surface.setAttribute('aria-label', label.textContent);
      pane.append(surface, label);
      container.append(pane);
      const stage = new Stage(surface);
      stages.push(stage);
      stage.load(work);
    }
    dialog.returnValue = '';
    slider.max = String(duration);
    slider.value = String(at);
    slider.oninput = () => {
      cancelLocation();
      pause();
      draw(slider.valueAsNumber);
    };
    for (const button of focus) button.onclick = () => view(button.dataset.focus!);
    changes.onclick = locate;
    play.onclick = toggle;
    view(closeUp ? 'face' : 'all');
    dialog.showModal();
    toggle();
    await new Promise<void>((done) => dialog.addEventListener('close', () => done(), { once: true }));
    return dialog.returnValue === 'keep';
  } finally {
    generation++;
    pause();
    for (const s of stages) s.dispose();
    container.replaceChildren();
    play.onclick = slider.oninput = null;
    for (const button of focus) button.onclick = null;
  }
}
