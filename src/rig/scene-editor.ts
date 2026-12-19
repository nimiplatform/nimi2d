import { addScenePiece } from './backdrop';
import type { Active } from './project';
import { duration, sample, type Point } from './rig';
import { Stage, type Figure } from './stage';

export type ScenePiece = { work: Active; contours: Point[][] };
const line = (points: Point[]) => 'M' + points.map(([x, y]) => x + ' ' + y).join('L');

export async function chooseScenePiece(
  dialog: HTMLDialogElement,
  base: Active,
  source: HTMLCanvasElement,
  ms: number,
  prior?: ScenePiece,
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
  const path = () => contours.map((points) => line(points) + 'Z').join(' ');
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
      isolated ? figure.structure.order[0] : undefined,
    );
    time.ariaValueText = time.value + ' 毫秒';
  }
  function mark() {
    const unit = scale();
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0);
    const bounds = new Path2D(path());
    if (contours.length) {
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
      ['#9fffe6', 1.5],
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
        const proposed = await addScenePiece(base, source, name, path());
        if (request !== token || !dialog.open) return;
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
      message.textContent = error instanceof Error ? error.message : '这处暂时无法保留。请退回重新圈选。';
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
