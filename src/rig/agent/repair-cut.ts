import { z } from 'zod';
import { sha256 } from '../../glb';
import { importArtwork, pixels } from '../artwork';
import { CutIssue } from '../cut';
import type { Active } from '../project';
import { supportsSide } from '../rig';
import { compareInk, mapReview, reviewedInk } from './map-review';
import { assembleInk, assignInk, assemblySchema, readMap, regionOwners, restoreRegions } from './partition';
import { applyReferencePaint, referencePaint, type ReferenceSelection } from './reference-paint';

const region = z.int().min(1).max(16);
const ids = z.array(region).max(16);
const selection = z.strictObject({
  region,
  surface: z.boolean().optional(),
  polygon: z
    .array(z.int().nonnegative())
    .min(6)
    .max(96)
    .refine((p) => p.length % 2 === 0),
});
const part = assemblySchema.element
  .extend({
    side: z.enum(['left', 'right']).optional(),
    region: region.optional(),
    additionalRegions: z.array(region).min(1).max(15).optional(),
    detachedIds: ids.optional(),
  })
  .refine(
    (p) => (!p.side || supportsSide(p.role)) && (p.region !== undefined || p.detachedIds?.length === 1),
  );

// Keep the approved choices, never a generated mask or a reference to a
// transient preview. The caller owns the original PNG and take receipts.
export const cutRecipe = z.strictObject({
  request: z.uuid(),
  digest: z.hash('sha256'),
  parts: z
    .array(part)
    .min(3)
    .max(32)
    .refine(
      (parts) =>
        !!regionOwners(parts) &&
        assemblySchema.safeParse(parts.map(({ label, role, overlap }) => ({ label, role, overlap }))).success,
    ),
  sceneIds: ids.optional(),
  restore: ids.optional(),
  restoreDetails: ids.optional(),
  patches: z.array(selection).optional(),
  // Earlier strokes helped define the layers. Later ones repair visible
  // ink on top of that binding without regenerating hidden material.
  firstLayerRepair: z.int().nonnegative().optional(),
  acceptCrop: z.boolean().optional(),
});
export type CutRecipe = z.infer<typeof cutRecipe>;

const changed = '分区或工程已改变，请保留当前作品并重新对照原画。';

// Rebuilding the PSD also recomputes the layer boxes and hidden padding.
// Reject a change to either if it would alter unselected strokes.
function checkCopy(
  current: Active,
  next: Active,
  face: number,
  patch: ReturnType<typeof referencePaint>,
  source: ImageData,
) {
  if (
    current.doc.revision !== next.doc.revision ||
    JSON.stringify(current.doc.past) !== JSON.stringify(next.doc.past) ||
    current.page.layers.length !== next.page.layers.length
  )
    throw new CutIssue(changed);
  const raw = new Uint32Array(source.data.buffer);
  let count = 0;
  for (const [i, layer] of current.page.layers.entries()) {
    const other = next.page.layers[i];
    if (
      layer.id !== other.id ||
      layer.name !== other.name ||
      layer.x !== other.x ||
      layer.y !== other.y ||
      layer.w !== other.w ||
      layer.h !== other.h
    )
      throw new CutIssue(changed);
    const a = new Uint32Array(pixels(layer.texture).data.buffer);
    const b = new Uint32Array(pixels(other.texture).data.buffer);
    for (let k = 0; k < a.length; k++) {
      if (a[k] === b[k]) continue;
      const p = layer.x + (k % layer.w) + (layer.y + Math.floor(k / layer.w)) * source.width;
      if (i !== face || !patch.mask[p] || b[k] !== raw[p]) throw new CutIssue(changed);
      count++;
    }
  }
  if (count !== patch.pixels) throw new CutIssue(changed);
}

export async function previewCut(
  current: Active,
  source: HTMLCanvasElement,
  bytes: Uint8Array<ArrayBuffer>,
  recipe: CutRecipe,
  requested: ReferenceSelection,
) {
  const { doc, page } = current;
  if (
    doc.kind !== 'psd' ||
    !doc.generated ||
    doc.future.length ||
    (current.sourceLink && current.sourceLink.original !== doc.original) ||
    source.width !== page.w ||
    source.height !== page.h ||
    recipe.digest !== (await sha256(bytes)) ||
    doc.original !== (await sha256(current.bytes))
  )
    throw new CutIssue(changed);
  const face = recipe.parts.findIndex((p) => p.role === 'face');
  if (face < 0 || recipe.parts[face].region !== requested.region)
    throw new CutIssue('请选择当前脸部分区内漏掉的原笔触。');
  const plate = await readMap(source, bytes);
  if (plate.crop !== !!recipe.acceptCrop) throw new CutIssue(changed);
  const shown = recipe.restoreDetails?.length ? mapReview(plate)?.details : undefined;
  const { restore, patches } = reviewedInk(shown, recipe.restore, recipe.restoreDetails);
  restoreRegions(plate, restore);
  const { original, labels, ink } = plate;
  for (const patch of patches) applyReferencePaint(original, labels, ink, patch);
  const prior = recipe.patches ?? [];
  // A surface operation always resolves the owners, even without other
  // repairs. Later edits use those same owners and the same hidden paint.
  const surface = prior.findIndex((p) => p.surface);
  const firstLayerRepair = recipe.firstLayerRepair ?? (surface < 0 ? prior.length : surface);
  if (firstLayerRepair > prior.length || (surface >= 0 && firstLayerRepair > surface))
    throw new CutIssue(changed);
  for (const area of prior.slice(0, firstLayerRepair)) {
    const patch = referencePaint(original, labels, ink, area, plate.detached.mask);
    applyReferencePaint(original, labels, ink, patch);
  }
  const assigned = assignInk(original.width, plate, recipe.parts, recipe.sceneIds);
  const candidate = { ...assigned, labels: assigned.labels.slice(), ink: assigned.ink.slice() };
  function propose(area: ReferenceSelection) {
    if (area.region !== recipe.parts[face].region) throw new CutIssue(changed);
    const reserved = area.surface
      ? plate.detached.mask.map((id, p) => (candidate.labels[p] ? id : 0))
      : plate.detached.mask;
    return referencePaint(original, candidate.labels, candidate.ink, area, reserved);
  }
  for (const area of prior.slice(firstLayerRepair)) {
    applyReferencePaint(original, candidate.labels, candidate.ink, propose(area));
  }
  const local = selection.parse(requested);
  const patch = propose(local);
  const { board } = compareInk(original, candidate.labels, candidate.ink, patch);
  const reclaimed: Record<number, number> = {};
  if (local.surface)
    for (let p = 0; p < patch.mask.length; p++) {
      const group = plate.detached.mask[p];
      if (group && patch.mask[p]) reclaimed[group] = (reclaimed[group] ?? 0) + 1;
    }
  // Read the saved pigment independently of the editable textures that
  // checkCopy verifies. A repair cannot approve edits to hidden paint.
  const saved = await importArtwork(current.bytes, 'psd');
  if (saved.w !== page.w || saved.h !== page.h || saved.layers.length !== assigned.parts.length)
    throw new CutIssue(changed);
  const work = await assembleInk(original.width, original.height, doc.name, candidate, {
    region: local.region,
    before: assigned,
    saved: saved.layers,
  });
  checkCopy(current, work, face, patch, original);
  return {
    work,
    board,
    recipe: { ...recipe, firstLayerRepair, patches: [...prior, local] },
    pixels: patch.pixels,
    reclaimed,
  };
}
