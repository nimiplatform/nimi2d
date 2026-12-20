import { repairTrail, trailSites, type TrailSite } from './agent/trail';
import type { Active } from './project';
import { duration, poseMesh, sample, surfaceAnchor, type Layer } from './rig';
import { Stage } from './stage';

// The revealed patch may be almost stationary while the hand that
// covered it moves beyond its bounds. Include both in one fixed view.
function framing(work: Active, site: TrailSite) {
  const {
    parts,
    structure: { motion },
  } = work.figure;
  const [x, y, w, h] = site.bounds,
    [u, v, r, s] = site.restBounds;
  const front = parts.find((p) => p.layer.id === site.cover)!;
  const { chosen, weights, flat } = surfaceAnchor(front, [u + r / 2, v + s / 2]);
  const moved = poseMesh(
    front.mesh,
    front.layer,
    front.joint,
    sample(motion, site.ms),
    motion.leftCorrection,
  );
  const shift = (axis: number) =>
    chosen.reduce((d, i, k) => d + weights[k] * (moved[i * 2 + axis] - flat[i * 2 + axis]), 0);
  const a = u + shift(0),
    b = v + shift(1),
    left = Math.min(x, u, a),
    top = Math.min(y, v, b);
  return { x: left, y: top, w: Math.max(x + w, u + r, a + r) - left, h: Math.max(y + h, v + s, b + s) - top };
}

export async function chooseTrail(
  dialog: HTMLDialogElement,
  work: Active,
  layer: Layer,
  layerName: (name: string) => string,
) {
  const sites = trailSites(work, layer.id);
  if (!sites.length) throw new Error('这层没有找到可修补的残影。请选择动作中露出来的下层。');
  const at = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#rig-trail' + id)!;
  const choices = at<HTMLSelectElement>('Site'),
    carry = at<HTMLInputElement>('Carry'),
    time = at<HTMLInputElement>('Time'),
    message = at('Message'),
    play = at<HTMLButtonElement>('Play'),
    rest = at<HTMLButtonElement>('Rest'),
    locate = at<HTMLButtonElement>('Locate'),
    apply = at<HTMLButtonElement>('Apply');
  const coverNames = sites.map((s) => layerName(work.page.layers.find((p) => p.id === s.cover)!.name));
  choices.replaceChildren(...coverNames.map((name, i) => new Option('第 ' + (i + 1) + ' 处 · ' + name)));
  choices.hidden = sites.length === 1;
  time.max = String(duration);
  let next: Active | undefined;
  let revision = 0,
    frame = 0;
  const before = at<HTMLCanvasElement>('Before'),
    after = at<HTMLCanvasElement>('After');
  const original = new Stage(before),
    proposal = new Stage(after);
  function show(ms: number) {
    time.valueAsNumber = ms;
    time.ariaValueText = ms + ' 毫秒';
    at('Clock').textContent = ms + ' ms';
    const pose = sample(work.figure.structure.motion, ms);
    original.draw(pose);
    if (next) proposal.draw(pose);
  }
  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
    play.textContent = '播放';
  }
  function seek(ms: number) {
    stop();
    show(ms);
  }
  async function preview() {
    const token = ++revision;
    const site = sites[choices.selectedIndex];
    const base = '「' + layerName(layer.name) + '」',
      front = '「' + coverNames[choices.selectedIndex] + '」';
    at('Hint').textContent = carry.checked
      ? '轮廓将从' + base + '移到' + front + '，同时修改这两层。缩放时边缘可能略有变化。'
      : '只修补' + base + '上被' + front + '遮住的部分。';
    apply.textContent = carry.checked ? '采用两层修补' : '采用修补';
    apply.disabled = true;
    next = undefined;
    after.style.visibility = 'hidden';
    message.classList.remove('warn');
    message.textContent = '正在试放…';
    try {
      const area = framing(work, site);
      original.focus(area);
      seek(time.valueAsNumber);
      const candidate = await repairTrail(work, site, carry.checked ? 'move' : 'fill');
      if (token !== revision || !dialog.open) return;
      proposal.load(candidate.figure, 1024);
      proposal.focus(area);
      next = candidate;
      show(time.valueAsNumber);
      message.textContent = '';
      after.style.visibility = 'visible';
      apply.disabled = false;
    } catch (error) {
      if (token !== revision || !dialog.open) return;
      next = undefined;
      message.classList.add('warn');
      message.textContent = error instanceof Error ? error.message : '暂时无法预览修补效果。';
    }
  }
  function select() {
    const site = sites[choices.selectedIndex];
    carry.checked = site.requiresOutline;
    carry.disabled = site.requiresOutline;
    time.valueAsNumber = site.ms;
    void preview();
  }
  try {
    original.load(work.figure, 1024);
    choices.onchange = select;
    carry.onchange = () => void preview();
    time.oninput = () => seek(time.valueAsNumber);
    rest.onclick = () => seek(0);
    locate.onclick = () => seek(sites[choices.selectedIndex].ms);
    play.onclick = () => {
      if (frame) return stop();
      const start = performance.now() - (time.valueAsNumber % duration);
      play.textContent = '暂停';
      function tick(now: number) {
        show(Math.round(Math.max(0, now - start) % duration));
        frame = requestAnimationFrame(tick);
      }
      frame = requestAnimationFrame(tick);
    };
    dialog.returnValue = 'cancel';
    dialog.showModal();
    select();
    await new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
    return dialog.returnValue === 'apply' && !apply.disabled ? next : undefined;
  } finally {
    revision++;
    stop();
    original.dispose();
    proposal.dispose();
    before.replaceWith(before.cloneNode(false));
    after.replaceWith(after.cloneNode(false));
    choices.onchange = carry.onchange = time.oninput = null;
    play.onclick = rest.onclick = locate.onclick = null;
  }
}
