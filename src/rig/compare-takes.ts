import { canvas } from './artwork';
import { duration, sample } from './rig';
import { Stage, type Figure } from './stage';

// Run the same clock for both real figures. The project playhead, stage
// selection and any in-progress playback belong to the author.
export async function compareTakes(
  dialog: HTMLDialogElement,
  current: Figure,
  proposed: Figure,
  closeUp: boolean,
  at: number,
) {
  const container = dialog.querySelector<HTMLElement>('#rig-duetFrames')!;
  const play = dialog.querySelector<HTMLButtonElement>('#rig-duetPlay')!;
  const slider = dialog.querySelector<HTMLInputElement>('#rig-duetTime')!;
  const clock = dialog.querySelector<HTMLElement>('#rig-duetClock')!;
  const focus = dialog.querySelectorAll<HTMLButtonElement>('[data-focus]');
  const stages: Stage[] = [];
  const pair = [current, proposed];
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
    if (frame) return pause();
    play.textContent = '暂停';
    started = performance.now() - slider.valueAsNumber;
    frame = requestAnimationFrame(tick);
  }
  function view(key: string) {
    for (const button of focus) button.setAttribute('aria-pressed', String(button.dataset.focus === key));
    stages.forEach((stage) => stage.focus(key));
    draw(slider.valueAsNumber);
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
      pause();
      draw(slider.valueAsNumber);
    };
    for (const button of focus) button.onclick = () => view(button.dataset.focus!);
    play.onclick = toggle;
    view(closeUp ? 'face' : 'all');
    dialog.showModal();
    toggle();
    await new Promise<void>((done) => dialog.addEventListener('close', () => done(), { once: true }));
    return dialog.returnValue === 'keep';
  } finally {
    pause();
    for (const s of stages) s.dispose();
    container.replaceChildren();
    play.onclick = slider.oninput = null;
    for (const button of focus) button.onclick = null;
  }
}
