import { canvas } from './artwork';
import { duration, sample } from './rig';
import { hasIdle, idleDuration, idlePose } from './idle';
import { Stage } from './stage';
import { compareDelivery } from './agent/take-comparison';
import type { Active } from './project';
import type { Playhead } from './document';

// Run the same clock for both real figures. The project playhead, stage
// selection and any in-progress playback belong to the author.
export async function compareTakes(
  dialog: HTMLDialogElement,
  current: Active,
  proposed: Active,
  closeUp: boolean,
  position: Playhead,
  previewOnly: boolean,
) {
  const container = dialog.querySelector<HTMLElement>('#rig-duetFrames')!;
  const play = dialog.querySelector<HTMLButtonElement>('#rig-duetPlay')!;
  const slider = dialog.querySelector<HTMLInputElement>('#rig-duetTime')!;
  const clock = dialog.querySelector<HTMLElement>('#rig-duetClock')!;
  const swap = dialog.querySelector<HTMLButtonElement>('#rig-duetSwap')!;
  const idle = dialog.querySelector<HTMLButtonElement>('#rig-duetIdle')!;
  const accept = dialog.querySelector<HTMLButtonElement>('button[value="keep"]')!;
  const focus = dialog.querySelectorAll<HTMLButtonElement>('[data-focus]');
  const stages: Stage[] = [];
  let prior: Stage['view'][] | undefined;
  const pair = [current.figure, proposed.figure];
  const [a, b] = pair.map((f) => f.structure.motion);
  const breathing = !!((a.breath ?? 0) !== (b.breath ?? 0));
  let waiting = position.idleAt !== undefined || breathing || !!a.idleBlink !== !!b.idleBlink;
  let place = position.at, idleAt = position.idleAt ?? 0;
  idle.hidden = !hasIdle(a) && !hasIdle(b);
  function mode() {
    idle.textContent = waiting ? '看倾听' : '看待机';
    idle.setAttribute('aria-pressed', String(waiting));
    slider.max = String(waiting ? idleDuration : duration);
    slider.value = String(waiting ? idleAt : place);
    slider.setAttribute('aria-label', waiting ? '待机对照时间' : '对照时间');
  }
  const changes = dialog.querySelector<HTMLButtonElement>('[data-focus=changes]')!;
  let generation = 0;
  let result: Awaited<ReturnType<typeof compareDelivery>>['measurements'] | undefined;
  let frame = 0,
    started = 0;
  function draw(t: number) {
    slider.value = String(t);
    clock.textContent = (t / 1000).toFixed(2) + ' 秒';
    slider.ariaValueText = t + ' 毫秒';
    const evaluate = waiting ? idlePose : sample;
    stages.forEach((stage, i) => stage.draw(evaluate(pair[i].structure.motion, t)));
  }
  function tick(now: number) {
    draw(Math.round(Math.max(0, now - started)) % Number(slider.max));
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
    zoomState(undefined);
    for (const button of focus) button.setAttribute('aria-pressed', String(button.dataset.focus === key));
    stages.forEach((stage) => stage.focus(key));
    draw(slider.valueAsNumber);
  }
  function zoomState(views: Stage['view'][] | undefined) {
    prior = views;
    for (const surface of container.querySelectorAll('canvas')) {
      surface.setAttribute('aria-pressed', String(!!prior));
      surface.title = prior ? '还原两边的视角' : '点击放大两边的同一处';
    }
  }
  function magnify(stage: Stage, u: number, v: number) {
    cancelLocation();
    if (prior) {
      stages.forEach((s, i) => s.frame(prior![i]));
      zoomState(undefined);
    } else {
      zoomState(stages.map((s) => s.view));
      const { x, y, span } = stage.view;
      const size = span / 3;
      for (const s of stages)
        s.frame({ x: x + u * span - size / 2, y: y + v * span - size / 2, span: size });
    }
    draw(slider.valueAsNumber);
  }
  async function locate() {
    const key = ++generation;
    changes.disabled = true;
    changes.textContent = '正在对照…';
    try {
      const found = result ?? (await compareDelivery(current, proposed, position)).measurements;
      if (generation !== key || !dialog.open) return;
      result = found;
      const detail = waiting ? result.idleDetail : result.detail;
      if (!detail) {
        changes.textContent = '抽样未见差异';
        return;
      }
      const { x, y, width: w, height: h } = detail.boxPx;
      pause();
      zoomState(undefined);
      for (const button of focus) button.setAttribute('aria-pressed', String(button === changes));
      stages.forEach((s) => s.focus({ x, y, w, h }));
      draw(detail.ms);
    } catch {
      if (generation === key) changes.textContent = '暂时无法定位';
    } finally {
      if (generation === key) {
        changes.disabled = false;
        if (waiting ? result?.idleDetail : result?.detail) changes.textContent = '看变化处';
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
      surface.tabIndex = 0;
      surface.setAttribute('role', 'button');
      surface.onclick = (event) => {
        const box = surface.getBoundingClientRect();
        magnify(stage, (event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
      };
      surface.onkeydown = (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (!event.repeat) magnify(stage, 0.5, 0.5);
      };
    }
    dialog.returnValue = '';
    accept.hidden = accept.disabled = previewOnly;
    dialog.querySelector('#rig-duetTitle')!.textContent = previewOnly ? '先看效果' : '对照试放';
    mode();
    idle.onclick = () => {
      const running = !!frame;
      cancelLocation();
      pause();
      if (waiting) idleAt = slider.valueAsNumber;
      else place = slider.valueAsNumber;
      waiting = !waiting;
      mode();
      draw(slider.valueAsNumber);
      if (running) toggle();
    };
    slider.oninput = () => {
      cancelLocation();
      pause();
      draw(slider.valueAsNumber);
    };
    for (const button of focus) button.onclick = () => view(button.dataset.focus!);
    changes.onclick = locate;
    play.onclick = toggle;
    swap.onclick = () => container.append(container.firstElementChild!);
    view((waiting ? !breathing : closeUp) ? 'face' : 'all');
    dialog.showModal();
    if (position.idleAt === undefined && !matchMedia('(prefers-reduced-motion: reduce)').matches) toggle();
    await new Promise<void>((done) => dialog.addEventListener('close', () => done(), { once: true }));
    return !previewOnly && dialog.returnValue === 'keep';
  } finally {
    generation++;
    pause();
    for (const s of stages) s.dispose();
    container.replaceChildren();
    play.onclick = idle.onclick = swap.onclick = slider.oninput = null;
    for (const button of focus) button.onclick = null;
  }
}
