import { addScenePiece } from './backdrop';
import { patch } from './agent/patch';
import type { Active } from './project';
import { duration, sample, type Layer, type Point, type Structure } from './rig';
import { Stage, type Figure } from './stage';

export type ScenePiece = { work: Active; contours: Point[][] };
const line = (points: Point[]) => 'M' + points.map(([x, y]) => x + ' ' + y).join('L');

export function canTrimPiece({ additions, bindings }: Structure, id: string) {
  return !!additions.get(id)?.scenePiece && bindings.get(id)?.role === 'stationary';
}

// The eraser fills nonzero paths in document coordinates. Keep overlapping
// outlines additive even if the artist traced them in opposite directions.
export function eraseOutline(layer: Layer, contours: Point[][]) {
  return contours
    .map((points) => {
      const area = points.reduce((a, [x, y], i) => {
        const [u, v] = points[(i + 1) % points.length];
        return a + x * v - y * u;
      }, 0);
      const placed = points.map(([x, y]): Point => [
        layer.x + (x * layer.w) / layer.texture.width,
        layer.y + (y * layer.h) / layer.texture.height,
      ]);
      return line(area < 0 ? placed.reverse() : placed) + 'Z';
    })
    .join(' ');
}

export async function chooseScenePiece(
  dialog: HTMLDialogElement,
  base: Active,
  target: { source: HTMLCanvasElement; prior?: ScenePiece } | { erase: Figure['parts'][number] },
  ms: number,
): Promise<ScenePiece | undefined> {
  const at = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#rig-piece' + id)!;
  const paper = at<HTMLCanvasElement>('Source'),
    view = at<HTMLCanvasElement>('View'),
    time = at<HTMLInputElement>('Time'),
    message = at('Message'),
    back = at<HTMLButtonElement>('Back'),
    close = at<HTMLButtonElement>('Close'),
    solo = at<HTMLButtonElement>('Solo'),
    apply = at<HTMLButtonElement>('Apply');
  const erase = 'erase' in target ? target.erase.layer : undefined;
  const source = 'erase' in target ? target.erase.map : target.source;
  const prior = 'erase' in target ? undefined : target.prior;
  dialog.toggleAttribute('data-erase', !!erase);
  at('Title').textContent = erase ? '修整静物 · ' + erase.name : '圈选静物';
  at('Effect').textContent = erase ? '只擦除这一层中标红的笔触。' : '在圈内再圈一块可镂空。';
  paper.setAttribute('aria-label', erase ? '圈出要从这一层擦掉的部分' : '在原画上圈选静物');
  apply.textContent = erase ? '确认擦除' : '保留静物';
  const { width, height } = source;
  paper.width = width;
  paper.height = height;
  const ctx = paper.getContext('2d')!;
  const stage = new Stage(view);
  const contours = prior?.contours.slice() ?? [];
  const names = new Set(base.page.layers.map((l) => l.name));
  let name = '场景静物';
  for (let i = 2; names.has(name); i++) name = '场景静物 ' + i;
  let draft: Point[] = [];
  let cursor: Point | undefined;
  let gesture: { id: number; start: Point; offset: number } | undefined;
  let preview = prior?.work;
  let loaded: Figure | undefined;
  let request = 0;
  const path = () =>
    erase ? eraseOutline(erase, contours) : contours.map((points) => line(points) + 'Z').join(' ');
  const scale = () => width / paper.getBoundingClientRect().width;
  const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) / scale();
  function draw() {
    const figure = preview?.figure ?? base.figure;
    if (figure !== loaded) {
      stage.load(figure, 1536);
      stage.focus('page');
      loaded = figure;
    }
    const isolated = !!preview && solo.getAttribute('aria-pressed') === 'true';
    time.disabled = isolated;
    stage.draw(
      sample(figure.structure.motion, time.valueAsNumber),
      undefined,
      isolated ? (erase?.id ?? figure.structure.order[0]) : undefined,
    );
    time.ariaValueText = time.value + ' 毫秒';
  }
  function mark() {
    const unit = scale();
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0);
    const bounds = new Path2D();
    if (erase) {
      const sx = width / erase.w,
        sy = height / erase.h;
      bounds.addPath(new Path2D(path()), new DOMMatrix([sx, 0, 0, sy, -erase.x * sx, -erase.y * sy]));
      ctx.save();
      ctx.beginPath();
      ctx.rect(-erase.x * sx, -erase.y * sy, base.page.w * sx, base.page.h * sy);
      ctx.clip();
      ctx.globalCompositeOperation = 'source-atop';
      ctx.fillStyle = '#ff423fbd';
      ctx.fill(bounds);
      ctx.restore();
    } else if (contours.length) {
      bounds.addPath(new Path2D(path()));
      const outside = new Path2D(bounds);
      outside.rect(0, 0, width, height);
      ctx.fillStyle = '#080b11ac';
      ctx.fill(outside, 'evenodd');
    }
    if (draft.length) {
      bounds.addPath(new Path2D(line(draft)));
      bounds.moveTo(draft[0][0] + 4 * unit, draft[0][1]);
      bounds.arc(...draft[0], 4 * unit, 0, Math.PI * 2);
    }
    if (cursor) {
      const [x, y] = cursor;
      bounds.moveTo(x - 7 * unit, y);
      bounds.lineTo(x + 7 * unit, y);
      bounds.moveTo(x, y - 7 * unit);
      bounds.lineTo(x, y + 7 * unit);
    }
    ctx.lineJoin = 'round';
    for (const [color, size] of [
      ['#101820', 3],
      [erase ? '#ff9d8c' : '#9fffe6', 1.5],
    ] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = size * unit;
      ctx.stroke(bounds);
    }
    back.disabled = !draft.length && !contours.length;
    close.disabled = draft.length < 3;
    solo.disabled = !preview;
    apply.disabled = !preview || !!draft.length;
  }
  async function update() {
    const token = ++request;
    preview = undefined;
    message.classList.remove('warn');
    message.textContent = contours.length ? '正在试放…' : '';
    mark();
    try {
      if (contours.length) {
        const proposed = erase
          ? await patch(base, erase, path(), { mode: 'erase' })
          : await addScenePiece(base, source, name, path());
        if (request !== token || !dialog.open) return;
        if (erase) {
          const issue = proposed.figure.issues.find((m) => !base.figure.issues.includes(m));
          if (issue) throw new Error(issue);
        }
        preview = proposed;
      }
      if (!preview) solo.setAttribute('aria-pressed', 'false');
      message.textContent = '';
      draw();
    } catch (error) {
      if (request !== token || !dialog.open) return;
      preview = undefined;
      solo.setAttribute('aria-pressed', 'false');
      message.classList.add('warn');
      message.textContent = error instanceof Error ? error.message : '这处暂时无法修改。请退回重新圈选。';
      draw();
    }
    mark();
  }
  function finish() {
    if (draft.length < 3) return;
    contours.push(draft);
    draft = [];
    void update();
  }
  function undo() {
    if (draft.length) {
      draft.pop();
      mark();
    } else if (contours.pop()) void update();
  }
  const fit = (x: number, y: number): Point => [
    Math.max(0, Math.min(width, Math.round(x))),
    Math.max(0, Math.min(height, Math.round(y))),
  ];
  function point(e: PointerEvent) {
    const rect = paper.getBoundingClientRect();
    return fit(
      ((e.clientX - rect.left) * width) / rect.width,
      ((e.clientY - rect.top) * height) / rect.height,
    );
  }
  paper.onpointerdown = (e) => {
    if (gesture || e.button !== 0 || !e.isPrimary) return;
    paper.setPointerCapture(e.pointerId);
    gesture = { id: e.pointerId, start: point(e), offset: draft.length };
    cursor = undefined;
  };
  paper.onpointermove = (e) => {
    if (gesture?.id !== e.pointerId) return;
    const p = point(e);
    const started = draft.length > gesture.offset;
    if (distance(started ? draft.at(-1)! : gesture.start, p) < 5) return;
    if (!started) draft.push(gesture.start);
    draft.push(p);
    mark();
  };
  paper.onpointerup = (e) => {
    if (gesture?.id !== e.pointerId) return;
    const dragged = draft.length > gesture.offset;
    gesture = undefined;
    const p = point(e);
    // Adjacent corners of a narrow slat can be just a few screen pixels
    // apart. Only a return to the first source pixel closes a tapped path.
    if (draft.length >= 3 && !distance(draft[0], p)) return finish();
    if (!draft.length || distance(draft.at(-1)!, p)) draft.push(p);
    if (dragged && draft.length >= 3) finish();
    else mark();
  };
  paper.onpointercancel = (e) => {
    if (gesture?.id !== e.pointerId) return;
    draft.length = gesture.offset;
    gesture = undefined;
    mark();
  };
  paper.onkeydown = (e) => {
    if (gesture) return;
    const [x, y] = cursor ?? draft.at(-1) ?? [width / 2, height / 2];
    const step = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowLeft') cursor = fit(x - step, y);
    else if (e.key === 'ArrowRight') cursor = fit(x + step, y);
    else if (e.key === 'ArrowUp') cursor = fit(x, y - step);
    else if (e.key === 'ArrowDown') cursor = fit(x, y + step);
    else if (e.key === ' ') {
      if (!e.repeat) draft.push(fit(x, y));
    } else if (e.key === 'Enter') finish();
    else if (e.key === 'Backspace') undo();
    else return;
    e.preventDefault();
    mark();
  };
  back.onclick = undo;
  close.onclick = finish;
  solo.onclick = () => {
    solo.setAttribute('aria-pressed', String(solo.getAttribute('aria-pressed') !== 'true'));
    draw();
  };
  time.max = String(duration);
  time.valueAsNumber = ms;
  time.oninput = draw;
  try {
    solo.setAttribute('aria-pressed', 'false');
    message.classList.remove('warn');
    message.textContent = '';
    dialog.returnValue = 'cancel';
    dialog.showModal();
    draw();
    mark();
    await new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
    return dialog.returnValue === 'apply' && preview && !apply.disabled
      ? { work: preview, contours }
      : undefined;
  } finally {
    request++;
    stage.dispose();
    paper.width = paper.height = 1;
    paper.replaceWith(paper.cloneNode(false));
    view.replaceWith(view.cloneNode(false));
    back.onclick = close.onclick = solo.onclick = time.oninput = null;
  }
}
