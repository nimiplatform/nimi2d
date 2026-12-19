import { paintedEye, revise, type Active } from '../project';
import type { Box } from '../rig';
import { faceOf, faceWindow, featureBox, featureEdits, SelectionProblem } from './portrait';

function overlaps(a: Box, b: Box) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// The existing iris correction cannot recover pigment classified as a
// lash. Rebuild one opening from the source and preview one undoable edit.
export async function recutEye(
  work: Active,
  source: HTMLCanvasElement,
  side: 'viewerLeft' | 'viewerRight',
  eye: number[] | Box,
  iris?: number[] | Box,
): Promise<Active> {
  const { parts, structure } = work.figure;
  const face = faceOf(work);
  const dir = side === 'viewerLeft' ? -1 : 1;
  const hidden = structure.bindings.get(face.id)?.coveredEye;
  if (hidden?.side === (dir < 0 ? 'right' : 'left'))
    throw new SelectionProblem('原画没有露出这只眼睛，请保留遮挡。');
  const targets = parts
    .flatMap((p) => [p, ...(p.lens ?? [])])
    .filter((p) => p.joint.dir === dir && ['white', 'iris', 'light', 'lash', 'blink'].includes(p.joint.role));
  const white = targets.find((p) => p.joint.role === 'white');
  if (!white || !['iris', 'lash', 'blink'].every((role) => targets.some((p) => p.joint.role === role)))
    throw new SelectionProblem('请先分出完整的眼睛，再重新框选。');
  if (structure.motion.closedAtRest || paintedEye(work, white.layer.id))
    throw new SelectionProblem('原画中的眼睛闭着，不能用闭眼线重切睁眼。');
  const layers = new Set(targets.map((p) => p.layer.id));
  if (
    targets.some((p) => !structure.redraws.get(p.layer.id)?.fromSelection) ||
    structure.stains.some((s) => s.layers.some((id) => layers.has(id)))
  )
    throw new SelectionProblem('这只眼睛有单独绘制或调色的笔触，请保留已有修改。');

  const crop = faceWindow(face, work.page.w, work.page.h);
  const asBox = (value: number[] | Box) => (Array.isArray(value) ? featureBox(crop, value) : value);
  const box = asBox(eye);
  if (box.x < crop.x || box.y < crop.y || box.x + box.w > crop.x + crop.w || box.y + box.h > crop.y + crop.h)
    throw new SelectionProblem('请在脸部原稿范围内框选眼睛。');
  if (!overlaps(box, white.layer)) throw new SelectionProblem('请框住要调整的这只眼睛。');
  if (
    parts.some(
      (p) =>
        !layers.has(p.layer.id) &&
        ['white', 'eye', 'lash', 'blink', 'mouth', 'lips'].includes(p.joint.role) &&
        overlaps(box, p.layer),
    )
  )
    throw new SelectionProblem('眼框盖住了另一只眼睛或嘴，请缩小选区。');
  const pupil = iris && asBox(iris);
  if (
    pupil &&
    (pupil.x < box.x ||
      pupil.y < box.y ||
      pupil.x + pupil.w > box.x + box.w ||
      pupil.y + pupil.h > box.y + box.h)
  )
    throw new SelectionProblem('请把虹膜框放在新的眼框内。');
  const edits = await featureEdits(work, source, { [side + 'Iris']: pupil }, { side, eye: box, layers });
  const next = await revise(work, edits);
  const proposed = next.figure.parts.flatMap((p) => [p, ...(p.lens ?? [])]);
  for (const target of targets) {
    const current = proposed.find((p) => p.layer.id === target.layer.id);
    if (current?.joint.dir !== dir || current.joint.role !== target.joint.role)
      throw new SelectionProblem('新选区改变了眼睛的归属，请核对两侧位置。');
  }
  return next;
}
