import { faceOf, featureEdits, SelectionProblem } from './agent/portrait';
import { eyeGrid, type EyeGrid } from './agent/eye-grid';
import { openingPaint, studyPixels } from './agent/painted-iris';
import { recutEye } from './agent/recut-eye';
import { canvas } from './artwork';
import { irisPreview, reviewIrises, type IrisReview } from './iris-review';
import { paintedEye, revise, type Active } from './project';
import type { Box, Point } from './rig';
import type { Figure } from './stage';

export function extractedEye(work: Active, id: string) {
  return work.figure.parts.find(
    ({ layer, lens }) =>
      work.figure.structure.redraws.get(layer.id)?.fromSelection &&
      lens?.some((p) => p.joint.role === 'iris') &&
      (layer.id === id || lens.some((p) => p.layer.id === id)),
  );
}

// Snap pointer drags outwards on the grid the author can actually see.
export function irisPixels(box: Box): Box {
  const x = Math.floor(box.x),
    y = Math.floor(box.y);
  return { x, y, w: Math.ceil(box.x + box.w) - x, h: Math.ceil(box.y + box.h) - y };
}

export function irisSource(
  work: Active,
  eye: Figure['parts'][number],
  reference?: HTMLCanvasElement,
): { source: HTMLCanvasElement; grid?: EyeGrid } {
  const painted = paintedEye(work, eye.layer.id);
  if (reference && !painted) return { source: reference };
  const face = faceOf(work);
  const original = work.original.page.layers.find((p) => p.id === face.id);
  if (!original) throw new Error('找不到分层时的原稿，请先核对脸部图层。');
  if (!painted) {
    const source = canvas(work.page.w, work.page.h);
    source.getContext('2d')!.drawImage(original.texture, original.x, original.y, original.w, original.h);
    return { source };
  }
  // Frame just this eye at the resolution of its original study. Do not
  // enlarge the whole document or resample the iris through the face.
  const paint = openingPaint(work, eye);
  const white = paint.find((part) => part.id === eye.layer.id)!;
  const { width, height } = white.texture;
  const dx = Math.ceil(width / 4),
    dy = Math.ceil(height / 2);
  const source = canvas(width + 2 * dx, height + 2 * dy);
  const area = eyeGrid(white, white.texture).toPage({ x: -dx, y: -dy, w: source.width, h: source.height });
  const grid = eyeGrid(area, source);
  const g = source.getContext('2d')!;
  const { x, y, w, h } = grid.toPixels(face);
  g.drawImage(face.texture, x, y, w, h);
  for (const part of paint) {
    const box = studyPixels(grid, part);
    g.drawImage(part.texture, box.x, box.y);
  }
  return { source, grid };
}

export async function chooseIris(
  dialog: HTMLDialogElement,
  work: Active,
  eye: Figure['parts'][number],
  reference?: HTMLCanvasElement,
) {
  const { source, grid } = irisSource(work, eye, reference);
  const origin = source === reference ? '原画' : grid ? '睁眼试稿' : '分层稿';
  const at = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#rig-' + id)!;
  const input = at<HTMLCanvasElement>('irisSource');
  const result = at<HTMLCanvasElement>('irisView');
  const slider = at<HTMLInputElement>('irisGaze');
  const confirm = at<HTMLButtonElement>('irisApply');
  const compare = at<HTMLButtonElement>('irisCompare');
  const status = at('irisMessage');
  const box = eye.layer;
  const side = eye.joint.dir > 0 ? 'viewerRight' : 'viewerLeft';
  const whole = at<HTMLButtonElement>('wholeEye');
  const pupil = at<HTMLButtonElement>('irisOnly');
  const reset = at<HTMLButtonElement>('irisReset');
  at('irisTools').hidden = !!grid || !!work.figure.structure.motion.closedAtRest;
  const frame = grid
    ? { x: 0, y: 0, w: source.width, h: source.height }
    : { x: box.x - box.w * 0.25, y: box.y - box.h * 0.5, w: box.w * 1.5, h: box.h * 2 };
  input.width = 900;
  input.height = Math.round((900 * frame.h) / frame.w);
  const ctx = input.getContext('2d')!;
  ctx.scale(input.width / frame.w, input.height / frame.h);
  ctx.translate(-frame.x, -frame.y);
  const display = irisPreview(result);
  const acknowledge = document.createElement('input');
  acknowledge.type = 'checkbox';
  const consent = document.createElement('label');
  consent.append(acknowledge, ' 我已核对调色范围');
  const iris = eye.lens!.find((p) => p.joint.role === 'iris')!.layer;
  const bounds = grid ? studyPixels(grid, iris) : iris;
  let selection: Box = bounds;
  let full = false,
    opening: Box | undefined;
  let start: Point | undefined, candidate: Active | undefined, review: IrisReview | undefined;
  let revision = 0;

  function mark() {
    ctx.clearRect(frame.x, frame.y, frame.w, frame.h);
    if (grid) ctx.drawImage(source, 0, 0);
    else ctx.drawImage(source, 0, 0, work.page.w, work.page.h);
    if (opening && !full) {
      ctx.save();
      ctx.strokeStyle = '#ffe2a6';
      ctx.lineWidth = (3 * frame.w) / input.width;
      ctx.setLineDash([7, 4].map((n) => (n * frame.w) / input.width));
      ctx.strokeRect(opening.x, opening.y, opening.w, opening.h);
      ctx.restore();
    }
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
    const white = compare.getAttribute('aria-pressed') === 'true';
    compare.textContent = white ? '看虹膜分层' : '看眼白分层';
    result.setAttribute(
      'aria-label',
      (candidate ? '校准前后' : '当前') + (white ? '眼白' : '虹膜') + '与注视效果',
    );
    try {
      display.draw(work.figure, candidate?.figure, [box.id], slider.valueAsNumber, white);
      return true;
    } catch {
      candidate = undefined;
      compare.disabled = confirm.disabled = true;
      status.classList.add('warn');
      status.textContent = '眼神预览中断，请关闭后重新校准。';
      return false;
    }
  }
  function change(text: string) {
    revision++;
    compare.disabled = confirm.disabled = true;
    compare.setAttribute('aria-pressed', 'false');
    candidate = undefined;
    review = undefined;
    acknowledge.checked = false;
    confirm.textContent = '采用校准';
    status.textContent = text;
    status.classList.remove('warn');
    mark();
    preview();
  }
  async function propose() {
    if (full) opening = irisPixels(selection);
    change('正在核对虹膜与眼白…');
    const token = revision;
    try {
      const area = irisPixels(selection);
      const placement = grid ? grid.toPage(area) : area;
      const next = opening
        ? await recutEye(work, source, side, opening, full ? undefined : area)
        : await revise(work, await featureEdits(work, source, { [side + 'Iris']: placement }));
      if (revision !== token || !dialog.open) return;
      review = reviewIrises(work.figure, next.figure).find((p) => p.id === box.id);
      if (!opening && !review) throw new SelectionProblem('虹膜分层没有变化。');
      candidate = next;
      if (review?.gazeChanged && slider.valueAsNumber === 0)
        slider.value = String(work.figure.structure.motion.gaze || 1);
      if (!preview()) return;
      if (opening) {
        status.textContent = full
          ? '已重选这只眼睛和睫缘。需要细调瞳仁时，切回「虹膜」继续框选。'
          : '将一起采用新眼睑和虹膜。请拖动滑杆核对眼神。';
        compare.disabled = confirm.disabled = false;
        return;
      }
      if (!review) return;
      const hint = review.layerOnly
        ? '只改变分层，眼神保持原样。'
        : review.gazeChanged
          ? '视线移动的幅度会改变。拖动滑杆对照两版眼神。'
          : '眼睛的外观会改变，视线移动的幅度不变。';
      status.textContent = (review.glintAdded ? '高光可单独编辑。' : '') + hint;
      if (review.layerOnly) confirm.textContent = '采用分层';
      if (review.shadeChanged) {
        status.classList.add('warn');
        status.append('原有调色会落在不同的笔触上。', document.createElement('br'), consent);
      }
      compare.disabled = false;
      confirm.disabled = review.shadeChanged;
    } catch (e) {
      if (revision !== token || !dialog.open) return;
      status.classList.add('warn');
      status.textContent =
        e instanceof SelectionProblem && !e.message.startsWith('viewer')
          ? e.message
          : full
            ? '请框住整只眼睛和睫缘，避开眉毛。'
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
  function selectPart(entire: boolean) {
    full = entire;
    start = undefined;
    selection = full ? (opening ?? box) : bounds;
    pupil.setAttribute('aria-pressed', String(!full));
    whole.setAttribute('aria-pressed', String(full));
    const part = full ? '整眼' : '虹膜';
    input.setAttribute('aria-label', '框选' + origin + '中的' + part);
    change(
      full
        ? '框住这只眼睛和睫缘，避开眉毛。只重选这一侧。'
        : opening
          ? '在虚线框里选虹膜。点「还原选区」可撤回这次整眼重选。'
          : '框线标出了当前会移动的部分。请在睁眼图上拖框选中虹膜。',
    );
  }
  pupil.addEventListener(
    'click',
    () => {
      if (full) selectPart(false);
    },
    options,
  );
  whole.addEventListener(
    'click',
    () => {
      if (!grid && !full) selectPart(true);
    },
    options,
  );
  reset.addEventListener(
    'click',
    () => {
      opening = undefined;
      selectPart(false);
    },
    options,
  );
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
      selection = full ? (opening ?? box) : bounds;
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
  acknowledge.addEventListener(
    'change',
    () => {
      confirm.disabled = !candidate || !acknowledge.checked;
    },
    options,
  );
  compare.addEventListener(
    'click',
    () => {
      compare.setAttribute('aria-pressed', String(compare.getAttribute('aria-pressed') !== 'true'));
      preview();
    },
    options,
  );
  at('irisTitle').textContent = '校准角色的' + (eye.joint.dir > 0 ? '左眼' : '右眼') + ' · ' + origin;
  dialog.returnValue = '';
  try {
    dialog.showModal();
    selectPart(false);
    await new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
    if (dialog.returnValue === 'apply' && !confirm.disabled && (!review?.shadeChanged || acknowledge.checked))
      return candidate;
  } finally {
    revision++;
    events.abort();
    display.dispose();
    status.textContent = '';
    result.width = 1;
    input.width = 1;
  }
}
