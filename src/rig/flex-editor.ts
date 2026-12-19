import { contactMap, contactSites, previewFlex } from './flex-options';
import type { Active } from './project';
import { duration, maxFlexPins, sample, type Layer } from './rig';
import { Stage } from './stage';

export async function chooseFlex(dialog: HTMLDialogElement, work: Active, item: Layer) {
  const sites = contactSites(work.figure, item);
  if (new Set(sites.map((s) => s.target)).size < 2)
    throw new Error('没有找到两个能牵住这件物品的图层。请先检查接触处的分层。');
  const { image, marks, dots, draw } = contactMap(work.figure, item, sites);
  const at = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#rig-' + id)!;
  const surface = at<HTMLCanvasElement>('holdCanvas'),
    transport = at('holdTransport'),
    options = at('holdOptions');
  const back = at<HTMLButtonElement>('holdBack'),
    apply = at<HTMLButtonElement>('holdApply');
  const time = at<HTMLInputElement>('holdTime'),
    change = at<HTMLButtonElement>('holdChange');
  const status = at('holdResult');
  const selected = new Set<number>();
  const saved = work.figure.structure.bindings.get(item.id)?.flex;
  for (const s of sites)
    if (saved?.some((p) => p.target === s.target && p.point[0] === s.point[0] && p.point[1] === s.point[1]))
      selected.add(s.number);
  const chosen = () => sites.filter((s) => selected.has(s.number));
  let proposal: Active | undefined;
  let stage: Stage | undefined;
  const picks = sites.map((site) => {
    const button = document.createElement('button');
    button.type = 'button';
    const badge = document.createElement('b'),
      label = document.createElement('span');
    badge.textContent = String(site.number);
    label.textContent = site.name;
    button.append(badge, label);
    button.onclick = () => toggle(site.number);
    return button;
  });
  function toggle(n: number) {
    if (!selected.delete(n)) {
      if (selected.size >= maxFlexPins) {
        status.textContent = '最多保留 ' + maxFlexPins + ' 个牵引点。点一下已选点即可取消。';
        return;
      }
      selected.add(n);
    }
    pick();
  }
  function pick() {
    proposal = undefined;
    image.hidden = options.hidden = false;
    surface.hidden = transport.hidden = true;
    back.disabled = true;
    back.hidden = true;
    at('holdStep').textContent = '选择实际牵住的地方';
    status.classList.remove('warn');
    status.textContent = '选中手指、袖口或固定端的接触点。重叠但可以滑动的地方请留空。';
    apply.type = 'button';
    apply.textContent = '试放';
    apply.disabled = new Set(chosen().map((s) => s.target)).size < 2;
    for (let i = 0; i < sites.length; i++)
      picks[i].setAttribute('aria-pressed', String(selected.has(sites[i].number)));
    draw(selected);
  }
  function compare() {
    if (!proposal || !stage) return;
    const before = change.getAttribute('aria-pressed') === 'true';
    change.textContent = before ? '查看牵引后' : '查看原动作';
    const figure = before ? work.figure : proposal.figure;
    stage.draw(sample(figure.structure.motion, time.valueAsNumber));
    at('holdClock').textContent = time.value + ' ms';
    time.ariaValueText = time.value + ' 毫秒';
  }
  function load() {
    if (!proposal) return;
    stage ??= new Stage(surface);
    stage.load(change.getAttribute('aria-pressed') === 'true' ? work.figure : proposal.figure);
    stage.focus(item);
    compare();
  }
  let busy = false,
    closed = false;
  apply.onclick = async (e) => {
    if (proposal) return;
    e.preventDefault();
    if (busy) return;
    busy = true;
    apply.disabled = true;
    for (const b of picks) b.disabled = true;
    try {
      const { next, review } = await previewFlex(work, item, chosen());
      if (closed || !dialog.open) return;
      proposal = next;
      image.hidden = options.hidden = true;
      surface.hidden = transport.hidden = back.hidden = back.disabled = false;
      back.textContent = '重选';
      at('holdStep').textContent = '对照松紧和接缝';
      status.classList.remove('warn');
      status.textContent =
        '只带动这件物品。接触点最大偏差 ' +
        review.separationPx.toFixed(2) +
        ' 像素。拖动滑块看看动作中有没有穿过手指或拉断。';
      time.value = '1460';
      change.setAttribute('aria-pressed', 'false');
      load();
      apply.type = 'submit';
      apply.textContent = '采用牵引';
    } catch (e) {
      if (closed || !dialog.open) return;
      pick();
      status.classList.add('warn');
      status.textContent = e instanceof Error ? e.message : '这组接触点无法保持，请调整选点。';
    } finally {
      busy = false;
      if (!closed) {
        apply.disabled = false;
        for (const b of picks) b.disabled = false;
      }
    }
  };
  image.onclick = (e) => {
    if (busy) return;
    const r = image.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * image.width,
      y = ((e.clientY - r.top) / r.height) * image.height;
    const near = sites
      .map((s, i) => ({
        site: s.number,
        d: Math.min(...[dots[i], marks[i]].map(([u, v]) => Math.hypot(x - u, y - v))),
      }))
      .sort((a, b) => a.d - b.d)[0];
    if (near.d <= 36) toggle(near.site);
  };
  change.onclick = () => {
    change.setAttribute('aria-pressed', String(change.getAttribute('aria-pressed') !== 'true'));
    load();
  };
  back.onclick = pick;
  time.max = String(duration);
  time.oninput = compare;
  time.setAttribute('aria-label', '牵引预览时间');
  image.setAttribute('aria-label', '原画上的接触点，可在列表中选择对应编号');
  image.className = 'contact-map';
  surface.before(image);
  options.replaceChildren(...picks);
  at('holdTitle').textContent = '多点牵引';
  at('holdName').textContent = item.name;
  dialog.returnValue = '';
  try {
    dialog.showModal();
    pick();
    await new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
    return dialog.returnValue === 'apply' ? proposal : undefined;
  } finally {
    closed = true;
    image.remove();
    stage?.dispose();
    surface.hidden = false;
    if (stage) surface.replaceWith(surface.cloneNode(false));
    back.hidden = options.hidden = false;
    back.textContent = '上一步';
    options.replaceChildren();
    apply.type = 'submit';
    apply.onclick = back.onclick = change.onclick = null;
    time.oninput = null;
  }
}
