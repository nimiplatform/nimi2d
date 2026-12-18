import { faceOf, faceWindow, featureEdits, SelectionProblem } from './agent/portrait';
import { canvas } from './artwork';
import { revise, type Active } from './project';
import { neutral, operations, type Box, type Point } from './rig';
import { Stage, type Figure } from './stage';

export function extractedEye(work: Active, id: string) {
  return work.figure.parts.find(
    ({ layer, lens }) =>
      work.figure.structure.redraws.get(layer.id)?.fromSelection &&
      lens?.some((p) => p.joint.role === 'iris') &&
      (layer.id === id || lens.some((p) => p.layer.id === id)),
  );
}

// Use the pre-cut face from the project. Reopening an NRIG needs neither the
// production job nor a new copy of the original uploaded photograph.
export function irisSource(work: Active, eye: Figure['parts'][number]) {
  const face = faceOf(work);
  const original = work.original.page.layers.find((p) => p.id === face.id);
  if (!original) throw new Error('找不到分层时的原稿，请先核对脸部图层。');
  const { w, h } = work.page;
  const source = canvas(w, h);
  const g = source.getContext('2d')!;
  // The source is determined by how this eye was drawn, not by the
  // currently selected resting pose, which the artist can change.
  const opened = work.doc.past.some(
    (edit) =>
      edit.kind === 'group' &&
      edit.changes.some((op) => op.kind === 'motion' && op.motion.closedAtRest) &&
      edit.changes.some((op) => op.kind === 'redraw' && op.fromSelection && op.layer === eye.layer.id),
  );
  if (!opened) {
    g.drawImage(original.texture, original.x, original.y, original.w, original.h);
    return source;
  }
  // Reconstruct the first accepted opening from archived unshaded paint.
  // Later gaze adjustments and colour edits must not become the next source.
  g.drawImage(face.texture, face.x, face.y, face.w, face.h);
  const ids = new Set([eye.layer.id, ...(eye.lens ?? []).map((p) => p.layer.id)]);
  for (const part of work.figure.parts)
    if (part.joint.role === 'lash' && part.joint.dir === eye.joint.dir) ids.add(part.layer.id);
  for (const op of operations(work.doc.past)) {
    if (op.kind !== 'redraw' || !op.fromSelection || !ids.delete(op.layer)) continue;
    const ink = work.textures.get(op.digest);
    if (!ink) throw new Error('缺少已保存的睁眼笔触。');
    g.drawImage(ink, ...op.bounds);
  }
  if (ids.size) throw new Error('找不到完整的睁眼图层，请检查当前眼睛。');
  return source;
}

export async function chooseIris(dialog: HTMLDialogElement, work: Active, eye: Figure['parts'][number]) {
  const crop = faceWindow(faceOf(work), work.page.w, work.page.h);
  const source = irisSource(work, eye);
  const at = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#rig-' + id)!;
  const input = at<HTMLCanvasElement>('irisSource');
  const result = at<HTMLCanvasElement>('irisView');
  const slider = at<HTMLInputElement>('irisGaze');
  const confirm = at<HTMLButtonElement>('irisApply');
  const compare = at<HTMLButtonElement>('irisCompare');
  const status = at('irisMessage');
  const box = eye.layer;
  const side = eye.joint.dir > 0 ? 'viewerRightIris' : 'viewerLeftIris';
  const frame = {
    x: box.x - box.w * 0.25,
    y: box.y - box.h * 0.5,
    w: box.w * 1.5,
    h: box.h * 2,
  };
  input.width = 900;
  input.height = Math.round((900 * frame.h) / frame.w);
  const ctx = input.getContext('2d')!;
  ctx.scale(input.width / frame.w, input.height / frame.h);
  ctx.translate(-frame.x, -frame.y);
  const stage = new Stage(result);
  const bounds = eye.lens!.find((p) => p.joint.role === 'iris')!.layer;
  let selection: Box = bounds;
  let start: Point | undefined, candidate: Active | undefined, loaded: Figure | undefined;
  let revision = 0;

  function mark() {
    ctx.clearRect(frame.x, frame.y, frame.w, frame.h);
    ctx.drawImage(source, 0, 0);
    const { x, y, w, h } = selection;
    for (const [color, width] of [
      ['#20282f', 6],
      ['#99ffe6', 3],
    ] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = (width * frame.w) / input.width;
      ctx.strokeRect(x, y, w, h);
    }
  }
  function preview() {
    const prior = compare.getAttribute('aria-pressed') === 'true';
    compare.textContent = prior ? '查看校准后' : '对照原眼神';
    const shown = !candidate || prior ? work.figure : candidate.figure;
    if (loaded !== shown) {
      stage.load(shown);
      const { x, y, w, h } = box;
      stage.focus({ x: x - w / 2, y: y - h, w: w * 2, h: h * 3 });
      loaded = shown;
    }
    stage.draw({ ...neutral, gaze: slider.valueAsNumber });
  }
  function change(text: string) {
    revision++;
    compare.disabled = confirm.disabled = true;
    compare.setAttribute('aria-pressed', 'false');
    candidate = undefined;
    status.textContent = text;
    status.classList.remove('warn');
    mark();
    preview();
  }
  async function propose() {
    change('正在核对原画中的眼球…');
    const token = revision;
    const { x, y, w, h } = selection;
    const bounds = [
      (y - crop.y) / crop.h,
      (x - crop.x) / crop.w,
      (y + h - crop.y) / crop.h,
      (x + w - crop.x) / crop.w,
    ].map((t) => Math.round(t * 1000));
    try {
      const edits = await featureEdits(work, source, { [side]: bounds });
      const next = await revise(work, edits);
      if (revision !== token || !dialog.open) return;
      candidate = next;
      preview();
      status.textContent = '拖动视线，检查虹膜是否跟随。另一只眼和原动作保持不变。';
      compare.disabled = confirm.disabled = false;
    } catch (e) {
      if (revision !== token || !dialog.open) return;
      status.classList.add('warn');
      status.textContent =
        e instanceof SelectionProblem && !e.message.startsWith('viewer')
          ? e.message
          : '请框住完整的虹膜，避开眼白、眼角和眉毛。';
    }
  }
  function point(e: PointerEvent): Point {
    const r = input.getBoundingClientRect();
    return [
      frame.x + frame.w * Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      frame.y + frame.h * Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    ];
  }
  function extend(e: PointerEvent) {
    if (!start || !input.hasPointerCapture(e.pointerId)) return;
    const [x, y] = point(e);
    selection = {
      x: Math.min(x, start[0]),
      y: Math.min(y, start[1]),
      w: Math.abs(x - start[0]),
      h: Math.abs(y - start[1]),
    };
    mark();
  }
  const events = new AbortController();
  const options = { signal: events.signal };
  input.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button !== 0 || start) return;
      start = point(e);
      input.setPointerCapture(e.pointerId);
      change('松开以预览这只眼睛。');
      extend(e);
    },
    options,
  );
  input.addEventListener('pointermove', extend, options);
  input.addEventListener(
    'pointerup',
    (e) => {
      if (!start || !input.hasPointerCapture(e.pointerId)) return;
      extend(e);
      start = undefined;
      void propose();
    },
    options,
  );
  input.addEventListener(
    'lostpointercapture',
    () => {
      if (!start) return;
      start = undefined;
      selection = bounds;
      change('已取消框选。');
    },
    options,
  );
  input.addEventListener(
    'keydown',
    (e) => {
      if (start || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft');
      const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp');
      const { x, y, w, h } = selection;
      const next = e.shiftKey ? { x, y, w: w + dx, h: h + dy } : { x: x + dx, y: y + dy, w, h };
      if (
        next.w < 1 ||
        next.h < 1 ||
        next.x < frame.x ||
        next.y < frame.y ||
        next.x + next.w > frame.x + frame.w ||
        next.y + next.h > frame.y + frame.h
      )
        return;
      selection = next;
      void propose();
    },
    options,
  );
  slider.value = '0';
  slider.addEventListener('input', preview, options);
  compare.addEventListener(
    'click',
    () => {
      compare.setAttribute('aria-pressed', String(compare.getAttribute('aria-pressed') !== 'true'));
      preview();
    },
    options,
  );
  at('irisTitle').textContent = '校准角色的' + (eye.joint.dir > 0 ? '左眼' : '右眼');
  dialog.returnValue = '';
  try {
    dialog.showModal();
    change('框线标出了当前会移动的部分。请在睁眼图上拖框选中虹膜。');
    await new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
    if (dialog.returnValue === 'apply' && !confirm.disabled) return candidate;
  } finally {
    revision++;
    events.abort();
    stage.dispose();
    result.replaceWith(result.cloneNode(false));
    input.width = 1;
  }
}
