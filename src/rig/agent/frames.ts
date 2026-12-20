import { canvas, pixels, tint } from '../artwork';
import type { Playhead } from '../document';
import { idlePose } from '../idle';
import { lensPaint } from '../iris-motion';
import { blinkReviewTime, duration, mouthPeakMs, openingMs, poseMesh, sample, neutral, eyeTimes, blinkTiming, restPose, supportsSway, type Pose, type Motion } from '../rig';
import { pixelDifferences } from './take-comparison';
import { referenceWindow } from './playback';
import { Stage, type Figure } from '../stage';
import { compositionStrip, contactSheet, type Contact, type RevealDetail } from './contacts';
import { inspectOpenings, type Opening } from './openings';
import { inspectSeams, type Overlap } from './seams';
import { inspectMatte } from './matte';
import { inspectTrails } from './trail';
import type { Active } from '../project';

type Part = Figure['parts'][number];
type Focus = 'all' | 'face' | 'chest';
type LayerInfo = { id: string; name: string; role: string; bounds: [number, number, number, number] };

// Give the director a chance to act before the final export. Compare the
// same pose with and without free movement, excluding the body translation.
// The delivery check still measures the actual GLB at its own key times.
export function draftSwing(figure: Figure) {
  const { motion } = figure.structure;
  const times = Array.from({ length: 16 }, (_, i) => (i + 1) * duration / 32);
  const frames = times.map(ms => sample(motion, ms));
  return figure.parts.flatMap(({ mesh, joint, layer }) => {
    if (!supportsSway(joint)) return [];
    const channel = joint.role === 'hair' ? 'hairFlow' : 'clothFlow';
    let peakPx = 0, peakMs = 0;
    const vertices = new Set(mesh.triangles);
    for (const [i, pose] of frames.entries()) {
      const active = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
      const still = poseMesh(mesh, layer, joint, { ...pose, [channel]: 0 }, motion.leftCorrection);
      for (const v of vertices) {
        const k = 2 * v;
        const distance = Math.hypot(active[k] - still[k], active[k + 1] - still[k + 1]);
        if (distance > peakPx) {
          peakPx = distance;
          peakMs = times[i];
        }
      }
    }
    return [{ id: layer.id, peakPx: +peakPx.toFixed(3), peakMs }];
  });
}

// A name or a non-zero motion parameter doesn't prove the control still
// reaches the mesh. In particular a rigid attachment can bypass the limb.
export function armResponse(figure: Figure) {
  const response: { left?: number; right?: number } = {};
  for (const { mesh, layer, joint } of figure.parts) {
    if (joint.role !== 'arm' && joint.role !== 'sleeve') continue;
    const side = joint.dir > 0 ? 'left' : 'right';
    const bent = poseMesh(mesh, layer, joint, { ...neutral, [side + 'Inward']: 1 }, 0);
    const rest = poseMesh(mesh, layer, joint, neutral, 0);
    let travel = 0;
    for (const index of mesh.triangles) {
      const k = index * 2;
      travel = Math.max(travel, Math.hypot(bent[k] - rest[k], bent[k + 1] - rest[k + 1]));
    }
    response[side] = Math.max(response[side] ?? 0, Math.round(travel * 100) / 100);
  }
  return response;
}

// The compositor draws a clipped iris and its highlights with the white,
// even when a later edit moved the eye as a group.
export function inspectLayers(figure: Figure): LayerInfo[] {
  return figure.parts.flatMap((part) =>
    [part, ...(part.lens ?? [])].map(({ layer, joint }): LayerInfo => ({
      id: layer.id,
      name: layer.name,
      role: joint.role,
      bounds: [layer.x, layer.y, layer.w, layer.h],
    })),
  );
}

function isolate(figure: Figure, ids: Set<string>): Figure {
  const blank = canvas(1, 1);
  const selected = ({ layer }: Part) => ids.has(layer.id);
  const parts = figure.parts.map((part) => {
    const visible = selected(part);
    const { layer, lens } = part;
    if (!lens) return visible ? part : { ...part, map: blank };
    const children = lens.filter(selected);
    if (visible && children.length === lens.length) return part;
    if (!visible && !children.length) return { ...part, map: blank };

    // Preserve the original eye mesh, lid and gaze. A selected child still
    // needs its parent's alpha mask when the white itself is hidden.
    const { width, height } = layer.texture;
    let backing: HTMLCanvasElement | undefined;
    if (visible && part.joint.pupil) {
      backing = canvas(width, height);
      backing.getContext('2d')!.drawImage(part.map, 0, 0);
    } else if (visible) {
      backing = canvas(width, height);
      const image = pixels(layer.texture);
      for (const stain of figure.structure.stains)
        if (stain.layers.includes(layer.id)) tint(image.data, width, height, layer, figure.page, stain);
      backing.getContext('2d')!.putImageData(image, 0, 0);
    }
    return { ...part, map: lensPaint(layer, backing, children, !!part.joint.pupil) };
  });
  return { ...figure, parts };
}

// Fit the union of the poses once. A wide/off-centre author page should
// not shrink a character or cause the inspection camera to pan per frame.
export function motionBounds(
  figure: Figure,
  poses: Pose[],
  view: Stage['view'],
  chest: boolean,
  layers?: ReadonlySet<string>,
) {
  const { page, parts, structure } = figure;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity,
    wrist = -Infinity;
  for (const { joint, layer, mesh, lens } of parts) {
    if (layers) {
      if (!layers.has(layer.id) && !lens?.some((p) => layers.has(p.layer.id))) continue;
      // A folded lid can be invisible at every requested time. Include its
      // own footprint so an empty result is still a meaningful inspection.
      left = Math.min(left, layer.x);
      right = Math.max(right, layer.x + layer.w);
      top = Math.min(top, layer.y);
      bottom = Math.max(bottom, layer.y + layer.h);
    } else if (chest && !['body', 'collar', 'arm', 'sleeve'].includes(joint.role)) continue;
    for (const pose of poses) {
      const xy = poseMesh(mesh, layer, joint, pose, structure.motion.leftCorrection);
      for (let i = 0; i < xy.length; i += 2) {
        left = Math.min(left, xy[i]);
        right = Math.max(right, xy[i]);
        top = Math.min(top, xy[i + 1]);
        bottom = Math.max(bottom, xy[i + 1]);
        if (joint.role === 'arm') wrist = Math.max(wrist, xy[i + 1]);
      }
    }
  }
  if (!(right > left && bottom > top)) throw new Error('没有可查看的肩袖或躯干图层');
  if (!layers && chest && wrist > top) bottom = wrist;
  const margin = Math.max(right - left, bottom - top) * 0.05;
  return {
    x: ((left - margin) / page.w - view.x) / view.span,
    y: ((top - margin) / page.h - view.y) / view.span,
    w: (right - left + 2 * margin) / page.w / view.span,
    h: (bottom - top + 2 * margin) / page.h / view.span,
  };
}

// Stage.focus keeps the page aspect ratio. Crop excess space on a wide
// canvas without pulling a face near the edge back to the page centre.
function faceBounds(figure: Figure, view: Stage['view']) {
  const { page, parts } = figure;
  const face = parts.find((p) => p.joint.role === 'face')!.layer;
  const side = 1.25 * Math.max(face.w, face.h);
  const w = Math.min(1, side / (page.w * view.span));
  const h = Math.min(1, (side * 1.25) / (page.h * view.span));
  const cx = ((face.x + face.w / 2) / page.w - view.x) / view.span;
  const cy = ((face.y + face.h / 2) / page.h - view.y) / view.span;
  return { x: Math.max(0, Math.min(1 - w, cx - w / 2)), y: Math.max(0, Math.min(1 - h, cy - h / 2)), w, h };
}

export type Preview = (
  frame: Uint8Array<ArrayBuffer>,
  name?: string,
  details?: HTMLCanvasElement,
  detailName?: string,
) => void;

export function playback(motion: Motion) {
  const times = eyeTimes(motion);
  if (motion.closedAtRest || blinkTiming(motion).retimed) return times;
  return [0, times[1], times[2], 1460, 2220, duration];
}

export function motionDetails(work: Active, original: HTMLCanvasElement) {
  const overlaps: Overlap[] = [];
  const seams = inspectSeams(work.figure, overlaps);
  const matte = inspectMatte(work.figure, original);
  const revealed: RevealDetail[] = inspectTrails(work).revealed.map((area, i) => ({
    ...area,
    detail: seams.length + matte.length + i + 1,
    reveal: i + 1,
  }));
  const contacts: Contact[] = [...seams, ...matte, ...revealed];
  const cuts = inspectOpenings(work, original);
  const openings: Opening[] = cuts.map(({ layer, bounds, texels }, i) => ({
    layer,
    bounds,
    pixels: texels.length,
    ms: 1460,
    detail: contacts.length + i + 1,
  }));
  return {
    seams,
    matte,
    revealed,
    overlaps,
    openings,
    masks: new Map(openings.map((o, i) => [o.detail, cuts[i]])),
    contacts: [...contacts, ...openings],
  };
}

function comparisons(page?: HTMLCanvasElement, details?: HTMLCanvasElement) {
  if (!page || !details) return page ?? details;
  const strip = canvas(Math.max(page.width, details.width), page.height + details.height);
  const g = strip.getContext('2d')!;
  g.drawImage(page, 0, 0);
  g.drawImage(details, 0, page.height);
  return strip;
}

// A face close-up can make a motion smaller than a display pixel look
// convincing. Fit the complete figure once, then crop without zooming.
// Only the mouth drive changes. A pre-existing smile can remain at zero.
export function mouthStudy(
  figure: Figure,
  stage: Pick<Stage, 'focus' | 'view' | 'draw'>,
  surface: HTMLCanvasElement,
  poses: Pose[],
) {
  const mouth = figure.parts.find((p) => p.joint.role === 'mouth');
  if (!mouth?.mesh.triangles.length || !figure.parts.some((p) => p.joint.role === 'lips')) return;
  const { motion } = figure.structure;
  const peak = sample(motion, mouthPeakMs);
  const { width, height } = referenceWindow;
  const cropHeight = 176;
  stage.focus('all');
  const { view } = stage;
  const box = motionBounds(figure, [...poses, peak], view, false);
  const scale = Math.min(width / (box.w * surface.width), height / (box.h * surface.height));
  const toScreen = scale * surface.height / (figure.page.h * view.span);
  const frame = canvas(width, cropHeight);
  const g = frame.getContext('2d')!;
  const strip = canvas(3 * width, cropHeight + 27);
  const ctx = strip.getContext('2d')!;
  ctx.fillStyle = '#202933';
  ctx.fillRect(0, 0, strip.width, strip.height);
  ctx.fillStyle = '#fff';
  ctx.font = '600 16px system-ui, sans-serif';
  ctx.textAlign = 'center';
  const { mesh, layer, joint } = mouth;
  const closed = poseMesh(mesh, layer, joint, { ...peak, mouth: 0 }, motion.leftCorrection);
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const i of mesh.triangles) {
    left = Math.min(left, closed[2 * i]);
    right = Math.max(right, closed[2 * i]);
    top = Math.min(top, closed[2 * i + 1]);
    bottom = Math.max(bottom, closed[2 * i + 1]);
  }
  const x = width / 2 - ((left + right) / 2 - view.x * figure.page.w) * toScreen;
  const y = cropHeight * 0.66 - ((top + bottom) / 2 - view.y * figure.page.h) * toScreen;
  const names = ['开口为零', '当前动作', '开口最大'];
  let first: Uint8Array | undefined;
  const trials = [0, peak.mouth, 1].map((drive, i) => {
    const pose = { ...peak, mouth: drive };
    stage.draw(pose);
    g.fillStyle = '#485562';
    g.fillRect(0, 0, width, cropHeight);
    g.imageSmoothingQuality = 'high';
    g.drawImage(surface, x, y, surface.width * scale, surface.height * scale);
    ctx.drawImage(frame, i * width, 0);
    ctx.fillText(names[i] + ' · ' + width + ' × ' + height, (i + 0.5) * width, cropHeight + 19);
    const data = new Uint8Array(g.getImageData(0, 0, width, cropHeight).data.buffer);
    first ??= data;
    const { changedPixels, maxDelta } = pixelDifferences(first, data, width, cropHeight);
    const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    let low = Infinity, high = -Infinity;
    for (const v of mesh.triangles) {
      const dy = xy[2 * v + 1] - closed[2 * v + 1];
      low = Math.min(low, dy);
      high = Math.max(high, dy);
    }
    return { drive, travelSpanPx: Number(((high - low) * toScreen).toFixed(2)), changedPixels, maxDelta };
  });
  return {
    strip,
    measures: { fit: [width, height], ms: mouthPeakMs, layer: layer.id, trials },
  };
}

type MouthStudy = NonNullable<ReturnType<typeof mouthStudy>>;

// A closed lid can hide part of the iris left on the skin. Keep the
// complete expression and its backing at exactly the same scale and time.
export function blinkStudy(figure: Figure, stage: Pick<Stage, 'focus' | 'view' | 'draw'>, surface: HTMLCanvasElement) {
  const { motion } = figure.structure;
  const face = figure.parts.find((p) => p.joint.role === 'face');
  const eyes = new Set(figure.parts.filter(({ joint }) =>
    ['eye', 'white', 'lash', 'blink'].includes(joint.role),
  ).map(({ layer }) => layer.id));
  if (!face || !eyes.size || !motion.blink) return;
  const open = motion.closedAtRest ? openingMs : 0;
  const closed = blinkReviewTime(motion, 'blinkMs');
  const poses = [sample(motion, open), sample(motion, closed)];
  stage.focus('face');
  const box = motionBounds(figure, poses, stage.view, false, eyes);
  const width = 384, height = 164;
  const frame = canvas(width, height);
  const g = frame.getContext('2d')!;
  const strip = canvas(width * 3, height + 26);
  const ctx = strip.getContext('2d')!;
  ctx.fillStyle = '#202933';
  ctx.fillRect(0, 0, strip.width, strip.height);
  ctx.fillStyle = '#fff';
  ctx.font = '600 16px system-ui, sans-serif';
  ctx.textAlign = 'center';
  const scale = Math.min(width / (box.w * surface.width), height / (box.h * surface.height));
  const x = width / 2 - (box.x + box.w / 2) * surface.width * scale;
  const y = height / 2 - (box.y + box.h / 2) * surface.height * scale;
  for (const [i, label] of [open + ' ms', closed + ' ms', '仅脸部底层 · ' + closed + ' ms'].entries()) {
    stage.draw(poses[i ? 1 : 0], undefined, i === 2 ? face.layer.id : undefined);
    g.fillStyle = '#485562';
    g.fillRect(0, 0, width, height);
    g.drawImage(surface, x, y, surface.width * scale, surface.height * scale);
    ctx.drawImage(frame, i * width, 0);
    ctx.fillText(label, (i + 0.5) * width, height + 19);
  }
  return strip;
}

export async function reviewMotion(
  work: Active,
  original: HTMLCanvasElement,
  show?: Preview,
  position?: Playhead,
  focus: Focus = 'all',
  times = playback(work.figure.structure.motion),
  delivered?: {
    sheet: HTMLCanvasElement;
    overview?: HTMLCanvasElement;
    mouthStrip?: HTMLCanvasElement;
    idleStrip?: HTMLCanvasElement;
  },
  comparison?: HTMLCanvasElement,
) {
  const details = motionDetails(work, original);
  let mouthTrial: MouthStudy['measures'] | undefined;
  if (delivered) {
    let closeUps: HTMLCanvasElement | undefined;
    if (details.contacts.length) {
      const surface = canvas(1, 1);
      const stage = new Stage(surface);
      try {
        stage.load(work.figure);
        closeUps = contactSheet(work.figure, stage, surface, original, details.contacts);
      } finally {
        stage.dispose();
      }
    }
    const { sheet, overview } = delivered;
    const sample = await present(
      sheet,
      comparisons(overview, closeUps),
      show,
      comparisons(comparisons(delivered.mouthStrip, delivered.idleStrip), comparison),
      overview ? '原画对照' : undefined,
    );
    return { ...details, sample, mouthTrial };
  }
  const sample = await filmstrip(work.figure, focus, times, undefined, undefined, {
    original,
    position,
    contacts: details.contacts,
    onTrial: (trial) => { mouthTrial = trial; },
    show,
  });
  return { ...details, sample, mouthTrial };
}

export async function filmstrip(
  figure: Figure,
  focus: Focus,
  times: number[],
  layers?: string[],
  bounds?: [number, number, number, number],
  review?: { original: HTMLCanvasElement; show?: Preview } & (
    | { contacts: Contact[]; position?: Playhead; onTrial?: (trial: MouthStudy['measures']) => void }
    | { trails: RevealDetail[] }
  ),
  reference?: HTMLCanvasElement,
): Promise<Uint8Array<ArrayBuffer>> {
  if (
    times.length < 3 ||
    times.length > 6 ||
    times.some((t) => !Number.isInteger(t) || t < 0 || t > duration)
  )
    throw new Error(`请选择 3 至 6 个时刻，范围是 0 至 ${duration} 毫秒`);
  if (!['all', 'face', 'chest'].includes(focus)) throw new Error('未知的预览范围');
  if (focus === 'face' && !figure.parts.some((p) => p.joint.role === 'face'))
    throw new Error('没有可查看的脸部图层');
  if (layers) {
    const known = new Set(inspectLayers(figure).map((layer) => layer.id));
    if (!layers.length || layers.some((id) => !known.has(id))) throw new Error('请选择工程中已有的图层');
    if (reference && bounds && (layers.length > 4 || layers.length !== new Set(layers).size))
      throw new Error('局部对照一次可选一到四个不同的图层。');
  }

  const poses = times.map((t) => sample(figure.structure.motion, t));
  const columns = times.length === 4 ? 2 : 3;
  const rows = Math.ceil(times.length / columns);
  const width = 1152 / columns;
  const height = focus === 'chest' ? 344 : 476;
  const sheet = canvas(1152, (height + 36) * rows);
  const ctx = sheet.getContext('2d')!;
  ctx.fillStyle = '#141a22';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.font = '600 18px system-ui, sans-serif';
  ctx.textAlign = 'center';
  // Resample at a consistent origin. Moving a fractional crop across the
  // sheet can introduce rounding differences between identical poses.
  const tile = canvas(width - 4, height - 2);
  const frame = tile.getContext('2d')!;
  frame.imageSmoothingQuality = 'high';
  frame.fillStyle = '#485562';

  const surface = canvas(1, 1);
  const stage = new Stage(surface);
  let details: HTMLCanvasElement | undefined;
  let trial: MouthStudy | undefined;
  let eyes: HTMLCanvasElement | undefined;
  try {
    const selected = layers && !(reference && bounds) ? new Set(layers) : undefined;
    stage.load(selected ? isolate(figure, selected) : figure);
    const face = focus === 'face' && !selected && !bounds;
    stage.focus(face ? 'face' : 'all');
    const region = () => {
      const [x, y, w, h] = bounds!;
      const pad = Math.max(w, h) * 0.35;
      const { page } = figure;
      const { span, x: left, y: top } = stage.view;
      return {
        x: ((x - pad) / page.w - left) / span,
        y: ((y - pad) / page.h - top) / span,
        w: (w + 2 * pad) / page.w / span,
        h: (h + 2 * pad) / page.h / span,
      };
    };
    const crop = bounds
      ? region()
      : face
        ? faceBounds(figure, stage.view)
        : motionBounds(figure, poses, stage.view, focus === 'chest', selected);
    const w = crop.w * surface.width,
      h = crop.h * surface.height;
    const scale = Math.min((width - 8) / w, (height - 4) / h);
    for (const [index, pose] of poses.entries()) {
      stage.draw(pose);
      const row = Math.floor(index / columns);
      const cells = Math.min(columns, times.length - row * columns);
      const x = ((index % columns) + (columns - cells) / 2) * width;
      const y = row * (height + 36);
      // Fit the full region, then use any spare space for surrounding art.
      // Clipping the source to the wrists would cut a long sleeve mid-tile.
      frame.fillRect(0, 0, tile.width, tile.height);
      frame.drawImage(
        surface,
        tile.width / 2 - (crop.x * surface.width + w / 2) * scale,
        tile.height / 2 - (crop.y * surface.height + h / 2) * scale,
        surface.width * scale,
        surface.height * scale,
      );
      ctx.drawImage(tile, x + 2, y + 2);
      ctx.fillStyle = '#f2f6fa';
      ctx.fillText(times[index] + ' ms', x + width / 2, y + height + 24);
    }
    if (reference && bounds) {
      stage.focus('page');
      stage.draw(restPose(figure.structure.motion));
      details = referenceDetail(reference, surface, bounds);
      if (layers) {
        const ms = times[1];
        const comparison = layerDetail(figure, stage, surface, bounds, layers, ms);
        details = comparisons(details, comparison);
      }
    } else if (review && 'trails' in review) {
      details = contactSheet(figure, stage, surface, review.original, review);
    } else if (review) {
      eyes = blinkStudy(figure, stage, surface);
      if (review.onTrial) trial = mouthStudy(figure, stage, surface, poses);
      stage.focus('page');
      const idleAt = review.position?.idleAt;
      const evaluate = idleAt === undefined ? sample : idlePose;
      const overview = compositionStrip(
        figure.page,
        review.original,
        idleAt === undefined ? '试放' : '待机',
        idleAt ?? review.position?.at ?? times[Math.floor(times.length / 2)],
        (ms) => {
          stage.draw(evaluate(figure.structure.motion, ms));
          return surface;
        },
      );
      const contacts = review.contacts.length
        ? contactSheet(figure, stage, surface, review.original, review.contacts)
        : undefined;
      details = comparisons(overview, contacts);
    }
  } finally {
    stage.dispose();
  }
  if (trial && review && 'contacts' in review) review.onTrial?.(trial.measures);
  return present(sheet, details, review?.show, comparisons(eyes, trial?.strip), review ? '原画对照' : undefined);
}

// Compare overlapping paint with the camera and the full rig fixed.
// An isolated stroke can be completely covered in the actual frame.
function layerDetail(
  figure: Figure,
  stage: Stage,
  surface: HTMLCanvasElement,
  [x, y, w, h]: [number, number, number, number],
  layers: string[],
  ms: number,
) {
  const all = inspectLayers(figure).map((layer) => layer.id);
  const pose = sample(figure.structure.motion, ms);
  const scale = Math.min(376 / w, 216 / h);
  const row = Math.ceil(h * scale) + 34;
  const board = canvas(1152, row * layers.length);
  const g = board.getContext('2d')!;
  g.fillStyle = '#141a22';
  g.fillRect(0, 0, board.width, board.height);
  g.font = '16px system-ui';
  g.textAlign = 'center';
  const draw = (i: number, column: number, label: string) => {
    const left = column * 384 + (384 - w * scale) / 2;
    const top = i * row + 28;
    const sx = surface.width / figure.page.w, sy = surface.height / figure.page.h;
    g.fillStyle = '#eef1f6';
    g.fillText(label, column * 384 + 192, top - 8);
    g.fillStyle = '#485562';
    g.fillRect(left, top, w * scale, h * scale);
    g.drawImage(surface, x * sx, y * sy, w * sx, h * sy, left, top, w * scale, h * scale);
  };
  stage.draw(pose);
  layers.forEach((_, i) => draw(i, 0, ms + ' ms'));
  for (const [i, id] of layers.entries()) {
    stage.load(isolate(figure, new Set([id])));
    stage.draw(pose);
    draw(i, 1, '仅 ' + id);
    stage.load(isolate(figure, new Set(all.filter((other) => other !== id))));
    stage.draw(pose);
    draw(i, 2, '隐藏 ' + id);
  }
  return board;
}

async function present(
  sheet: HTMLCanvasElement,
  details?: HTMLCanvasElement,
  show?: Preview,
  comparison?: HTMLCanvasElement,
  detailName?: string,
) {
  if (!details && !comparison) {
    const frame = await encode(sheet);
    show?.(frame);
    return frame;
  }
  // A source and one current image must suffice for a two-image model.
  // Keep the two views separate at full size in the authoring window.
  if (show) show(await encode(sheet), '试放画面', details, detailName);
  const combined = canvas(sheet.width, sheet.height + (details?.height ?? 0) + (comparison?.height ?? 0));
  const out = combined.getContext('2d')!;
  out.drawImage(sheet, 0, 0);
  if (comparison) out.drawImage(comparison, Math.floor((sheet.width - comparison.width) / 2), sheet.height);
  if (details) out.drawImage(details, 0, sheet.height + (comparison?.height ?? 0));
  return encode(combined);
}

// Place original and rendered ink on the same document grid. Axes stay
// in source pixels even when the preview is supersampled or downscaled.
function referenceDetail(
  source: HTMLCanvasElement,
  surface: HTMLCanvasElement,
  [x, y, w, h]: [number, number, number, number],
) {
  const scale = Math.min(508 / w, 416 / h);
  const board = canvas(1152, Math.ceil(h * scale) + 88);
  const ctx = board.getContext('2d')!;
  ctx.fillStyle = '#141a22';
  ctx.fillRect(0, 0, board.width, board.height);
  ctx.font = '14px system-ui';
  const base = 10 ** Math.floor(Math.log10(52 / scale));
  const step = [1, 2, 5, 10].map((k) => k * base).find((n) => n * scale >= 52) ?? 10 * base;
  for (const [column, img] of [source, surface].entries()) {
    const left = column * 576 + 46 + (508 - w * scale) / 2;
    const top = 64;
    ctx.fillStyle = '#eff4fa';
    ctx.textAlign = 'center';
    ctx.fillText(column ? '当前原姿态' : '原画', column * 576 + 288, 22);
    ctx.fillStyle = '#566371';
    ctx.fillRect(left, top, w * scale, h * scale);
    const sx = img.width / source.width,
      sy = img.height / source.height;
    ctx.imageSmoothingEnabled = scale < 1;
    ctx.drawImage(img, x * sx, y * sy, w * sx, h * sy, left, top, w * scale, h * scale);
    ctx.fillStyle = '#d5e9ec';
    ctx.strokeStyle = 'rgba(74,216,236,.32)';
    ctx.beginPath();
    const increment = Math.max(1, Math.round(step));
    for (let u = Math.ceil(x / increment) * increment; u <= x + w; u += increment) {
      const px = left + (u - x) * scale;
      ctx.fillText(String(u), px, top - 9);
      ctx.moveTo(px, top);
      ctx.lineTo(px, top + h * scale);
    }
    ctx.textAlign = 'right';
    for (let v = Math.ceil(y / increment) * increment; v <= y + h; v += increment) {
      const py = top + (v - y) * scale;
      ctx.fillText(String(v), left - 6, py + 5);
      ctx.moveTo(left, py);
      ctx.lineTo(left + w * scale, py);
    }
    ctx.stroke();
  }
  return board;
}

export async function encode(sheet: HTMLCanvasElement) {
  const png = await new Promise<Blob>((resolve, reject) =>
    sheet.toBlob((file) => (file ? resolve(file) : reject(new Error('无法生成对照图'))), 'image/png'),
  );
  return new Uint8Array(await png.arrayBuffer());
}
