import { canvas, pixels } from '../artwork';
import { covered } from '../occlusion';
import { checkCoverAtRest, profileMark } from '../eye-cover';
import { encode } from './frames';
import { faceMouth } from './mouth-ownership';
import { assertEyeOwnership, EyeOwnershipIssue, protectFaceFill } from './eye-ownership';
import {
  center,
  classify,
  eyeOcclusion,
  operations,
  type Box,
  type CoveredEye,
  type Layer,
  type Operation,
  type Point,
  type Redraw,
} from '../rig';
import { makeRedraw } from '../redraw';
import { paintedEye, type Active } from '../project';
import { calibratePaintedIris } from './painted-iris';
import type { EyeGrid, EyeStudy } from './eye-grid';
import {
  completeSclera,
  eyeLayers,
  EyeSelectionIssue,
  irisLayers,
  minFeature,
  MouthGapIssue,
  openedEyeLayers,
} from './features';
import { innerLid, lidStudyPixels, traceClosedLid } from './lid-bounds';
import { exterior } from './exterior';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { z } from 'zod';

type Piece = Omit<Layer, 'id'>;
export type IrisLimit = { field: 'viewerLeftIris' | 'viewerRightIris'; maxWidth: number };
const lidConflicts = {
  outside: '超出允许补画的眼框',
  transparent: '原画有透明或半透明像素',
  foreground: '前景挡住了脸部',
  edge: '原始脸层的透明区域连到外缘',
  missing: '原始脸层内部没有底色',
  partial: '原始脸层在这里半透明',
  different: '原始脸层与原画颜色不同',
  edited: '脸层笔触已经修改',
  display: '当前显示与脸层笔触不同',
};
type LidConflict = keyof typeof lidConflicts;
type LidSpot = ReturnType<typeof eyePoint> & {
  kind: LidConflict;
  pixels: number;
  boxXY: Point;
};
type LidEvidence = {
  side: 'viewerLeft' | 'viewerRight';
  boxXYWH: [number, number, number, number];
  part: 'selection' | ReturnType<typeof classify>;
  spots: LidSpot[];
};
export class SelectionProblem extends Error {
  constructor(
    message: string,
    readonly irisLimit?: IrisLimit,
    readonly rejected?: EyeOwnershipIssue,
    readonly lidEvidence?: LidEvidence,
  ) {
    super(message);
  }
}
const rectangle = z
  .array(z.int().min(0).max(1000))
  .length(4)
  .refine(([t, l, b, r]) => t < b && l < r);
export const eyesSelection = z.object({
  viewerLeft: rectangle,
  viewerRight: rectangle,
  covered: eyeOcclusion.safeExtend({ side: z.enum(['viewerLeft', 'viewerRight']) }).optional(),
});
export type ClosedEyeMarks = z.infer<typeof eyesSelection>;
const featureBoxes = eyesSelection
  .extend({
    mouth: rectangle,
    splitLipLine: z.boolean().optional(),
    mouthGap: z.array(z.int().min(0).max(1000)).length(2).optional(),
    teethBand: z.array(z.int().min(0).max(1000)).length(2).optional(),
    viewerLeftIris: rectangle.optional(),
    viewerRightIris: rectangle.optional(),
  });
const selection = featureBoxes.refine((m) => (!m.covered || !m[`${m.covered.side}Iris`]) && !ambiguousMouth(m));
export type Marks = z.infer<typeof featureBoxes>;

// The original filmstrip and the local face selection use different
// coordinates. Only reuse boxes within the most recent layout.
export function lastMarks(newestFirst: readonly Pick<EntryRecord, 'model'>[]): Marks | ClosedEyeMarks | undefined {
  for (const entry of newestFirst)
    for (const message of entry.model ?? []) {
      if (message.role !== 'assistant') continue;
      for (const item of message.content) {
        if (item.type !== 'toolCall') continue;
        if (['assign_regions', 'draw_layers', 'separate_ink', 'fit_source'].includes(item.name)) return;
        if (item.name === 'paint_open_eyes') return eyesSelection.safeParse(item.arguments).data;
        if (item.name === 'mark_features') return selection.safeParse(item.arguments).data;
      }
    }
}

export async function faceDetail(
  work: Active,
  source: HTMLCanvasElement,
  marks?: Partial<Marks>,
  original?: HTMLCanvasElement,
  grid?: EyeGrid,
) {
  const image = portraitCrop(work, source, grid);
  const guide = canvas(image.width, image.height);
  guide.getContext('2d')!.drawImage(image, 0, 0);
  markPortrait(guide, work, marks);
  // Show the author clean paint at the same scale on both sides. The
  // coordinate guide stays available as a separate view for close inspection.
  const visible = original ? faceComparison(portraitCrop(work, original), image) : image;
  const [sample, frame] = await Promise.all([encode(guide), encode(visible)]);
  const display: [typeof frame, string, HTMLCanvasElement, string] = [
    frame,
    original ? '睁眼对照' : '面部特写',
    guide,
    '眼口选区',
  ];
  const crop = faceWindow(faceOf(work), work.page.w, work.page.h);
  const { x, y, w, h } = crop;
  const study = grid?.toPixels(crop);
  return {
    sample,
    display,
    text: {
      faceSizePx: [w, h],
      ...(study && { studySizePx: [study.w, study.h] }),
      faceOriginXY: [x, y],
      previousBoxes: marks,
      lidCheck: original || marks?.mouth ? undefined : checkLids(work, source, marks),
      currentIrisBounds: irisBounds(work),
      currentLipBounds: lipBounds(work),
      focus:
        'The last picture is a tight crop of the ORIGINAL face. Use 0..1000 normalized [top,left,bottom,right] within this crop. Distinguish two closed lids from visible irises and real occlusion. Never infer pupils from a crease or a hidden eye. Allow room to open below the brows. For visible open eyes, include the lashes and the lip line. For visible teeth use mouthGap [y,x] on the dark gap beneath the upper row. For a single connected band with no visible gap use teethBand [y,x] inside it. Skip both for closed lips and lip highlights. Dashed yellow boxes show the current iris and lip cuts. Check whether the lip cut reaches both corners. For a misplaced pupil supply its tighter iris coordinates alongside the original eye and lip boxes. Keep highlights in place.',
    },
  };
}

export function faceOf(work: Active) {
  const face = work.figure.parts.find((p) => p.joint.role === 'face')?.layer;
  if (!face) throw new Error('请先将脸部图层绑定为脸部。');
  return face;
}

function irisBounds(work: Active) {
  const crop = faceWindow(faceOf(work), work.page.w, work.page.h);
  const normalized = (n: number) => Math.round(1000 * Math.max(0, Math.min(1, n)));
  const iris: Pick<Marks, 'viewerLeftIris' | 'viewerRightIris'> = {};
  for (const p of work.figure.parts) {
    const part = p.lens?.find((c) => c.joint.role === 'iris');
    if (!part) continue;
    const { x, y, w, h } = part.layer;
    const coordinates = [
      normalized((y - crop.y) / crop.h),
      normalized((x - crop.x) / crop.w),
      normalized((y + h - crop.y) / crop.h),
      normalized((x + w - crop.x) / crop.w),
    ];
    if (rectangle.safeParse(coordinates).success)
      iris[p.joint.dir > 0 ? 'viewerRightIris' : 'viewerLeftIris'] = coordinates;
  }
  return iris;
}

// The active cut may be smaller than the box requested on a prior turn.
// Map the centres of its outer texels back into the original face crop.
function lipBounds(work: Active) {
  const lip = work.figure.parts.find((p) => p.joint.role === 'lips')?.layer;
  if (!lip || !work.figure.structure.redraws.get(lip.id)?.fromSelection) return;
  const crop = faceWindow(faceOf(work), work.page.w, work.page.h);
  const { x, y, w, h } = lip;
  return rectangle.safeParse([...faceYX(crop, x, y), ...faceYX(crop, x + w - 1, y + h - 1)]).data;
}

function faceYX(crop: Box, x: number, y: number): Point {
  return [
    Math.round(1000 * (y + 0.5 - crop.y) / crop.h),
    Math.round(1000 * (x + 0.5 - crop.x) / crop.w),
  ];
}

// Use the actual bounding box of face ink. A high-resolution source may
// have been fitted to a smaller document grid. Keep the two spaces explicit.
export function faceWindow(face: Box, width: number, height: number): Box {
  const x = Math.max(0, Math.floor(face.x)),
    y = Math.max(0, Math.floor(face.y));
  return {
    x,
    y,
    w: Math.min(width, Math.ceil(face.x + face.w)) - x,
    h: Math.min(height, Math.ceil(face.y + face.h)) - y,
  };
}

// Selection and ownership failures use the same pixel centre in all three
// coordinate systems, even when the working image was downsampled.
export function eyePoint(
  page: Active['page'],
  source: HTMLCanvasElement,
  crop: Box,
  x: number,
  y: number,
): { sampleXY: Point; sourceXY: Point; faceYX: Point } {
  return {
    sampleXY: [x, y],
    sourceXY: [
      Math.floor(((x + 0.5) * source.width) / page.w),
      Math.floor(((y + 0.5) * source.height) / page.h),
    ],
    faceYX: faceYX(crop, x, y),
  };
}

export function featureBox(rect: Box, coordinates: number[]) {
  const [top, left, bottom, right] = coordinates;
  if (
    coordinates.length !== 4 ||
    coordinates.some((n) => !(n >= 0 && n <= 1000)) ||
    right <= left ||
    bottom <= top
  )
    throw new Error('需要完整的局部坐标。');
  const x = Math.floor(rect.x + (rect.w * left) / 1000),
    y = Math.floor(rect.y + (rect.h * top) / 1000);
  return {
    x,
    y,
    w: Math.ceil(rect.x + (rect.w * right) / 1000) - x,
    h: Math.ceil(rect.y + (rect.h * bottom) / 1000) - y,
  };
}

function gapPoint(rect: Box, coordinates: number[]): Point {
  if (coordinates.length !== 2 || coordinates.some((n) => !Number.isInteger(n) || n < 0 || n > 1000))
    throw new SelectionProblem('请在面部特写中标出一个有效的口部位置。');
  const [y, x] = coordinates;
  return [rect.x + Math.floor((rect.w * x) / 1000), rect.y + Math.floor((rect.h * y) / 1000)];
}

type MouthMarks = Pick<Marks, 'mouth' | 'mouthGap' | 'teethBand' | 'splitLipLine'>;
function ambiguousMouth(marks: MouthMarks) {
  return [marks.splitLipLine, marks.mouthGap, marks.teethBand].filter(Boolean).length > 1;
}
function jawMark(crop: Box, marks: MouthMarks) {
  if (ambiguousMouth(marks))
    throw new SelectionProblem('请选择分段闭唇线、牙齿下的暗线或相连的露齿区域，不能同时标记。');
  if (marks.teethBand) return { teethBand: gapPoint(crop, marks.teethBand) };
  if (marks.mouthGap) return { point: gapPoint(crop, marks.mouthGap) };
}

function portraitInput(work: Active, source: HTMLCanvasElement) {
  const layer = faceOf(work),
    { w, h } = work.page;
  const crop = faceWindow(layer, w, h);
  if (crop.w <= 0 || crop.h <= 0) throw new Error('无法在画布上定位脸部。');
  const plate = canvas(w, h);
  plate.getContext('2d')!.drawImage(source, 0, 0, w, h);
  return { layer, crop, plate };
}

const hasEyes = (work: Active) =>
  [...work.figure.structure.bindings.values()].some(({ role }) =>
    ['eye', 'white', 'iris', 'light', 'lash', 'blink'].includes(role),
  );

// A profile mark locates the outer contour at eye level. It does not
// supply a second socket, invented ink or an independent foreground.
function eyeCover(work: Active, face: Layer, crop: Box, marks?: ClosedEyeMarks) {
  const saved = work.figure.structure.bindings.get(face.id)!.coveredEye;
  const cover = marks?.covered;
  if (!cover) return saved;
  const side = cover.side === 'viewerLeft' ? 'right' : 'left';
  const region = featureBox(crop, marks[cover.side]);
  let point: Point;
  try {
    point = cover.profile ? profileMark(work.figure, side, region) : center(region);
  } catch (error) {
    throw new SelectionProblem(error instanceof Error ? error.message : '请核对侧脸轮廓。');
  }
  if (saved) {
    if (
      saved.layer !== cover.layer ||
      saved.profile !== cover.profile ||
      saved.side !== side ||
      saved.center.some((n, i) => point[i] !== n)
    )
      throw new SelectionProblem('遮挡物或被挡的眼睛位置已改变。请保留原有遮挡。');
    return saved;
  }
  if (hasEyes(work)) throw new SelectionProblem('原有眼部图层不能改作遮挡。请保留已有眼睛。');
  return { ...cover, side, center: point } satisfies CoveredEye;
}

function requireCover(work: Active, cover: CoveredEye, visible: Box) {
  try {
    checkCoverAtRest(work.figure, cover, visible);
  } catch (error) {
    throw new SelectionProblem(error instanceof Error ? error.message : '请检查遮挡图层。');
  }
}

function eyeSurfaces(work: Active, source: HTMLCanvasElement, boxes: ClosedEyeMarks) {
  const marks = eyesSelection.safeParse(boxes);
  if (!marks.success) throw new SelectionProblem('请核对两侧眼框和遮挡物。');
  const { layer, crop, plate } = portraitInput(work, source);
  const { parts, structure } = work.figure;
  if (hasEyes(work)) throw new SelectionProblem('工程已有独立眼部图层，请保留原稿并在已有图层上继续修改。');
  const left = featureBox(crop, marks.data.viewerLeft);
  const right = featureBox(crop, marks.data.viewerRight);
  if (left.x + left.w > right.x) throw new SelectionProblem('两个眼框交叠，请分别选中画面左眼和右眼。');
  const cover = eyeCover(work, layer, crop, marks.data);
  if (cover) {
    if (!marks.data.covered) throw new SelectionProblem('请明确标出原画中的遮挡。');
    requireCover(work, cover, cover.side === 'right' ? right : left);
  }
  const original = work.original.page.layers.find((p) => p.id === layer.id);
  const index = parts.findIndex((p) => p.layer.id === layer.id);
  if (
    !original ||
    layer.w !== layer.texture.width ||
    layer.h !== layer.texture.height ||
    (structure.bindings.get(layer.id)?.width ?? 1) !== 1 ||
    (['x', 'y', 'w', 'h'] as const).some((k) => !Number.isInteger(layer[k]) || layer[k] !== original[k])
  )
    throw new SelectionProblem('请先核对脸部与原画的尺寸和位置。');
  // Only unchanged, visible face ink can be sent for local completion.
  // The current displayed map also includes the author's colour edits.
  const sites = [
    [left, 'R'],
    [right, 'L'],
  ] as const;
  const visible = sites.filter(([, side]) => cover?.side !== (side === 'R' ? 'right' : 'left'));
  let depth: Uint8Array | undefined;
  let fringe: Uint8Array | undefined;
  const regions = visible.map(([area, side]) => {
    const name = side === 'R' ? '画面左眼' : '画面右眼';
    const { x, y, w, h } = area;
    const overlay = canvas(w, h);
    const ctx = overlay.getContext('2d')!;
    for (const { layer: other, map } of parts.slice(index + 1))
      ctx.drawImage(map, other.x - x, other.y - y, other.w, other.h);
    const covered = pixels(overlay).data;
    const reference = plate.getContext('2d')!.getImageData(x, y, w, h).data;
    const material = (map: HTMLCanvasElement) =>
      map.getContext('2d')!.getImageData(x - layer.x, y - layer.y, w, h).data;
    const ink = material(original.texture);
    const actual = material(layer.texture);
    const displayed = material(parts[index].map);
    // Use the exact same eligibility checks for the drawing mask and the
    // explanation. Occlusion and existing edits take priority over a gap
    // beneath them: neither can be restored from the source illustration.
    const same = (a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) =>
      a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2] && a[i + 3] === b[i + 3];
    const conflict = (i: number): LidConflict | undefined => {
      if (covered[i + 3]) return 'foreground';
      if (reference[i + 3] !== 255) return 'transparent';
      if (!same(ink, actual, i)) return 'edited';
      if (!same(actual, displayed, i)) return 'display';
      if (!ink[i + 3]) return 'missing';
      if (ink[i + 3] !== 255) return 'partial';
      if (!same(reference, ink, i)) return 'different';
    };
    const allowed = new Uint8Array(w * h);
    for (let p = 0; p < allowed.length; p++) if (!conflict(p * 4)) allowed[p] = 1;
    const permits = (u: number, v: number) =>
      u >= x && u < x + w && v >= y && v < y + h && !!allowed[(v - y) * w + u - x];
    const atFringe = (px: number, py: number) => {
      if (conflict(4 * ((py - y) * w + px - x)) !== 'partial') return false;
      fringe ??= exterior(pixels(original.texture).data, original.texture.width, 255);
      return fringe[(py - layer.y) * original.texture.width + px - layer.x] === 0;
    };
    const check = (p: Piece | Box, boundsOnly = false) => {
      const data = 'texture' in p ? pixels(p.texture).data : undefined;
      const spots = new Map<LidConflict, LidSpot>();
      for (let i = 0; i < p.w * p.h; i++) {
        if (data && !data[4 * i + 3]) continue;
        const px = p.x + (i % p.w),
          py = p.y + Math.floor(i / p.w);
        const u = px - x,
          v = py - y;
        const outside = u < 0 || u >= w || v < 0 || v >= h;
        if (!outside && boundsOnly) continue;
        let kind: LidConflict | undefined = outside ? 'outside' : conflict(4 * (v * w + u));
        if (!kind) continue;
        if (kind === 'missing') {
          // Only the full face can distinguish an interior gap from an
          // outside edge that happens to cross this narrow selection.
          depth ??= exterior(pixels(original.texture).data, original.texture.width);
          if (!depth[(py - layer.y) * original.texture.width + px - layer.x]) kind = 'edge';
        }
        const prior = spots.get(kind);
        if (prior) prior.pixels++;
        else
          spots.set(kind, { kind, pixels: 1, boxXY: [u, v], ...eyePoint(work.page, source, crop, px, py) });
      }
      if (!spots.size) return;
      const evidence: LidEvidence = {
        side: side === 'R' ? 'viewerLeft' : 'viewerRight',
        boxXYWH: [x, y, w, h],
        part: 'name' in p ? classify(p.name) : 'selection',
        spots: [...spots.values()],
      };
      const first = evidence.spots[0];
      throw new SelectionProblem(
        name +
          '选区未通过检查，' +
          lidConflicts[first.kind] +
          '。请核对 [y,x] = [' +
          first.faceYX.join(',') +
          ']。',
        undefined,
        undefined,
        evidence,
      );
    };
    const edited = () => ink.some((value, i) => value !== actual[i] || value !== displayed[i]);
    return { area, side, name, allowed, edited, permits, atFringe, check };
  });
  return { layer, plate, original, crop, regions, cover };
}

function openingAreas(work: Active, source: HTMLCanvasElement, boxes: ClosedEyeMarks) {
  const { layer, plate, original, crop, regions: surfaces, cover } = eyeSurfaces(work, source, boxes);
  const regions = surfaces.map(({ area, side, name, permits, check, allowed, atFringe }) => {
    if (area.w < minFeature.w || area.h < minFeature.h)
      throw new SelectionProblem(
        `${name}选区只有 ${area.w} × ${area.h} 像素。需要至少 ${minFeature.w} × ${minFeature.h} 像素，请保留两个眼角。`,
      );
    let lid: Piece | undefined;
    try {
      lid = traceClosedLid(plate, area, allowed, side, atFringe);
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('无法找到完整唇线'))) throw error;
    }
    if (!lid) {
      // A tall opening requires the entire marked area to be eligible
      // before the lower, square portion can be traced.
      if (area.h > area.w && allowed.includes(0)) check(area);
      throw new SelectionProblem(name + '没有找到连续的原闭眼线，请框住两个眼角并避开眉毛。');
    }
    check(lid);
    return { area, side, lid, permits, check };
  });
  return { layer, plate, original, crop, regions, cover };
}

// A read-only suggestion. The caller must explicitly choose the returned
// normalized coordinates before they can become a drawing request.
export function suggestLidBounds(
  work: Active,
  source: HTMLCanvasElement,
  boxes: ClosedEyeMarks,
): ClosedEyeMarks | undefined {
  const parsed = eyesSelection.safeParse(boxes);
  if (!parsed.success) return;
  const crop = faceWindow(faceOf(work), work.page.w, work.page.h);
  for (const field of ['viewerLeft', 'viewerRight'] as const) {
    if (field === boxes.covered?.side) continue;
    const { w, h } = featureBox(crop, boxes[field]);
    if (w * h > lidStudyPixels) return;
  }
  try {
    const { plate, regions } = eyeSurfaces(work, source, boxes);
    const proposed = parsed.data;
    let changed = false,
      curved = false;
    for (const { area, side, allowed, edited } of regions) {
      if (edited()) return;
      const candidate = innerLid(plate, area, allowed, side);
      if (!candidate) return;
      // A nearly straight far lid is possible on a turned face. Two
      // unresolved strokes give no evidence for proposing closed eyes.
      if (candidate.arc > 0.5) curved = true;
      const b = candidate.box;
      const field = side === 'R' ? 'viewerLeft' : 'viewerRight';
      const [t, l, d, r] = boxes[field];
      if (b.w === area.w && b.h === area.h) continue;
      proposed[field] = [
        b.y === area.y ? t : Math.max(t, Math.ceil((1000 * (b.y - crop.y)) / crop.h)),
        b.x === area.x ? l : Math.max(l, Math.ceil((1000 * (b.x - crop.x)) / crop.w)),
        b.y + b.h === area.y + area.h ? d : Math.min(d, Math.floor((1000 * (b.y + b.h - crop.y)) / crop.h)),
        b.x + b.w === area.x + area.w ? r : Math.min(r, Math.floor((1000 * (b.x + b.w - crop.x)) / crop.w)),
      ];
      changed = true;
    }
    if (!changed || !curved) return;
    eyeOpeningMask(work, source, proposed);
    return proposed;
  } catch (error) {
    if (!(error instanceof SelectionProblem)) throw error;
  }
}

export function eyeOpeningMask(work: Active, source: HTMLCanvasElement, boxes: ClosedEyeMarks) {
  const { regions } = openingAreas(work, source, boxes);
  const mask = canvas(source.width, source.height);
  const ctx = mask.getContext('2d')!;
  ctx.fillRect(0, 0, mask.width, mask.height);
  const sx = source.width / work.page.w,
    sy = source.height / work.page.h;
  for (const {
    area: { x, y, w, h },
    permits,
  } of regions) {
    const left = Math.ceil(x * sx),
      top = Math.ceil(y * sy);
    const image = ctx.getImageData(
      left,
      top,
      Math.floor((x + w) * sx) - left,
      Math.floor((y + h) * sy) - top,
    );
    for (let v = 0; v < image.height; v++)
      for (let u = 0; u < image.width; u++)
        if (permits(Math.floor((left + u + 0.5) / sx), Math.floor((top + v + 0.5) / sy)))
          image.data.fill(255, 4 * (v * image.width + u), 4 * (v * image.width + u + 1));
    ctx.putImageData(image, left, top);
  }
  return mask;
}

// For a new, source-separated portrait, the mouth must be between the
// two real apertures. A profile, a hidden eye or an existing pair of
// replacement frames is not a basis for inferring a moving jaw.
function closedJaw(work: Active, face: Layer, parts: Piece[], lip: Box) {
  if (!work.doc.generated || work.doc.kind !== 'psd') return;
  const left = parts.find((p) => p.name === 'eye_R_sclera');
  const right = parts.find((p) => p.name === 'eye_L_sclera');
  const [x] = center(lip);
  if (!left || !right || x < left.x + left.w || x > right.x) return;
  for (const p of work.figure.parts)
    if ((p.joint.role === 'mouth' || p.joint.role === 'lips') && !p.joint.jaw) return;
  return { face };
}

function openingParts(
  work: Active,
  source: HTMLCanvasElement,
  opened: EyeStudy,
  marks: Marks,
  authorized: ClosedEyeMarks,
) {
  if (!selection.safeParse(marks).success)
    throw new SelectionProblem('请使用同一画幅的睁眼图，并在同一面部特写上框选眼口。');
  const hidden = authorized.covered?.side;
  if (
    marks.covered?.side !== hidden ||
    marks.covered?.layer !== authorized.covered?.layer ||
    marks.covered?.profile !== authorized.covered?.profile ||
    (hidden && marks[hidden].some((n, i) => n !== authorized[hidden][i]))
  )
    throw new SelectionProblem('请保留补画时指定的遮挡图层和被挡眼框。');
  const { layer, original, crop, plate, regions, cover } = openingAreas(work, source, authorized);
  const { grid, paint } = opened;
  const closeup = grid.toPixels(crop);
  const parts: Piece[] = [];
  const lip = featureBox(crop, marks.mouth);
  if (hidden) {
    const area = featureBox(crop, marks[hidden]);
    if (lip.y < area.y + area.h) throw new SelectionProblem('嘴唇框须避开被挡眼框。');
  }
  for (const { area, side, lid, check, permits } of regions) {
    const eye = side === 'R' ? 'viewerLeft' : 'viewerRight';
    const name = side === 'R' ? '画面左眼' : '画面右眼';
    const box = featureBox(closeup, marks[eye]);
    const iris = side === 'R' ? marks.viewerLeftIris : marks.viewerRightIris;
    const within = ([t, l, b, r]: number[]) => {
      const [top, left, bottom, right] = authorized[eye];
      return t >= top && l >= left && b <= bottom && r <= right;
    };
    for (const mark of [marks[eye], iris]) {
      if (!mark || within(mark)) continue;
      check(featureBox(crop, mark), true);
      // A subpixel overrun can round to the same raster as the approved box.
      throw new SelectionProblem('请将眼孔框和虹膜框放在对应的补绘选区内。');
    }
    if (lip.y < area.y + area.h) throw new SelectionProblem('嘴唇框须避开眼部。');
    try {
      const layers = openedEyeLayers(
        opened.original,
        paint,
        grid.toPixels(lid),
        box,
        side,
        iris && featureBox(closeup, iris),
      ).slice(0, -1);
      // A filled sclera can extend beyond the measured lash. Check all of
      // its pixels against the original grant, not just the detected iris.
      for (const part of layers) {
        const { data } = pixels(part.texture);
        const approved = paint.getContext('2d')!.getImageData(part.x, part.y, part.w, part.h).data;
        for (let i = 0; i < part.w * part.h; ++i) {
          if (!data[4 * i + 3]) continue;
          const px = part.x + (i % part.w);
          const py = part.y + Math.floor(i / part.w);
          const center = grid.toPage({ x: px + 0.5, y: py + 0.5, w: 0, h: 0 });
          if (approved[4 * i + 3] !== 255 || !permits(Math.floor(center.x), Math.floor(center.y)))
            throw new SelectionProblem(name + ' · 有笔触超出获准的睁眼范围，请对照眼角和眼睑。');
        }
      }
      const owned = assertEyeOwnership(work, layers, grid).map(grid.toPage);
      if (cover) requireCover(work, cover, owned[0]);
      parts.push(...owned, lid);
    } catch (error) {
      if (error instanceof EyeOwnershipIssue)
        throw new SelectionProblem(name + ' · ' + error.message, undefined, error);
      if (!(
        error instanceof EyeSelectionIssue ||
        (error instanceof Error && /^(无法分清|新的眼孔|没有看到|眼睛与)/.test(error.message))
      ))
        throw error;
      const limit = error instanceof EyeSelectionIssue && error.maxWidth && iris
        ? { field: side === 'R' ? 'viewerLeftIris' as const : 'viewerRightIris' as const, maxWidth: error.maxWidth }
        : undefined;
      throw new SelectionProblem(name + ' · ' + error.message, limit);
    }
  }
  const binding = work.figure.structure.bindings;
  const lips = [...binding.values()].filter(({ role }) => role === 'mouth' || role === 'lips');
  let repaired = original;
  if (!lips.length) {
    const recover = (area: Box, points: Point[]) =>
      (repaired = restoreLipInk(work, source, original, area, points));
    const marker = jawMark(crop, marks);
    const jaw = marker ? { ...marker, face: original, recover } : closedJaw(work, original, parts, lip);
    parts.push(...faceMouth(work, original, plate, lip, jaw, marks.splitLipLine));
  } else if (!lips.some((b) => b.role === 'mouth') || !lips.some((b) => b.role === 'lips')) {
    throw new SelectionProblem('已有口部图层不完整，请先核对原手稿。');
  }
  const map = work.figure.parts.find((p) => p.layer.id === layer.id)!.map;
  const base = refillFace(layer, original, undefined, parts, repaired, map, true);
  const settings = binding.get(layer.id)!;
  return { base, layer, parts, cover, settings };
}

// Reopening a study can check the last selection against the saved drawing.
// Never write layers, alter the authorized area or request a new image here.
export function checkOpening(
  work: Active,
  source: HTMLCanvasElement,
  opened: EyeStudy,
  marks: Partial<Marks> | undefined,
  authorized: ClosedEyeMarks,
) {
  const parsed = selection.safeParse(marks);
  if (!parsed.success) return;
  try {
    openingParts(work, source, opened, parsed.data, authorized);
    return { eligible: true, message: '上次的选区可用于分层，尚未应用。' };
  } catch (error) {
    if (error instanceof SelectionProblem)
      return { eligible: false, message: error.message, evidence: error.lidEvidence, irisLimit: error.irisLimit };
    if (error instanceof Error && error.message.startsWith('无法找到完整唇线'))
      return { eligible: false, message: error.message };
    return { eligible: false, message: '未能核对上次的眼口选区。' };
  }
}

export async function openEyeEdits(
  work: Active,
  source: HTMLCanvasElement,
  opened: EyeStudy,
  marks: Marks,
  authorized: ClosedEyeMarks,
): Promise<Operation[]> {
  const { base, layer, parts, cover, settings } = openingParts(work, source, opened, marks, authorized);
  const edits = [
    await makeRedraw(base, layer, cover ? { ...settings, coveredEye: cover } : settings, true, true),
  ];
  await appendFeatures(work, edits, parts, new Map(), true);
  return [...edits, { kind: 'motion', motion: { ...work.figure.structure.motion, closedAtRest: true } }];
}

function portraitCrop(work: Active, source: HTMLCanvasElement, grid?: EyeGrid) {
  const b = faceWindow(faceOf(work), work.page.w, work.page.h);
  const area = grid ? grid.toPixels(b) : b;
  const plate = grid ? source : portraitInput(work, source).plate;
  const ratio = 800 / Math.max(b.w, b.h);
  const image = canvas(Math.max(1, Math.round(ratio * b.w)), Math.max(1, Math.round(ratio * b.h)));
  image.getContext('2d')!.drawImage(plate, area.x, area.y, area.w, area.h, 0, 0, image.width, image.height);
  return image;
}

function faceComparison(before: HTMLCanvasElement, after: HTMLCanvasElement) {
  const { width, height } = before;
  const sheet = canvas(width * 2 + 12, height + 48);
  const ctx = sheet.getContext('2d')!;
  ctx.fillStyle = '#e7ecea';
  ctx.textAlign = 'center';
  ctx.font = '500 24px system-ui';
  for (const [index, picture] of [before, after].entries()) {
    const x = index * (width + 12);
    ctx.drawImage(picture, x, 0);
    ctx.fillText(index ? '睁眼试稿' : '原画', x + width / 2, height + 34);
  }
  return sheet;
}

// A previously rejected box may now lie on repaired ink. Recheck the live
// surface; recovering coordinates never authorizes a new drawing.
export function checkLids(work: Active, source: HTMLCanvasElement, marks?: Partial<Marks>) {
  if (!marks?.viewerLeft || !marks.viewerRight) return;
  try {
    openingAreas(work, source, {
      viewerLeft: marks.viewerLeft,
      viewerRight: marks.viewerRight,
      covered: marks.covered,
    });
    return { message: '这次眼框通过了本机检查。', eligible: true };
  } catch (error) {
    if (!(error instanceof SelectionProblem)) throw error;
    return { message: error.message, eligible: false, evidence: error.lidEvidence };
  }
}

function markPortrait(image: HTMLCanvasElement, work: Active, marks?: Partial<Marks>) {
  const ctx = image.getContext('2d')!;
  const { width: w, height: h } = image;
  // Give the model an actual coordinate scale. A prior proposal is
  // painted on the crop so the next step can correct a missed landmark.
  ctx.font = 'bold 12px system-ui';
  ctx.textBaseline = 'top';
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#10131b';
  ctx.fillStyle = 'white';
  for (let t = 100; t < 1000; t += 100) {
    for (const [x, y] of [
      [(w * t) / 1000 - 9, 2],
      [2, (h * t) / 1000 - 6],
    ]) {
      ctx.strokeText(String(t), x, y);
      ctx.fillText(String(t), x, y);
    }
  }
  if (marks) {
    ctx.lineWidth = 2;
    for (const [i, box] of [
      marks.viewerLeft,
      marks.viewerRight,
      marks.mouth,
      marks.viewerLeftIris,
      marks.viewerRightIris,
    ].entries()) {
      if (!box) continue;
      const [top, left, bottom, right] = box;
      ctx.strokeStyle = ['#39ffc1', '#67d7ff', '#fc6cbb', '#39ffc1', '#67d7ff'][i];
      ctx.strokeRect(
        (w * left) / 1000,
        (h * top) / 1000,
        (w * (right - left)) / 1000,
        (h * (bottom - top)) / 1000,
      );
    }
    const point = marks.mouthGap ?? marks.teethBand;
    if (point) {
      const [y, x] = point;
      ctx.strokeStyle = '#fc6cbb';
      ctx.beginPath();
      ctx.arc((x * w) / 1000, (y * h) / 1000, 5, 0, 2 * Math.PI);
      ctx.stroke();
    }
  }
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = '#ffdb61';
  ctx.lineWidth = 1.5;
  for (const box of [...Object.values(irisBounds(work)), lipBounds(work)]) {
    if (!box) continue;
    const [top, left, bottom, right] = box;
    ctx.strokeRect(
      (w * left) / 1000,
      (h * top) / 1000,
      (w * (right - left)) / 1000,
      (h * (bottom - top)) / 1000,
    );
  }
}

// Diffusion supplies the colour underneath an open eye but smooths out
// the paper grain. Transfer only local contrast from the surrounding
// paint. A crease or an eyebrow must not become a second dark stroke.
function lidTexture(rgba: Uint8ClampedArray, level: Int32Array, face: Layer, eye: Piece) {
  const { w: width } = face;
  const x = eye.x - face.x, y = eye.y - face.y;
  if (
    !Number.isInteger(x) || !Number.isInteger(y) ||
    eye.w !== eye.texture.width || eye.h !== eye.texture.height ||
    width !== face.texture.width || face.h !== face.texture.height
  ) return;
  const { w, h } = eye;
  const ink = pixels(eye.texture).data;
  const owner = new Uint8Array(w * h).fill(1);
  const neighbours = [-1, 1, -width, width];
  const intact = (p: number) => level[p] === 0 && rgba[p * 4 + 3] === 255;
  const light = (p: number) => (rgba[p * 4] + 2 * rgba[p * 4 + 1] + rgba[p * 4 + 2]) / 4;
  const contrast = (p: number) => {
    if (!intact(p) || !neighbours.every((d) => intact(p + d))) return;
    return light(p) - neighbours.reduce((sum, d) => sum + light(p + d), 0) / 4;
  };
  const samples: [number, number][] = [];
  const offset = (h + 2) * width;
  for (let v = y; v < y + h; v++) {
    for (let u = Math.max(x, 1); u < Math.min(x + w, width - 1); u++) {
      const i = v * width + u;
      // The lash and white resample independently. Their combined alpha
      // can hide a seam that becomes visible after linear filtering.
      if (!(level[i] > 0) || !covered((v - y) * w + u - x, w, owner, ink)) continue;
      const above = contrast(i - offset), below = contrast(i + offset);
      if (above === undefined || below === undefined) continue;
      // A line on one side does not justify extending it through the lid.
      samples.push([i, Math.abs(above) < Math.abs(below) ? above : below]);
    }
  }
  const amplitudes = samples.map(([, value]) => Math.abs(value)).sort((a, b) => a - b);
  const limit = 3 * (amplitudes[amplitudes.length >> 1] ?? 0);
  for (const [p, value] of samples) {
    const change = Math.max(-limit, Math.min(value, limit));
    for (let c = 0; c < 3; c++) rgba[4 * p + c] += change;
  }
}

// Continue nearby colour under the mobile eye and lip surfaces. The mask
// does not include an alternate expression; it follows the visible ink.
export function behindFeatures(layer: Layer, features: Piece[], closedAtRest = false) {
  const w = layer.texture.width,
    h = layer.texture.height;
  const mask = canvas(w, h),
    ctx = mask.getContext('2d')!;
  ctx.scale(w / layer.w, h / layer.h);
  for (const p of features) {
    const role = classify(p.name);
    if (role === 'mouth' || p.jaw) continue;
    if (closedAtRest ? role !== 'blink' && role !== 'lips' : role === 'blink') continue;
    ctx.drawImage(p.texture, p.x - layer.x, p.y - layer.y, p.w, p.h);
  }
  const alpha = pixels(mask).data;
  const image = pixels(layer.texture),
    out = image.data;
  const neighbors = [-1, 1, -w, w],
    queue = new Uint32Array(w * h),
    level = new Int32Array(w * h);
  const nearby = (i: number, j: number) => j >= 0 && j < level.length && Math.abs((j % w) - (i % w)) <= 1;
  for (let i = 0; i < level.length; i++) {
    if (!alpha[i * 4 + 3]) continue;
    if (closedAtRest) {
      if (neighbors.every((d) => nearby(i, i + d) && alpha[(i + d) * 4 + 3] === 255)) level[i] = -1;
      continue;
    }
    level[i] = -1;
    for (const d of neighbors) if (nearby(i, i + d)) level[i + d] = -1;
  }
  // The articulated lower lip is present at every opening. Fill only
  // its interior, leaving the edge exact, including the upper teeth.
  for (const p of features) {
    if (!p.jaw || classify(p.name) !== 'lips') continue;
    const ink = pixels(p.texture).data;
    for (let y = 1; y < p.h - 1; y++)
      for (let x = 1; x < p.w - 1; x++) {
        const i = y * p.w + x;
        if ([0, -1, 1, -p.w, p.w].every((d) => ink[4 * (i + d) + 3] === 255)) {
          level[(p.y - layer.y + y) * w + p.x - layer.x + x] = -1;
        }
      }
  }
  const restoreEdge = protectFaceFill(level, out);
  let end = 0;
  for (let i = 0; i < level.length; i++) {
    if (level[i] !== 0 || out[4 * i + 3] !== 255) continue;
    if (neighbors.some((d) => nearby(i, i + d) && level[i + d] < 0)) queue[end++] = i;
  }
  for (let k = 0; k < end; k++) {
    const p = queue[k];
    for (const d of neighbors) {
      const i = p + d;
      if (!nearby(p, i) || level[i] !== -1) continue;
      level[i] = level[p] + 1;
      const xs = neighbors
        .map((d) => i + d)
        .filter((j) => nearby(i, j) && out[4 * j + 3] === 255 && level[j] >= 0 && level[j] < level[i]);
      for (let c = 0; c < 3; c++) out[i * 4 + c] = xs.reduce((acc, j) => acc + out[j * 4 + c], 0) / xs.length;
      out[i * 4 + 3] = 255;
      queue[end++] = i;
    }
  }
  if (level.includes(-1)) throw new SelectionProblem('眼口下方缺少可用于补画的肤色，请核对原画和选区。');
  // Relax the fill from all sides. Never diffuse across the mask edge
  // into authored pixels or copy the black lid back onto the skin.
  const extent = end ? level[queue[end - 1]] : 0;
  for (let iteration = 0; iteration < extent; iteration++)
    for (let k = 0; k < end; k++) {
      const i = queue[k];
      if (!level[i]) continue;
      const indices = neighbors.map((d) => i + d).filter((p) => nearby(i, p) && out[4 * p + 3] === 255);
      if (indices.length)
        for (let c = 0; c < 3; c++)
          out[i * 4 + c] = indices.reduce((sum, n) => sum + out[n * 4 + c], 0) / indices.length;
    }
  const texture = canvas(w, h);
  restoreEdge();
  if (!closedAtRest)
    for (const p of features)
      if (classify(p.name) === 'white') lidTexture(out, level, layer, p);
  // The one-pixel guard keeps the fill from copying the old lash or
  // lip edge onto the skin. Restore the exposed part of that guard.
  if (!closedAtRest)
    for (const p of features) {
      if (p.jaw || !['white', 'lash', 'lips'].includes(classify(p.name))) continue;
      const x = Math.max(0, Math.floor(((p.x - layer.x) * w) / layer.w) - 1),
        y = Math.max(0, Math.floor(((p.y - layer.y) * h) / layer.h) - 1);
      const right = Math.min(w, Math.ceil(((p.x + p.w - layer.x) * w) / layer.w) + 1),
        bottom = Math.min(h, Math.ceil(((p.y + p.h - layer.y) * h) / layer.h) + 1);
      if (right <= x || bottom <= y) continue;
      const source = layer.texture.getContext('2d')!.getImageData(x, y, right - x, bottom - y).data;
      for (let v = y; v < bottom; v++)
        for (let u = x; u < right; u++) {
          const i = 4 * (v * w + u),
            j = 4 * ((v - y) * (right - x) + u - x);
          if (level[i / 4] && alpha[i + 3] !== 255) out.set(source.subarray(j, j + 4), i);
        }
    }
  texture.getContext('2d')!.putImageData(image, 0, 0);
  return { ...layer, texture };
}

// Use the paint actually stored with the feature extraction. Recomputing
// it here would mistake a change to the fill algorithm for an author's
// edit. An extraction can carry earlier hand-painted pixels along with it.
// Only advance the baseline where the preceding ink was still untouched.
function selectionInk(work: Active, original: Layer, clean: Uint8ClampedArray) {
  const prior = clean.slice();
  const known = new Uint32Array(prior.buffer);
  let before = new Uint32Array(clean.buffer);
  for (const row of work.doc.past) {
    const changes = row.kind === 'group' ? row.changes : [row];
    const cut = changes.some((op) => op.kind === 'redraw' && op.fromSelection);
    for (const op of changes) {
      if (op.kind !== 'redraw' || op.layer !== original.id) continue;
      const texture = work.textures.get(op.digest);
      if (!texture || texture.width !== original.texture.width || texture.height !== original.texture.height ||
          (['x', 'y', 'w', 'h'] as const).some((k, i) => op.bounds[i] !== original[k]))
        throw new SelectionProblem('脸部轮廓已经改变，请先检查眼口与原画的位置。');
      const next = new Uint32Array(pixels(texture).data.buffer);
      if (cut && op.generated && op.settings.role === 'face') {
        for (let i = 0; i < known.length; i++) if (known[i] === before[i]) known[i] = next[i];
      }
      before = next;
    }
  }
  return prior;
}

export function refillFace(
  layer: Layer,
  original: Layer,
  previous: Active | undefined,
  parts: Piece[],
  repaired = original,
  displayed = layer.texture,
  closedAtRest = false,
  writable?: Uint8ClampedArray,
) {
  const jaw = parts.find((p) => p.jaw && classify(p.name) === 'lips');
  if (
    !previous &&
    !jaw &&
    !closedAtRest &&
    layer.texture === original.texture &&
    displayed === layer.texture
  )
    return behindFeatures(layer, parts);
  if (
    (['x', 'y', 'w', 'h'] as const).some((k) => layer[k] !== original[k]) ||
    layer.texture.width !== original.texture.width ||
    layer.texture.height !== original.texture.height
  )
    throw new SelectionProblem('脸部轮廓已经改变，请先检查眼口与原画的位置。');
  const actual = pixels(layer.texture).data;
  const painted = displayed === layer.texture ? actual : pixels(displayed).data;
  const clean = pixels(original.texture).data;
  const prior = previous ? selectionInk(previous, original, clean) : clean;
  const next = behindFeatures(repaired, parts, closedAtRest);
  const corrected = pixels(next.texture);
  const diff = (a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) =>
    a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3];
  if (jaw) {
    const lower = pixels(jaw.texture).data;
    for (let i = 0; i < lower.length; i += 4) {
      if (!lower[i + 3]) continue;
      const x = jaw.x + ((i / 4) % jaw.w) - layer.x,
        y = jaw.y + Math.floor(i / 4 / jaw.w) - layer.y;
      const k = 4 * (x + layer.texture.width * y);
      if (writable && !writable[k + 3]) continue;
      if (diff(prior, actual, k) || diff(actual, painted, k))
        throw new SelectionProblem('下颌移动区域与已有脸部笔触重叠，请保留原稿或由作者确认。');
    }
  }
  for (let i = 0; i < actual.length; i += 4) {
    if (writable && !writable[i + 3]) {
      corrected.data.set(actual.subarray(i, i + 4), i);
      continue;
    }
    if (diff(actual, painted, i) && diff(corrected.data, prior, i))
      throw new SelectionProblem('眼口选区与已调整的脸部颜色重叠，请作者检查。');
    if (!diff(prior, actual, i)) continue;
    if (diff(corrected.data, clean, i) && diff(corrected.data, actual, i))
      throw new SelectionProblem('新选区与已修改的脸部笔触重叠，请缩小选区或交给作者检查。');
    corrected.data.set(actual.subarray(i, i + 4), i);
  }
  next.texture.getContext('2d')!.putImageData(corrected, 0, 0);
  return next;
}

type Irises = { viewerLeftIris?: Box; viewerRightIris?: Box };

// A source separation may have treated an interior stroke as feathered
// backdrop. A marked jaw can recover the stroke from the archived original
// only inside an exact, opaque ring on this face. No hole or second owner.
export function restoreLipInk(
  work: Active,
  source: HTMLCanvasElement,
  face: Layer,
  area: Box,
  points: Point[],
): Layer {
  const unavailable = new SelectionProblem(
    '下唇的部分笔触无法从原画核实，请检查脸部的分区和遮挡。仅移动口腔标记无法修复。',
  );
  if (
    !work.doc.generated ||
    work.doc.kind !== 'psd' ||
    source.width !== work.page.w ||
    source.height !== work.page.h
  )
    throw unavailable;
  const { x, y, w, h } = face;
  const image = pixels(face.texture);
  const reference = source.getContext('2d')!.getImageData(x, y, w, h).data;
  const mask = canvas(area.w, area.h),
    ctx = mask.getContext('2d')!;
  for (const layer of work.page.layers) {
    if (layer.id === face.id) continue;
    const op = work.figure.structure.redraws.get(layer.id);
    if (op?.fromSelection && (op.settings.role === 'lips' || op.settings.role === 'mouth')) continue;
    ctx.drawImage(layer.texture, layer.x - area.x, layer.y - area.y, layer.w, layer.h);
  }
  const other = pixels(mask).data;
  const ink = image.data;
  const restored = new Set<number>();
  function visit(u: number, v: number) {
    if (u < x || u >= x + w || v < y || v >= y + h) throw unavailable;
    const i = 4 * (u - x + (v - y) * w);
    if (restored.has(i)) return;
    if (!ink[i + 3] || reference[i + 3] !== 255) throw unavailable;
    if (ink[i + 3] === 255) {
      if (ink[i] !== reference[i] || ink[i + 1] !== reference[i + 1] || ink[i + 2] !== reference[i + 2])
        throw unavailable;
      return;
    }
    if (
      u < area.x ||
      v < area.y ||
      u >= area.x + area.w ||
      v >= area.y + area.h ||
      other[4 * (u - area.x + (v - area.y) * area.w) + 3]
    )
      throw unavailable;
    restored.add(i);
  }
  for (const [u, v] of points) visit(u, v);
  for (const i of restored) {
    const u = x + ((i / 4) % w),
      v = y + Math.floor(i / 4 / w);
    for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) visit(u + j, v + k);
  }
  for (const i of restored) ink.set(reference.subarray(i, i + 4), i);
  const texture = canvas(w, h);
  texture.getContext('2d')!.putImageData(image, 0, 0);
  return { ...face, texture };
}

// A replacement-frame smile already has an authorable region. Reuse its
// bounds when the artist only wants to separate the teeth from the lower
// lip. An explicit face mark can override the middle of that region.
export function smileSelection(
  work: Active,
  mode: 'lipLine' | 'darkGap' | 'continuousTeeth',
  point?: number[],
  bounds?: number[],
) {
  const { parts, structure } = work.figure;
  const lips = parts.find(p => p.joint.role === 'lips')?.layer;
  const mouth = parts.find(p => p.joint.role === 'mouth')?.layer;
  if (!lips || !mouth || structure.jaw.size || !structure.redraws.get(lips.id)?.fromSelection ||
      !structure.redraws.get(mouth.id)?.fromSelection)
    throw new SelectionProblem('需要原画里已分开的嘴唇和张嘴画面。请保留独立手稿。');
  const box = bounds ? rectangle.safeParse(bounds).data : lipBounds(work);
  if (!box || (mode === 'lipLine' && (!bounds || point)))
    throw new SelectionProblem('重新选唇线时请框住两个嘴角，不要标记牙齿。');
  const crop = faceWindow(faceOf(work), work.page.w, work.page.h);
  const area = bounds ? featureBox(crop, bounds) : lips;
  if (area.x >= lips.x + lips.w || area.x + area.w <= lips.x ||
      area.y >= lips.y + lips.h || area.y + area.h <= lips.y)
    throw new SelectionProblem('请框住原先的嘴唇和遗漏的嘴角。');
  if (bounds && structure.stains.some((s) =>
    (s.rect || s.sample) && (s.layers.includes(lips.id) || s.layers.includes(mouth.id))))
    throw new SelectionProblem('重新框选会移动已有的局部调色，请保留这处修改。');
  const marks: MouthMarks = { mouth: box };
  if (mode !== 'lipLine') {
    const { x, y, w, h } = area;
    const site = point ?? faceYX(crop, x + Math.floor(w / 2), y + Math.floor(h / 2));
    if (mode === 'darkGap') marks.mouthGap = site;
    else marks.teethBand = site;
  }
  return { marks, lips: lips.id, mouth: mouth.id };
}

export async function featureEdits(
  work: Active,
  source: HTMLCanvasElement,
  hints: Marks | Irises | (MouthMarks & { viewerLeftIris?: never; viewerRightIris?: never }),
  recut?: { side: 'viewerLeft' | 'viewerRight'; eye: Box; layers: ReadonlySet<string> },
): Promise<Redraw[]> {
  const { layer, crop, plate } = portraitInput(work, source);
  const binding = work.figure.structure.bindings;
  const edits: Redraw[] = [];
  const cover = eyeCover(work, layer, crop, 'viewerLeft' in hints ? hints : undefined);
  const hidden = cover && (cover.side === 'right' ? 'viewerLeft' : 'viewerRight');
  if (hidden && hints[`${hidden}Iris`]) throw new SelectionProblem('请勿给被遮挡的眼睛指定虹膜。');
  const extracted = new Map<string, Redraw>();
  for (const op of operations(work.doc.past))
    if (op.kind === 'redraw' && op.fromSelection) extracted.set(op.layer, op);
  const previous = [...extracted.values()].map((r) => {
    const [x, y, w, h] = r.bounds;
    return { id: r.layer, name: r.sourceName, x, y, w, h, jaw: r.jaw, texture: work.textures.get(r.digest)! };
  });
  const parts: Piece[] = [];
  const missing: string[] = [];
  let irisLimit: IrisLimit | undefined;
  let rejected: EyeOwnershipIssue | undefined;
  const marker = 'mouth' in hints && jawMark(crop, hints);
  const mouthOnly = 'mouth' in hints && !('viewerLeft' in hints);
  const correcting = extracted.size > 0 && (hints.viewerLeftIris || hints.viewerRightIris || marker || mouthOnly);
  const full = !correcting && 'viewerLeft' in hints ? hints : undefined;
  if (!full && !correcting && !recut) throw new SelectionProblem('请先分别框选完整的眼睛和嘴唇。');
  const lip = (full || marker || mouthOnly) && 'mouth' in hints && featureBox(crop, hints.mouth);
  const replacingMouth = lip && !full;
  if (lip && !full && previous.some((p) => classify(p.name) === 'white' && lip.y < p.y + p.h))
    throw new SelectionProblem('口部选区覆盖原有眼部，请重新框选嘴唇。');
  const original = work.original.page.layers.find((l) => l.id === layer.id);
  if (!original) throw new SelectionProblem('脸部缺少对应的原稿图层。');
  if (full && lip) {
    const left = featureBox(crop, full.viewerLeft),
      right = featureBox(crop, full.viewerRight);
    if (left.x + left.w > right.x || lip.y <= Math.max(left.y, right.y))
      throw new SelectionProblem('眼口定位交叠，请核对局部坐标。');
  }
  for (const [name, side, hint] of [
    ['viewerLeft', 'R', hints.viewerLeftIris],
    ['viewerRight', 'L', hints.viewerRightIris],
  ] as const) {
    if (hidden === name || (recut ? recut.side !== name : !full && !hint)) continue;
    try {
      const placement = Array.isArray(hint) ? featureBox(crop, hint) : hint;
      const box = full ? featureBox(crop, full[name]) : recut?.eye;
      let cut: Piece[];
      if (box) {
        // A recut first needs an independently supported opening. Calibrate
        // on that new aperture, never on the eyelid mask being replaced.
        cut = eyeLayers(plate, box, side, recut ? undefined : placement);
        const [white] = cut;
        if (
          layer.x === original.x &&
          layer.y === original.y &&
          [layer, original].every(
            (p) =>
              Number.isInteger(p.x) &&
              Number.isInteger(p.y) &&
              p.w === p.texture.width &&
              p.h === p.texture.height,
          )
        ) {
          const actual = work.figure.parts.find((p) => p.layer.id === layer.id)!.map;
          const samples = [...new Set([original.texture, layer.texture, actual])].map(
            (t) =>
              t.getContext('2d')!.getImageData(white.x - layer.x, white.y - layer.y, white.w, white.h).data,
          );
          cut = completeSclera(plate, cut, samples);
        }
        if (recut && placement) {
          const [opening] = assertEyeOwnership(work, cut);
          const lids = cut.filter((p) => ['lash', 'blink'].includes(classify(p.name)));
          cut = [...irisLayers(plate, opening, placement, side), ...lids];
        }
      } else if (placement) {
        // The last eye and lip boxes may be stale. Use only the original
        // aperture on this side and keep the face, lids and lips intact.
        const eye = previous.find((p) => p.name === 'eye_' + side + '_sclera');
        if (!eye || binding.get(eye.id)?.role !== 'white')
          throw new SelectionProblem('找不到原眼孔，请先检查眼白层。');
        if (paintedEye(work, eye.id)) {
          const layers = calibratePaintedIris(work, eye, placement, side);
          if (cover) requireCover(work, cover, layers[0]);
          parts.push(...layers);
          continue;
        }
        cut = irisLayers(plate, eye, placement, side);
      } else continue;
      if (cover) requireCover(work, cover, cut[0]);
      parts.push(...assertEyeOwnership(work, cut));
    } catch (error) {
      if (error instanceof EyeOwnershipIssue) {
        if (recut) throw new SelectionProblem(error.message, undefined, error);
        rejected ??= error;
        missing.push(name + ' ' + error.message);
        continue;
      }
      if (!(
        error instanceof EyeSelectionIssue ||
        (error instanceof Error && /^(无法分清|需要完整)/.test(error.message))
      ))
        throw error;
      if (recut) throw new SelectionProblem(error.message);
      const iris = error instanceof EyeSelectionIssue ? error.target === 'iris' : !!hint;
      if (full && hint && error instanceof EyeSelectionIssue && error.maxWidth)
        irisLimit = {
          field: name === 'viewerLeft' ? 'viewerLeftIris' : 'viewerRightIris',
          maxWidth: error.maxWidth,
        };
      missing.push(name + (iris ? 'Iris ' : ' ') + error.message);
    }
  }
  let repaired = original;
  if (lip) {
    try {
      const recover = (area: Box, points: Point[]) => {
        repaired = restoreLipInk(work, source, original, area, points);
        return repaired;
      };
      const jaw = marker ? { ...marker, face: original, recover } : closedJaw(work, original, parts, lip);
      parts.push(...faceMouth(work, original, plate, lip, jaw, 'mouth' in hints && ((mouthOnly && !marker) || hints.splitLipLine)));
    } catch (error) {
      if (error instanceof MouthGapIssue || !(error instanceof Error && /^无法找到/.test(error.message))) throw error;
      missing.push('mouth ' + error.message);
    }
  }
  if (missing.length)
    throw new SelectionProblem(
      missing.join(' ') + ' Keep all other boxes unchanged.',
      missing.length === 1 ? irisLimit : undefined,
      rejected,
    );
  for (const prev of previous) {
    if (binding.get(prev.id)?.role !== 'light') continue;
    if (!full && !parts.some((p) => p.name === prev.name.replace(/highlight$/, 'sclera'))) continue;
    if (!parts.some((p) => p.name === prev.name))
      throw new SelectionProblem('新选区没有保留原有眼部高光，请检查对应的眼角和瞳孔。');
  }
  if (full || replacingMouth || recut) {
    let next = parts;
    if (replacingMouth)
      next = [
        ...previous.filter((p) => !['mouth', 'lips'].includes(classify(p.name))),
        ...parts,
      ];
    const displayed = work.figure.parts.find((p) => p.layer.id === layer.id)?.map;
    // Fill depth depends on the whole face. A local correction can only
    // replace the old and new ink of the selected eye or mouth.
    let writable: Uint8ClampedArray | undefined;
    if (recut || replacingMouth) {
      if (recut) next = [...previous.filter((p) => !recut.layers.has(p.id)), ...parts];
      const mask = canvas(layer.texture.width, layer.texture.height);
      const ctx = mask.getContext('2d')!;
      ctx.scale(mask.width / layer.w, mask.height / layer.h);
      const prior = previous.filter((p) => recut ? recut.layers.has(p.id) : classify(p.name) === 'lips');
      for (const p of [...prior, ...parts]) {
        const role = classify(p.name);
        if (recut ? role === 'blink' : role !== 'lips') continue;
        const left = p.x - layer.x, top = p.y - layer.y;
        ctx.drawImage(p.texture, left, top, p.w, p.h);
        // A jaw can expose the one-texel fill guard of the previous
        // closed lips. Include that footprint in the usual edit checks.
        if (!recut && !p.jaw)
          for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]])
            ctx.drawImage(p.texture, left + dx, top + dy, p.w, p.h);
      }
      writable = pixels(mask).data;
    }
    const base = refillFace(layer, original, previous.length ? work : undefined, next, repaired, displayed, false, writable);
    const settings = binding.get(layer.id)!;
    if (!recut || !sameInk(layer, base))
      edits.push(
        await makeRedraw(base, layer, cover ? { ...settings, coveredEye: cover } : settings, true, true),
      );
  }
  const prior = edits.length;
  await appendFeatures(work, edits, parts, extracted, !!full, recut?.layers);
  if (recut && edits.length === prior) throw new SelectionProblem('这次框选没有改变眼睛。');
  if (replacingMouth && edits.length === prior) throw new SelectionProblem('嘴唇选区与当前工程相同，未改动工程。');
  if (!edits.length) throw new SelectionProblem('选中的虹膜已在当前位置，未改动工程。');
  return edits;
}

// Re-encoding a reopened canvas can change PNG bytes without changing
// any sampled ink. An unchanged cut must not become an author revision.
function sameInk(a: Piece, b: Piece, footprintOnly = false) {
  if (
    a.x !== b.x ||
    a.y !== b.y ||
    a.w !== b.w ||
    a.h !== b.h ||
    a.texture.width !== b.texture.width ||
    a.texture.height !== b.texture.height
  )
    return false;
  const right = pixels(b.texture).data;
  return pixels(a.texture).data.every((n, i) => (footprintOnly && i % 4 !== 3) || n === right[i]);
}

async function appendFeatures(
  work: Active,
  edits: Redraw[],
  parts: Piece[],
  extracted: Map<string, Redraw>,
  full: boolean,
  recut?: ReadonlySet<string>,
) {
  const binding = work.figure.structure.bindings;
  let anchor = faceOf(work).id;
  let last = Math.max(...work.page.layers.map((l) => Number(l.id.slice(1))));
  const existing = work.figure.parts.flatMap((p) => [p, ...(p.lens ?? [])]);
  for (const p of parts) {
    const role = classify(p.name);
    const prior = existing.filter(
      (q) =>
        q.joint.role === role &&
        (!p.name.startsWith('eye_') || q.joint.dir === (p.name.startsWith('eye_L_') ? 1 : -1)),
    );
    if (prior.length > 1) throw new Error('该部位包含多层手稿，请分层审阅。');
    const found = prior[0]?.layer;
    const sameMouth = found && !full && (role === 'mouth' || role === 'lips') &&
      work.figure.structure.jaw.has(found.id) === !!p.jaw;
    // A recut cannot repaint a highlight. Reuse its exact archived colours
    // when every covered pixel and its opacity remain in place.
    if (found && (recut?.has(found.id) || sameMouth) && sameInk(found, p, role === 'light')) {
      anchor = found.id;
      continue;
    }
    const piece = { ...p, id: found?.id ?? 'p' + ++last };
    const patch = await makeRedraw(
      piece,
      piece,
      found ? binding.get(found.id)! : { role },
      true,
      true,
      found ? undefined : { anchor, position: 'front' },
    );
    const baseline = extracted.get(piece.id);
    if (p.jaw) patch.jaw = true;
    if ((role === 'lips' || role === 'mouth') && found && !baseline)
      throw new SelectionProblem('口部包含独立手稿，请保留原稿或由作者确认。');
    if (baseline) {
      const same = (p: Redraw) =>
        p.jaw === baseline.jaw &&
        p.digest === baseline.digest &&
        p.bounds.every((n, i) => n === baseline.bounds[i]);
      if (!full && role === 'light' && !same(patch))
        throw new SelectionProblem('新框会移动已有反光，请保留原画的高光位置。');
      // Re-extracting another part must leave an edited iris or lip alone.
      if (same(patch)) {
        anchor = piece.id;
        continue;
      }
      const latest = work.figure.structure.redraws.get(piece.id);
      if (!latest || !same(latest))
        throw new SelectionProblem('选区与单独修改过的眼口图层重叠，请保留该部位原有框选或交给作者确认。');
    }
    edits.push({ ...patch, fromSelection: true });
    anchor = piece.id;
  }
}
