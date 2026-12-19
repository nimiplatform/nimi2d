import { importArtwork } from './artwork';
import { contactLoss } from './contact-loss';
import { edit, matchBasis, start, type Basis, type Work } from './document';
import { readRedraws, redrawPage, type Textures } from './redraw';
import { operations, structure, type Edit, type Operation, type Page } from './rig';
import { separateArtwork } from './separate';
import { buildFigure, type Figure } from './stage';
import { compareReference } from './visibility';

export type Active = Work & {
  basis: Basis;
  textures: Textures;
  page: Page;
  figure: Figure;
  original: Figure;
  // From this device's verified source receipt, never from a portable project.
  firstRequest?: string;
  firstResponse?: string;
  digest?: string;
  saved?: number;
};

// The eye study inserts the painted aperture and restores the source pose
// in one revision. Changing the resting pose later doesn't change the ink.
export function paintedEye(work: Active, layer: string) {
  return work.doc.past.some(
    (edit) =>
      edit.kind === 'group' &&
      edit.changes.some((op) => op.kind === 'motion' && op.motion.closedAtRest) &&
      edit.changes.some((op) => op.kind === 'redraw' && op.fromSelection && op.layer === layer),
  );
}

export function sourceReview(work: Active) {
  const notes = [...(work.doc.referenceReview ?? []), ...contactLoss(work)];
  const neck = work.figure.neck;
  if (neck && !neck.gap.confirmed)
    notes.push('在 ' + neck.ms + ' ms 检查颈部侧面，部分区域可能是原画留空。');
  if (work.figure.parts.some(({ joint, layer }) => joint.role === 'white' && paintedEye(work, layer.id)))
    notes.push('睁眼时的目光由助手补画，请核对眼形和瞳色。');
  for (const edit of operations(work.doc.past)) {
    if (edit.kind !== 'redraw') continue;
    if (edit.scenePiece)
      notes.push('已从原画圈出「' + edit.sourceName + '」。请检查接触位置、空隙和被遮住的边缘。');
    if (!edit.outlineFrom) continue;
    const base = work.page.layers.find((p) => p.id === edit.outlineFrom);
    if (base)
      notes.push(
        '助手将「' + base.name + '」的部分轮廓移到了「' + edit.sourceName + '」。请核对动作和边缘。',
      );
  }
  return notes;
}

export function buildRevision(original: Figure, changes: Edit[], textures: Textures) {
  const controls = structure(original.page, changes, original.structure);
  return buildFigure(redrawPage(original.page, controls, textures), controls, original.basis);
}

export async function prepare(work: Work & { basis?: Basis }, digest?: string): Promise<Active> {
  const page = await importArtwork(work.bytes, work.doc.kind, work.basis);
  const original = buildFigure(
    page,
    structure(page, [], work.basis ? matchBasis(page, work.basis) : undefined),
    work.basis,
  );
  const textures = await readRedraws(page, [...work.doc.past, ...work.doc.future]);
  const figure = work.doc.past.length ? buildRevision(original, work.doc.past, textures) : original;
  return {
    ...work,
    basis: original.basis,
    page: figure.page,
    textures,
    figure,
    original,
    digest,
    saved: digest ? work.doc.revision : undefined,
  };
}
// A local guide and a generated guide use the same layers and the same
// alignment checks. A mismatch leaves the supplied material untouched.
export async function matchArtwork(guide: Active, source: HTMLCanvasElement) {
  const review = compareReference(guide.figure, source);
  // A missing binding is repairable after the ink transfer. Keep it on
  // the draft and in the final checks instead of discarding the original.
  if (guide.page.review?.length || review.length) return { review };
  const psd = separateArtwork(guide.page, source);
  if (!psd) return { review: ['部分原画无法与分层稿对齐，请检查轮廓和图层'] };
  const work = await prepare(await start(psd, guide.doc.name, 'psd', guide.doc.generated));
  return { work, review: compareReference(work.figure, source, { guidePage: guide.page }) };
}
export async function revise(work: Active, edits: Operation[]) {
  if (!edits.length) throw new Error('没有可应用的图层修改。');
  const doc = edit(work.doc, edits.length === 1 ? edits[0] : { kind: 'group', changes: edits });
  const textures = edits.some((a) => a.kind === 'redraw')
    ? await readRedraws(work.original.page, doc.past)
    : work.textures;
  const figure = buildRevision(work.original, doc.past, textures);
  return { ...work, doc, figure, textures, page: figure.page };
}
