import { previewSpill } from './agent/fringe';
import { canvas } from './artwork';
import { pack } from './document';
import type { Active } from './project';
import { restPose, type Box, type Point } from './rig';
import { Stage } from './stage';

export function fringeGrid(sheet: ImageBitmap, panel: [number, number, number, number][]) {
  const grid = document.createElement('div');
  grid.className = 'fringe-grid';
  for (const [column, box] of panel.entries()) {
    const item = document.createElement('figure');
    const caption = document.createElement('figcaption');
    caption.textContent = ['深底 · 当前', '深底 · 调整后', '浅底 · 当前', '浅底 · 调整后'][column];
    const tile = canvas(box[2], box[3]);
    tile.getContext('2d')!.drawImage(sheet, ...box, 0, 0, tile.width, tile.height);
    item.append(caption, tile);
    grid.append(item);
  }
  return grid;
}

export async function chooseSpill(
  dialog: HTMLDialogElement,
  work: Active,
  source: HTMLCanvasElement,
  layer: string,
  area: Box,
) {
  const at = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#rig-spill' + id)!;
  const keep = at<HTMLCanvasElement>('Keep'),
    remove = at<HTMLCanvasElement>('Remove'),
    pick = at('Pick'),
    panes = at('Panes'),
    status = at('Message'),
    retry = at<HTMLButtonElement>('Retry'),
    apply = at<HTMLButtonElement>('Apply');
  const events = new AbortController();
  const { signal } = events;
  let revision = 0;
  let next: Active | undefined;
  const marks: [Point?, Point?] = [];
  const reset: (() => void)[] = [];
  function choose() {
    marks.length = 0;
    next = undefined;
    apply.disabled = true;
    panes.replaceChildren();
    pick.hidden = false;
    retry.hidden = true;
    status.classList.remove('warn');
    status.textContent = '框内请留一块干净的背景。用方向键移动，空格或回车取色。';
    keep.focus({ preventScroll: true });
    reset.forEach((draw) => draw());
  }
  async function compare() {
    const [front, back] = marks;
    if (!front || !back) return;
    const token = ++revision;
    const stale = () => !dialog.open || signal.aborted || token !== revision;
    status.classList.remove('warn');
    status.textContent = '正在对照深浅底…';
    try {
      const result = await previewSpill(work, source, layer, { area, keep: front, remove: back });
      if (stale()) return;
      pack(result.next);
      const sheet = await createImageBitmap(new Blob([result.sample], { type: 'image/png' }));
      try {
        if (stale()) return;
        panes.replaceChildren(fringeGrid(sheet, result.panels[0]));
      } finally {
        sheet.close();
      }
      next = result.next;
      pick.hidden = true;
      retry.hidden = apply.disabled = false;
      status.textContent = '只调整框内的颜色和透明度。请核对轮廓和高光。';
      retry.focus({ preventScroll: true });
    } catch (error) {
      if (stale()) return;
      status.classList.add('warn');
      status.textContent = error instanceof Error ? error.message : '无法预览，请重新取色。';
    }
  }
  // Keep both pickers aligned to the same resting artwork coordinates.
  function picker(input: HTMLCanvasElement, image: HTMLCanvasElement, index: 0 | 1) {
    const scale = 1024 / Math.max(area.w, area.h);
    input.width = Math.max(1, Math.round(area.w * scale));
    input.height = Math.max(1, Math.round(area.h * scale));
    const patch = canvas(input.width, input.height);
    const p = patch.getContext('2d')!;
    const sx = image.width / work.page.w,
      sy = image.height / work.page.h;
    p.imageSmoothingEnabled = false;
    p.drawImage(image, area.x * sx, area.y * sy, area.w * sx, area.h * sy, 0, 0, patch.width, patch.height);
    const ctx = input.getContext('2d')!;
    const fit = (x: number, y: number): Point => [
      Math.min(area.x + area.w - 1, Math.max(area.x, Math.floor(x))),
      Math.min(area.y + area.h - 1, Math.max(area.y, Math.floor(y))),
    ];
    let cursor = fit(area.x + area.w / 2, area.y + area.h / 2);
    function mark() {
      if (!dialog.open || pick.hidden) return;
      ctx.clearRect(0, 0, input.width, input.height);
      ctx.drawImage(patch, 0, 0);
      const width = input.getBoundingClientRect().width;
      if (!width || (!marks[index] && !input.matches(':focus-visible'))) return;
      const unit = input.width / width;
      const [x, y] = cursor;
      const sampled = marks[index] === cursor;
      ctx.save();
      ctx.translate(
        ((x - area.x + 0.5) * input.width) / area.w,
        ((y - area.y + 0.5) * input.height) / area.h,
      );
      ctx.scale(unit, unit);
      ctx.beginPath();
      ctx.arc(0, 0, 8, 0, Math.PI * 2);
      if (!sampled) {
        ctx.moveTo(-5, 0);
        ctx.lineTo(5, 0);
        ctx.moveTo(0, -5);
        ctx.lineTo(0, 5);
      }
      ctx.lineWidth = 4;
      ctx.strokeStyle = '#11161c';
      ctx.stroke();
      ctx.lineWidth = 2;
      ctx.strokeStyle = sampled ? (index ? '#ffb097' : '#9fffe6') : '#fff';
      ctx.stroke();
      ctx.restore();
    }
    function set() {
      marks[index] = cursor;
      mark();
      if (!marks[0] || !marks[1]) {
        (marks[0] ? remove : keep).focus({ preventScroll: true });
        status.textContent = marks[0]
          ? '在原画上点背景，或点要去掉的残留底色。'
          : '在当前图层清晰可见的实色上取前景色。';
      } else void compare();
    }
    reset.push(mark);
    input.addEventListener('focus', mark, { signal });
    input.addEventListener('blur', mark, { signal });
    input.addEventListener(
      'click',
      (e) => {
        const rect = input.getBoundingClientRect();
        cursor = fit(
          area.x + ((e.clientX - rect.left) * area.w) / rect.width,
          area.y + ((e.clientY - rect.top) * area.h) / rect.height,
        );
        set();
      },
      { signal },
    );
    input.addEventListener(
      'keydown',
      (e) => {
        const [x, y] = cursor,
          step = e.shiftKey ? 10 : 1;
        if (e.key === 'ArrowLeft') cursor = fit(x - step, y);
        else if (e.key === 'ArrowRight') cursor = fit(x + step, y);
        else if (e.key === 'ArrowUp') cursor = fit(x, y - step);
        else if (e.key === 'ArrowDown') cursor = fit(x, y + step);
        else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (!e.repeat) set();
          return;
        } else return;
        e.preventDefault();
        marks[index] = undefined;
        revision++;
        status.classList.remove('warn');
        status.textContent = '空格或回车确认取色，按住 Shift 加速移动。';
        mark();
      },
      { signal },
    );
  }
  try {
    const surface = canvas(1, 1),
      stage = new Stage(surface);
    try {
      stage.load(work.figure);
      stage.draw(restPose(work.figure.structure.motion));
      picker(keep, surface, 0);
    } finally {
      stage.dispose();
    }
    picker(remove, source, 1);
    retry.onclick = choose;
    dialog.returnValue = 'cancel';
    dialog.showModal();
    choose();
    await new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
    return dialog.returnValue === 'apply' && !apply.disabled ? next : undefined;
  } finally {
    events.abort();
    retry.onclick = null;
    panes.replaceChildren();
    keep.width = keep.height = remove.width = remove.height = 1;
  }
}
