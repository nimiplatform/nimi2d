import { irisComparison, reviewIrises } from '../iris-review';
import { revise, type Active } from '../project';
import type { Box } from '../rig';
import type { EyeStudy } from './eye-grid';
import {
  faceOf,
  faceWindow,
  featureBox,
  featureEdits,
  openEyeEdits,
  SelectionProblem,
  type ClosedEyeMarks,
  type IrisLimit,
  type Marks,
} from './portrait';

// Normalized edges round outwards when the brush is applied. Keep one
// edge fixed at a time. Recheck the encoded rectangle in document pixels.
export function narrowerBoxes(crop: Box, hint: number[], width: number) {
  const { x, w } = featureBox(crop, hint);
  if (width < 2 || width >= w) return [];
  const [t, l, b, r] = hint;
  const offset = x - crop.x;
  const boxes = [
    [t, l, b, Math.floor(((offset + width) * 1000) / crop.w)],
    [t, Math.ceil(((offset + w - width) * 1000) / crop.w), b, r],
  ];
  return boxes.filter(
    (box) => box[1] >= l && box[3] <= r && box[3] > box[1] && featureBox(crop, box).w === width,
  );
}

// Only an explicit later mark_features decision can use one of these
// alternatives. A passing iris test alone says nothing about the lid,
// source ownership, reflection, or the other features on this face.
export async function irisChoices(
  work: Active,
  source: HTMLCanvasElement,
  marks: Marks,
  limit: IrisLimit,
  study?: { opened: EyeStudy; eyes: ClosedEyeMarks },
) {
  const { field, maxWidth } = limit,
    hint = marks[field];
  if (!hint) return;
  const face = faceWindow(faceOf(work), work.page.w, work.page.h);
  const crop = study ? study.opened.grid.toPixels(face) : face;
  const valid = [];
  for (const box of narrowerBoxes(crop, hint, maxWidth)) {
    try {
      const proposed = { ...marks, [field]: box };
      const edits = study
        ? await openEyeEdits(work, source, study.opened, proposed, study.eyes)
        : await featureEdits(work, source, proposed);
      const { figure } = await revise(work, edits);
      if (figure.issues.some((note) => !work.figure.issues.includes(note))) continue;
      valid.push({ box, figure });
    } catch (error) {
      // Discard invalid cuts. An unexpected rendering failure cannot establish a unique fit.
      if (!(error instanceof SelectionProblem)) return;
    }
  }
  if (!valid.length) return;
  const differences = valid.length === 2 ? reviewIrises(valid[0].figure, valid[1].figure) : [];
  const risk = differences.find((d) => d.side + 'Iris' === field);
  if (risk) {
    return {
      board: irisComparison(valid[0].figure, valid[1].figure, [risk.id], ['第一种', '第二种']),
      advice: {
        field,
        alternatives: valid.map((v) => v.box),
        gazeChanged: risk.gazeChanged,
        appearanceChanged: risk.appearanceChanged,
        note: 'Two cuts passed. Rows follow alternatives in order. Compare each isolated iris and its left and right gaze with the visible eye. Choose only a faithful result or reselect the eye.',
      },
    };
  }
  if (differences.length) return;
  return {
    advice: {
      field,
      suggestion: valid[0].box,
      note: 'This narrower box passed local face extraction. Inspect it against the visible eye before using it. No changes have been saved.',
    },
  };
}
