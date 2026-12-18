import { canvas } from './artwork';
import { gripBinding, gripReview, type GripPair } from './grip';
import { candidates } from './grip-options';
import { revise, type Active } from './project';
import { duration, sample, type Layer } from './rig';
import { Stage, type Figure } from './stage';

export async function chooseGrip(dialog: HTMLDialogElement, work: Active, prop: Layer) {
  const at = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#rig-' + id)!;
  const surface = at<HTMLCanvasElement>('holdCanvas');
  const instruction = at('holdStep'),
    status = at('holdResult'),
    choices = at('holdOptions');
  const back = at<HTMLButtonElement>('holdBack'),
    apply = at<HTMLButtonElement>('holdApply');
  const position = at<HTMLInputElement>('holdTime');
  const change = at<HTMLButtonElement>('holdChange');
  const support = work.figure.structure.bindings.get(prop.id)?.role === 'stationary';
  const prompts = [support ? '选中扶在这里的手' : '选中一只握物的手', '选中与这只手相连的袖口或前臂'];
  if (!support) prompts.push('选中另一只手', '选中另一侧袖口或前臂');
  at('holdTitle').textContent = support ? '单手扶稳' : '双手握持';
  apply.textContent = support ? '采用支撑' : '采用握持';
  position.setAttribute('aria-label', support ? '支撑预览时间' : '握持预览时间');
  const ids: string[] = [];
  let choicesNow: Layer[] = [];
  let next: Active | undefined;
  let active: Figure | undefined;
  let revision = 0;
  // A stage can have much more empty page outside the character than
  // painted area. Keep both versions framed on the same hands and object.
  const subjects = candidates(work.figure, prop.id, []);
  if (!support) subjects.push(prop);
  const x = Math.min(...subjects.map((l) => l.x)),
    y = Math.min(...subjects.map((l) => l.y));
  const region = {
    x,
    y,
    w: Math.max(...subjects.map((l) => l.x + l.w)) - x,
    h: Math.max(...subjects.map((l) => l.y + l.h)) - y,
  };
  const stage = new Stage(surface);
  const render = (figure: Figure, time = 0, mark?: string) => {
    if (active !== figure) {
      stage.load(figure);
      stage.focus(region);
      active = figure;
    }
    stage.draw(
      sample(figure.structure.motion, time),
      undefined,
      undefined,
      next ? undefined : new Set([mark ?? prop.id]),
    );
  };
  function compare() {
    if (!next) return;
    const before = change.getAttribute('aria-pressed') === 'true';
    change.textContent = before ? (support ? '查看扶稳后' : '显示握持后') : '查看原动作';
    render(before ? work.figure : next.figure, position.valueAsNumber);
    at('holdClock').textContent = position.value + ' ms';
    position.ariaValueText = position.value + ' 毫秒';
  }
  async function show() {
    const token = ++revision;
    next = undefined;
    back.disabled = !ids.length;
    apply.disabled = true;
    status.classList.remove('warn');
    at('holdTransport').hidden = true;
    choices.replaceChildren();
    choicesNow = [];
    if (ids.length === prompts.length) {
      instruction.textContent = support ? '检查手掌和袖口' : '核对双手和袖口';
      status.textContent = '正在试放…';
      const pairs: GripPair[] = [{ hand: ids[0], cuff: ids[1] }];
      if (!support) pairs.push({ hand: ids[2], cuff: ids[3] });
      try {
        const settings = gripBinding(work.figure, prop.id, pairs);
        const preview = await revise(work, [{ kind: 'bind', layer: prop.id, settings }]);
        if (revision !== token || !dialog.open) return;
        const review = gripReview(preview.figure, prop.id);
        if (!review || review.issue) throw new Error(review?.issue ?? '请检查手、袖口和物件的接触位置。');
        next = preview;
        position.value = '1460';
        at('holdTransport').hidden = false;
        change.setAttribute('aria-pressed', 'false');
        compare();
        const driver = work.figure.structure.bindings.get(prop.id)?.follow;
        status.textContent =
          (support ? '物件留在原地。' : driver ? '将替换这件物品的单层跟随。' : '') +
          '手和袖口相对原动作最多偏移 ' +
          review.correctionPx.toFixed(1) +
          ' 像素。拖动滑块，看看手腕是否贴合，物件背后有没有露底。';
        apply.disabled = false;
      } catch (error) {
        if (token !== revision || !dialog.open) return;
        status.classList.add('warn');
        status.textContent = error instanceof Error ? error.message : '请退一步重新选择。';
      }
      return;
    }
    instruction.textContent = prompts[ids.length];
    choicesNow = candidates(work.figure, prop.id, ids);
    status.textContent = choicesNow.length
      ? '可以在画面上点选，也可以选下方的图层。'
      : '没有符合的独立图层。请先把手和袖口分开绑定。';
    render(work.figure, 0, ids.at(-1));
    for (const l of choicesNow) {
      const pick = document.createElement('button');
      pick.type = 'button';
      const icon = canvas(72, 72);
      const factor = 68 / Math.max(l.w, l.h);
      const width = l.w * factor,
        height = l.h * factor;
      icon.getContext('2d')!.drawImage(l.texture, (72 - width) / 2, (72 - height) / 2, width, height);
      const text = document.createElement('span');
      text.textContent = l.name;
      pick.append(icon, text);
      pick.onmouseenter = pick.onfocus = () => render(work.figure, 0, l.id);
      pick.onclick = () => choose(l.id);
      choices.append(pick);
    }
  }
  function choose(id?: string) {
    if (!id || !choicesNow.some((l) => l.id === id)) {
      if (choicesNow.length) status.textContent = '这里不是当前要选的部位，请试试旁边的图层。';
      return;
    }
    ids.push(id);
    void show();
  }
  surface.onclick = (e) => {
    if (!choicesNow.length) return;
    const box = surface.getBoundingClientRect();
    choose(stage.pick((e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height));
  };
  back.onclick = () => {
    ids.pop();
    void show();
  };
  change.onclick = () => {
    change.setAttribute('aria-pressed', String(change.getAttribute('aria-pressed') !== 'true'));
    compare();
  };
  position.max = String(duration);
  position.oninput = compare;
  dialog.returnValue = '';
  at('holdName').textContent = prop.name;
  try {
    dialog.showModal();
    await show();
    await new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
    return dialog.returnValue === 'apply' && !apply.disabled ? next : undefined;
  } finally {
    revision++;
    stage.dispose();
    surface.replaceWith(surface.cloneNode(false));
    choices.replaceChildren();
    surface.onclick = back.onclick = change.onclick = null;
    position.oninput = null;
  }
}
