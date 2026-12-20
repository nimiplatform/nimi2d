import { layerName } from '../layer-name';
import {
  createRegistry,
  defineExtension,
  defineTool,
  type ToolExecutionResult,
} from '@earendil-works/pi-durable';
import { arr, bool, int, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { sha256 } from '../../glb';
import { patch, PatchIssue } from './patch';
import { sourceStroke } from './source-stroke';
import { cutPart, CutIssue } from '../cut';
import { irisComparison, reviewIrises } from '../iris-review';
import { edit } from '../document';
import { type Active, revise, prepare } from '../project';
import { makeRedraw } from '../redraw';
import { addAccessory, addBackdrop, addScenePiece, propContact } from '../backdrop';
import {
  type Operation,
  type Point,
  roles,
  type Role,
  supportsSide,
  supportsSway,
  eyeTimes,
  maxFlexPins,
  maxSwayDelayMs,
  unbound as needsBinding,
} from '../rig';
import { takeChecks, tryDelivery } from './assessment';
import { compareDelivery } from './take-comparison';
import { breezeSites, canBreeze } from '../breeze';
import { blinkTiming, duration, motion as motionSpec } from '../rig';
import { authorIntent, LockedCurve, motionValues } from './requirements';
import { completeUnderlap, inspectUnderlap } from './underlap';
import { coverBase } from './cover-base';
import type { ExposedArea } from '../visibility';
import { ArtworkIssue, type Choice } from '../illustrate';
import { planSchema, maskRoles, partition, readMap } from './partition';
import { inspectInk, reviewedInk } from './map-review';
import { regionView, mapBytes, layerChoice, savedLayers } from './artwork';
import { eyePoint, faceOf, faceWindow, featureEdits, openEyeEdits, SelectionProblem, smileSelection, suggestLidBounds, type Marks } from './portrait';
import { MouthGapIssue } from './features';
import { encodePNG } from '../artwork';
import { portraitPreview, readOpening } from './eye-art';
import { completeDrawing, draw, refit, requireDraft, stepsRemaining } from './artwork';
import {
  filmstrip,
  inspectLayers,
  armResponse,
  draftSwing,
  playback,
  motionDetails,
  reviewMotion,
  type Preview,
} from './frames';
import { inspectSeams } from './seams';
import { bottomCrop } from '../crop';
import { canFollowTurn } from '../sleeve';
import { canHold } from '../grip-options';
import { gripBinding, gripReview, releaseGrip } from '../grip';
import { canFlex, contactMap, contactSites, previewFlex, releaseFlex } from '../flex-options';
import { edgeLayerLimit, inspectFringe, previewFringe, previewSpill } from './fringe';
import { previewShadow } from './shadow';
import { previewPaint } from './paint-preview';
import { canTiltGaze, canYaw, gazeComparison, gazeStudy } from './gaze-study';
import { recutEye } from './recut-eye';
import { irisChoices } from './iris-choices';
import { eyeEvidence } from './eye-evidence';
import { previewCut, type CutRecipe } from './repair-cut';
import { NoRecoverableInk, type ReferenceSelection } from './reference-paint';
import { trailSites, repairTrail } from './trail';
import type { Exposure } from './exposure';
import { recoverOpenings } from './openings';
import { dimensions, recommendPlacement } from './registration';
import { afterDrawing, canDrawLayers, type Production } from './record';

const id = str({ pattern: '^p[0-9]+$', description: 'Stable part ID in the current take.' });
const partRole = oneOf(Object.keys(roles) as Role[]);
const sideNote =
  'For arm, sleeve or leg only. Anatomical side of the character. Follow the shoulder or hip when a limb crosses the torso.';
const limbSide = opt(oneOf(['left', 'right'], { description: sideNote }));
const unit = num({ minimum: 0, maximum: 1 });
const signed = num({ minimum: -1, maximum: 1 });
const focus = oneOf(['all', 'face', 'chest']);
// Editorial lengths are checks on a draft. Let the director shorten its
// own wording within the decision budget before any paint or edit is run.
const reason = str({
  minLength: 1,
  description: 'One short progress line for the artist. At most 160 characters. Omit your analysis.',
});

const drawingTools = new Set(['draw_layers', 'separate_ink', 'paint_open_eyes', 'restore_hidden']);

function hasTrail(area: Exposure) {
  return !!(area.repairedUnder?.length || area.outlineTo?.length);
}

function matchesIllustrator(job: Production, choice: Choice) {
  return job.current.illustrator === choice.provider && job.current.illustrationRevision === choice.revision;
}

function canRestoreScene(job: Production) {
  const r = job.current;
  return (
    job.canRestoreBackdrop &&
    !!r.candidate?.fitted &&
    job.revealed?.digest === r.candidate.digest &&
    !r.restoreOnly &&
    !r.eyesOnly &&
    !r.painting &&
    !r.partition &&
    !r.needsFace &&
    !job.unbound.length
  );
}

// Assignment sees the whole page. Let the artist reconsider that reading
// after seeing the original face at full size, before any eye drawing.
function canRecheckEyes(job: Production) {
  const r = job.current;
  return (
    !!r.needsFace && !!r.originalEyes && !!r.candidate?.fitted && job.faceInView &&
    !r.waiting && !r.painting && !r.opening && !r.eyesOnly && !r.restoreOnly && !r.editBase && !r.partition
  );
}

function canSeparateShadow(job: Production) {
  const r = job.current;
  return job.canRecoverInk && !r.eyesOnly && !r.restoreOnly && !r.needsFace && !r.partition &&
    !r.guide && !job.unbound.length && r.candidate?.fitted && job.revealed?.digest === r.candidate.digest;
}

export function available(job: Production, name: string, choice?: Choice) {
  const r = job.current;
  if (r.editBase && ['draw_layers', 'separate_ink', 'fit_source', 'assign_regions'].includes(name))
    return false;
  if (drawingTools.has(name) && (!r.illustrator || (choice && !matchesIllustrator(job, choice))))
    return false;
  const remaining = r.maxCalls - r.calls;
  if (name === 'use_saved_layers') return remaining >= 2 && !!savedLayers(job);
  if (r.partition) {
    if (remaining === 1 && savedLayers(job)) return name === 'finish_take';
    if (name === 'assign_regions') return true;
    if (name === 'inspect_ink')
      return job.mapReview?.id === r.partition && !r.painting && r.maxCalls - r.calls >= 5;
    return (
      name === 'separate_ink' &&
      job.mapReview?.id === r.partition &&
      !job.mapReview.onlyDetached &&
      !r.painting &&
      r.failedDrawing !== 'png' &&
      (!r.smallMap || choice?.role === 'reference') &&
      r.drawings < r.maxDrawings &&
      remaining > afterDrawing.png &&
      !!choice?.formats.includes('png')
    );
  }
  if (name === 'assign_regions') return false;
  if (name === 'inspect_ink') return !!facePlate(job) && remaining >= 5;
  if (r.needsFace && name === 'keep_patch')
    return (
      !!job.paintReview?.cut &&
      !!facePlate(job) &&
      job.paintReview.task === r.steps.at(-1)?.task &&
      remaining >= 4
    );
  if (r.candidate && remaining === 1) return name === 'finish_take';
  if (r.needsFace && name === 'inspect_portrait') return remaining >= 3 && canRecheckEyes(job);
  if (remaining === 2 && r.candidate?.fitted && !r.needsFace && !job.unbound.length) {
    const inspect = r.checked === r.candidate.number ? 'view_motion' : 'check_face';
    return name === inspect || name === 'finish_take';
  }
  if (name === 'paint_open_eyes')
    return (
      !!r.needsFace &&
      (r.eyesOnly || r.originalEyes === 'closed' || job.canStudyCover) &&
      !!r.candidate?.fitted &&
      !r.opening &&
      !r.restoreOnly &&
      !!choice?.mask &&
      !r.painting &&
      r.failedDrawing !== 'patch' &&
      remaining > afterDrawing.eyes &&
      r.drawings < r.maxDrawings
    );
  if (name === 'undo_edit')
    return !!r.candidate && !!r.undoable && !r.painting && !r.opening && remaining >= 3;
  if (r.eyesOnly) {
    if (r.needsFace) return name === 'finish_take' || (name === 'mark_features' && !!r.opening);
    return (
      name === 'finish_take' ||
      name === 'view_motion' ||
      (name === 'check_face' && r.checked !== r.candidate?.number)
    );
  }
  if (r.restoreOnly && name !== 'restore_hidden')
    return (
      name === 'view_motion' ||
      name === 'finish_take' ||
      (name === 'check_face' && r.checked !== r.candidate?.number)
    );
  if (name === 'restore_hidden')
    return (
      remaining > afterDrawing.patch &&
      !!choice?.mask &&
      !!r.candidate?.fitted &&
      !r.needsFace &&
      !r.painting &&
      r.drawings < r.maxDrawings &&
      r.failedDrawing !== 'patch' &&
      !job.unbound.length
    );
  if (r.needsFace && name === 'complete_underlap')
    return (
      job.canStudyCover &&
      !!job.eyeCovers?.length &&
      !!r.candidate?.fitted &&
      !r.undoable &&
      !r.painting &&
      !r.opening &&
      remaining >= 5
    );
  if (r.needsFace && r.originalEyes && r.originalEyes !== 'open')
    return name === 'finish_take' || (name === 'mark_features' && (!!r.opening || job.canStudyCover));
  if (name === 'complete_underlap' && !job.repairable) return false;
  if (name === 'draw_layers' || name === 'separate_ink')
    return canDrawLayers(r, name === 'draw_layers' ? 'svg' : 'png', choice);
  if (r.needsFace) return name === 'mark_features' || name === 'finish_take';
  if (name === 'inspect_gaze') return !!r.candidate?.fitted && remaining >= 3;
  if (name === 'recut_mouth')
    return job.canReworkSmile && !job.unbound.length && remaining >= 4;
  if (name === 'recut_eye')
    return job.faceInView && !job.closedAtRest && !job.unbound.length && remaining >= 4;
  if (name === 'mark_features') return job.faceInView && !job.closedAtRest;
  if (name === 'inspect_portrait')
    return !job.closedAtRest && !!r.candidate?.fitted && !r.guide && !job.faceInView;
  if (name === 'fit_source') return !!r.guide && !r.candidate?.fitted;
  if (!r.candidate) return false;
  if (name === 'hold_object') return job.canGrip && r.candidate.fitted && r.maxCalls - r.calls >= 3;
  if (name === 'attach_flexible') return r.candidate.fitted && !job.unbound.length && remaining >= 4;
  if (name === 'breeze') return r.candidate.fitted && !job.unbound.length && remaining >= 3;
  if (!r.candidate.fitted && r.guide) return name === 'view_motion' || name === 'finish_take';
  // Checking the current face is read-only. Binding a prop later invalidates
  // that inspection, and finish_take still rejects any unbound layer.
  if (name === 'check_face') return r.checked !== r.candidate.number;
  if (job.unbound.length)
    return (
      name === 'adjust_parts' || name === 'view_motion' || name === 'finish_take' || name === 'split_part'
    );
  if (name === 'keep_patch')
    return !!job.paintReview && job.paintReview.task === r.steps.at(-1)?.task && r.maxCalls - r.calls >= 3;
  // Preview, accept, inspect the changed take and finish.
  if (name === 'recover_original')
    return (
      remaining >= 4 &&
      r.candidate.fitted &&
      job.revealed?.digest === r.candidate.digest &&
      !!job.revealed?.masks.size
    );
  if (name === 'preview_spill')
    return remaining >= 4 && !r.guide && r.candidate.fitted && job.revealed?.digest === r.candidate.digest;
  if (name === 'preview_shadow') return remaining >= 4 && !!canSeparateShadow(job);
  if (name === 'patch_layer') return remaining >= 4;
  if (name === 'restore_backdrop') return remaining >= 4 && canRestoreScene(job);
  if (name === 'extract_prop')
    return (
      remaining >= 4 &&
      r.candidate.fitted &&
      (job.canExtractProp || job.canExtractAccessory) &&
      job.revealed?.digest === r.candidate.digest
    );
  if (name === 'repair_trail')
    return (
      remaining >= 4 &&
      r.candidate.fitted &&
      job.revealed?.digest === r.candidate.digest &&
      job.revealed.areas.some(hasTrail)
    );
  if (name === 'refine_edges')
    return (
      !!job.edgeReview &&
      r.candidate.fitted &&
      r.maxCalls - r.calls >= (job.edgeReview === 'previewed' ? 3 : 4)
    );
  return true;
}

// Only an unfinished initial separation can change the backing PSD.
// An edit request, paid opening or local change keeps its exact original.
function facePlate(job: Production) {
  const r = job.current;
  if (
    !r.needsFace ||
    !r.cut ||
    r.partition ||
    r.opening ||
    r.painting ||
    r.editBase ||
    r.eyesOnly ||
    r.restoreOnly ||
    r.undoable ||
    !r.candidate?.fitted
  )
    return;
  return r.cut.parts.find((p) => p.role === 'face')?.region ? r.cut : undefined;
}
class ToolProblem extends Error {}

export function edgeOptions(job: Production, work: Active, source: HTMLCanvasElement) {
  const r = job.current;
  if (
    r.restoreOnly ||
    !r.candidate?.fitted ||
    r.needsFace ||
    r.partition ||
    job.unbound.length ||
    r.maxCalls - r.calls < 3
  )
    return;
  const options = inspectFringe(work, source);
  if (job.edgeReview !== 'previewed') job.edgeReview = options.length ? 'available' : undefined;
  if (options.length) return options.map(({ id, pixels }) => [id, pixels]);
}

// The general composition brief also applies to a later study, but a
// limited study cannot change bindings just because a part is unresolved.
export function motionGuidance(job: Production, reviewed: boolean) {
  const { maxCalls, calls, eyesOnly, restoreOnly } = job.current;
  if (job.unbound.length) {
    if (!available(job, 'adjust_parts'))
      return 'Use finish_take for review. Keep the study. Other layers still need attachment outside this request.';
    return 'Use adjust_parts for unresolved layers. A support that stays in the scene can be stationary. Hand-held items should follow their carrier: ' +
      job.unbound.join(',');
  }
  if (reviewed) return 'Finish if this round serves the request. Mention minor visible limits. Use review if essential work is still missing.';
  if (maxCalls - calls === 2 || eyesOnly || (restoreOnly && !available(job, 'restore_hidden')))
    return 'Use check_face on this version now. Preserve the last decision for finish_take.';
  if (!job.current.editBase && !job.hasMotionEdit && available(job, 'direct_motion'))
    return 'The saved take still has the starting motion. Set the intended performance with direct_motion now unless it already fits. Check the actual poses before polishing small details. Reserve check_face and finish_take.';
  return 'Check the author request, make necessary edits then call check_face.';
}

export function plots(figure: Active['figure'], includeDraft = true) {
  const parts = inspectLayers(figure);
  const unbound = parts
    .filter((p) => {
      const slot = figure.structure.bindings.get(p.id);
      return slot && needsBinding(slot);
    })
    .map((p) => [p.id, p.name]);
  return {
    canvas: [figure.page.w, figure.page.h],
    restorable: [...figure.structure.redraws.keys()].filter((id) => !figure.structure.additions.has(id)),
    limbSides: figure.parts.flatMap(({ joint, layer }) =>
      supportsSide(joint.role)
        ? [
            [
              layer.id,
              joint.dir > 0 ? 'left' : 'right',
              figure.structure.bindings.get(layer.id)?.side ? 'marked' : 'inferred',
            ],
          ]
        : [],
    ),
    possibleGrips: parts.filter((p) => canHold(figure, p.id)).map((p) => p.id),
    attachments: figure.parts.flatMap(({ layer, joint }) =>
      joint.flex ? [{ id: layer.id, pins: joint.flex, ...joint.flexReview }] : [],
    ),
    coveredEye: figure.parts.find((p) => p.joint.role === 'face')?.joint.coveredEye,
    grips: parts.flatMap(({ id }) => {
      const grip = figure.structure.bindings.get(id)?.grip;
      return grip
        ? [{ object: id, pairs: grip.map(({ hand, cuff }) => [hand, cuff]), ...gripReview(figure, id) }]
        : [];
    }),
    unbound,
    bottomCrop: bottomCrop(figure),
    heldAtBottom: parts.filter((p) => figure.structure.bindings.get(p.id)?.cut).map((p) => p.id),
    follow: parts.flatMap((p) => {
      const target = figure.structure.bindings.get(p.id)?.follow;
      return target ? [[p.id, target]] : [];
    }),
    order: 'back to front: id, name, binding, x,y,width,height',
    parts: parts.map((p) => [p.id, p.name, p.role, ...p.bounds]),
    swayDelayMs: Object.fromEntries(
      figure.parts.flatMap(({ layer, joint }) =>
        supportsSway(joint) ? [[layer.id, joint.swayDelayMs ?? 0]] : [],
      ),
    ),
    sleeveFollow: Object.fromEntries(
      figure.parts.flatMap(({ layer, joint }) =>
        canFollowTurn(figure, layer.id) || joint.sleeveFollow ? [[layer.id, joint.sleeveFollow ?? 0]] : [],
      ),
    ),
    motion: motionValues(figure.structure.motion),
    canYaw: canYaw(figure),
    blinkTiming: blinkTiming(figure.structure.motion),
    breeze: figure.parts.flatMap(({ layer, joint }) =>
      joint.breeze ? [{ layer: layer.id, ...joint.breeze, ...joint.breezeReview }] : [],
    ),
    neckStrip: figure.neck,
    articulatedJaw: !!figure.structure.jaw.size,
    matchedLipPaint: !!figure.matchedLips,
    armControlTravelPx: armResponse(figure),
    draftSwing: includeDraft ? draftSwing(figure) : undefined,
  };
}

export function image(bytes: Uint8Array) {
  let parts = '';
  for (let p = 0; p < bytes.length; p += 0x8000)
    parts += String.fromCharCode(...bytes.subarray(p, p + 0x8000));
  return { type: 'image' as const, mimeType: 'image/png', data: btoa(parts) };
}

function part(work: Active, key: string) {
  const layer = work.page.layers.find((l) => l.id === key);
  if (!layer) throw new ToolProblem('找不到图层 ' + key);
  return layer;
}

export function productionTools(
  job: Production,
  source: HTMLCanvasElement,
  illustrator: Choice | undefined,
  signal: AbortSignal,
  progress: (s: string) => void,
  pause: () => boolean,
  show?: Preview,
) {
  function authorized(name: string) {
    if (job.current.editBase && (name === 'draw_layers' || name === 'separate_ink')) return false;
    return !!illustrator && job.current.maxDrawings > 0 && matchesIllustrator(job, illustrator);
  }
  function drawingChoice(name: string) {
    if (!illustrator || !authorized(name)) throw new ToolProblem('本次没有授权用这个模型绘图。');
    return illustrator;
  }
  let take: Active | undefined;
  let lastTake = job.current.candidate?.number;
  let savedAt = job.current.calls;
  function progressSinceSave() {
    const { candidate, calls } = job.current;
    if (candidate?.number !== lastTake) {
      lastTake = candidate?.number;
      savedAt = calls;
    }
    if (!candidate || !candidate.fitted || job.unbound.length || job.current.needsFace || calls <= savedAt)
      return;
    return {
      take: candidate.number,
      decisionsOnSameTake: calls - savedAt,
      reminder: 'Inspection and previews do not change the saved work. If a repair keeps failing, reconsider its cause or leave a minor flaw. Compare with the requested motion and avoid repeating a view that has not changed.',
    };
  }
  job.paintReview = undefined;
  let edgeReview: { work: Active; layers: string[]; adjusted: Active } | undefined;
  const current = async () => requireDraft((take ??= await job.draft()));
  const portrait = async (marks?: Partial<Marks>) => {
    const view = await portraitPreview(job, await current(), source, marks);
    job.faceInView = true;
    show?.(...view.display);
    return view;
  };
  let lastCheck: { digest: string; blockers: string[] } | undefined;
  const summary = async (
    view: 'all' | 'face' | 'chest' | 'first' | 'final',
    times?: number[],
    layers?: string[],
    detail?: number,
    area?: number[],
  ) => {
    const work = view === 'final' ? requireDraft(await job.draft()) : await current();
    const { candidate } = job.current;
    times ??= playback(work.figure.structure.motion);
    const exposed: ExposedArea[] = [];
    const checks = takeChecks(work, job.reference(work, source), !!candidate?.fitted, exposed);
    const base = job.current.editBase;
    const delivery =
      view === 'final' ? await tryDelivery(work, checks, base ? undefined : source) : undefined;
    let comparison: Awaited<ReturnType<typeof compareDelivery>> | undefined;
    if (delivery && base && candidate?.digest !== base.digest) {
      try {
        comparison = await compareDelivery(await job.editSource(), work, base, delivery.bytes);
      } catch (e) {
        checks.blockers.push('无法对照修改前后的动画。' + (e instanceof Error ? e.message : ''));
      }
    }
    const focus = detail || view === 'first' ? 'all' : view === 'final' ? 'face' : view;
    const review =
      view === 'first' || view === 'final'
        ? await reviewMotion(work, source, show, base, focus, times, delivery, comparison?.sheet)
        : undefined;
    let crop: [number, number, number, number] | undefined;
    if (area) {
      const [x, y, w, h] = area;
      if (
        detail ||
        !candidate?.fitted ||
        job.current.editBase?.stageReference ||
        w <= 0 ||
        h <= 0 ||
        x + w > source.width ||
        y + h > source.height ||
        source.width !== work.page.w ||
        source.height !== work.page.h
      )
        throw new ToolProblem('请选择已对齐原画上的一个完整区域，不要同时指定其他细节。');
      crop = [x, y, w, h];
    }
    // A different pose can move or remove a reveal. The previous take
    // only tells us to look again, never which paint or masks to use.
    const watched = candidate?.fitted && !layers ? job.revealed : undefined;
    const changed = watched && watched.digest !== candidate?.digest;
    // A new pose can expose a *new* edge. Renew the observation before
    // the last two decisions, while preview and acceptance can still fit.
    const refresh = changed && (job.current.maxCalls - job.current.calls >= 4 || watched.areas.some(hasTrail));
    const report = review ?? (detail || area || refresh ? motionDetails(work, source) : undefined);
    if (detail) {
      const spot = report?.contacts[detail - 1];
      if (!spot) throw new ToolProblem('Choose a numbered detail from the latest take.');
      crop = spot.bounds;
    }
    // Enlarge the largest two actionable exposures. Further close-ups
    // remain available by detail number without resending a full review.
    const trails = !review && !crop ? report?.revealed.filter(hasTrail).slice(0, 2) : undefined;
    const sample =
      review?.sample ??
      (await filmstrip(
        work.figure,
        focus,
        times,
        layers,
        crop,
        trails?.length ? { original: source, trails, show } : undefined,
        area ? source : undefined,
      ));
    // Only the successfully rendered version can supply recovery masks.
    if (report && candidate && job.current.candidate?.digest === candidate.digest)
      job.revealed = { digest: candidate.digest, areas: report.revealed, masks: report.masks };
    job.faceInView = false;
    if (!review && !trails?.length) show?.(sample, detail ? '局部特写' : '试放画面');
    const placement = !candidate?.fitted ? recommendPlacement(source, work.figure) : undefined;
    if (view === 'final' && candidate) {
      lastCheck = { digest: candidate.digest, blockers: checks.blockers };
      await job.checkDelivery(candidate, checks.blockers.length ? undefined : delivery?.measurements);
    }
    const gaps = inspectUnderlap(work.figure);
    job.repairable = gaps.length > 0;
    return {
      text: {
        take: candidate!.number,
        fitted: candidate!.fitted,
        ...plots(work.figure, !delivery),
        mouthTrial: review?.mouthTrial,
        ...checks,
        delivery: delivery?.measurements,
        ...(view === 'first' && candidate?.fitted && !base && !job.unbound.length && {
          composition:
            'Compare the full original with rest and movement below the frames. Check what supports the pose, foreground objects and real openings before polishing edges. A missing object may leave no hole.',
        }),
        ...(delivery?.overview && {
          composition:
            'Compare uncut original, exported rest and movement on the same page. Check what supports the pose, what is held and where the silhouette ends. Report missing context accurately. firstSwingAtKeys compares each layer with the same pose without free swing, in source pixels over the first half. Check the tips visually. Whole-body movement does not establish cloth or hair follow-through.',
        }),
        ...(delivery?.idleStrip && {
          idleReview: 'Idle row shows the exported resting animation. Check whether shoulders and chin breathe together, the blink fits the character and the hands and costume stay intact.',
        }),
        ...(delivery?.mouthStrip && {
          mouthReview: 'Two mouth rows, close up then at desktop scale. Both show the exported rest, opening, peak and release. Check the expression in context and whether it reads at that size. Watch for a collapsed smile, doubled lines or a cut across the teeth. A highlight alone is not a tooth.',
        }),
        comparison: comparison?.measurements,
        readyIssues: view === 'final' ? job.readyIssues() : undefined,
        exposed,
        repairableGaps: gaps,
        seams: report?.seams ?? inspectSeams(work.figure),
        matte: report?.matte,
        revealed: report?.revealed ?? (!changed ? watched?.areas : undefined),
        enlargedDetails: trails?.map((trail) => trail.detail),
        ...(report?.revealed.some(hasTrail) && available(job, 'repair_trail') && {
          trailCheck:
            'Compare original, rest and movement. A revealed area may be intentional. If a duplicate line stays behind, try local repair_trail with this take and reveal before repainting the same mask. Use detail to zoom.',
        }),
        openings: report?.openings,
        overlaps: report?.overlaps,
        fringe: edgeOptions(job, work, source),
        detail,
        ...(area && {
          area,
          ...(layers && {
            layerComparisonMs: times[1],
            rows: 'Below the grid, each row shows the same crop and pose: composite, only this layer, then this layer hidden. Compare the first and last columns to see its actual contribution.',
          }),
          coordinates:
            'Below the motion: source (left) and current rest (right), X along top, Y down left, in document pixels. Trace the source ink, ignoring the cyan grid.',
        }),
        suggestedPlacement: placement,
        focus,
        times,
        layers,
      },
      sample,
    };
  };
  const save = async (work: Active) => {
    const hadLooseParts = job.unbound.length > 0;
    await job.checkpoint(work, job.current.candidate!.fitted, { undoable: true });
    take = work;
    // This is the first moment the artist can recover missing supporting
    // objects. Show the newly assembled pose while there is time to act.
    return summary(hadLooseParts && !job.unbound.length ? 'first' : 'all');
  };
  function offerPatch(task: number, layer: string, base: Active, proposed: Active, alsoChange?: string, affectedLayers?: string[]) {
    if (job.unbound.length || job.current.maxCalls - job.current.calls < 3) return;
    job.paintReview = { task, layer, base, proposed, alsoChange, affectedLayers };
    return task;
  }
  type Result = {
    text: object;
    sample?: Uint8Array;
    done?: boolean;
    error?: boolean;
    preview?: string;
    step?: string;
  };
  async function palette() {
    const { reference, details } = await regionView(job, source);
    const sample = Uint8Array.from(atob(reference.data), (c) => c.charCodeAt(0));
    show?.(sample, details.comparison ? '分区和原画对照' : '分区图');
    return { text: details, sample };
  }
  async function act(task: number, label: string, fn: () => Promise<Result>): Promise<ToolExecutionResult> {
    signal.throwIfAborted();
    const invalidNote = !label.trim() || label.length > 160;
    if (invalidNote) label = '这一步的说明需要精简';
    progress(label);
    let result: Result;
    try {
      if (invalidNote)
        throw new ToolProblem(
          'No action ran. Give a short reason in 1–160 characters, then propose the action again.',
        );
      result = await fn();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ArtworkIssue && error.terminal && !error.invalidOutput) {
        if (
          error.inputLimit &&
          job.current.status === 'working' &&
          job.current.smallMap &&
          !job.current.painting
        ) {
          progress('分区输入超限，正在评估缩小的参考图。');
          return {
            isError: true,
            output: [
              {
                type: 'text',
                text: JSON.stringify({
                  ...stepsRemaining(job),
                  message:
                    'The service rejected the partition because the input exceeded its limit. The attempt is counted. A fresh separate_ink plan can use a reference at half-size or smaller within budget. Preserve composition and the original source coordinates. No new drawing has been made.',
                }),
              },
            ],
            control: { terminate: pause() },
          };
        }
        return {
          isError: true,
          output: [{ type: 'text', text: error.message }],
          control: { terminate: true },
        };
      }
      // Do not treat an unresolved paid drawing as a reason to generate again.
      if (job.halted || job.current.painting) {
        job.halted ||= '绘图结果尚未确认，请按原请求继续查找。';
        return {
          isError: true,
          output: [{ type: 'text', text: 'This step is paused.' }],
          control: { terminate: true },
        };
      }
      const message =
        error instanceof ArtworkIssue && error.invalidOutput
          ? 'The drawing service returned a confirmed invalid output. Do not retry the same drawing. A different tool is possible within your remaining budget.'
          : error instanceof ToolProblem ||
              error instanceof CutIssue ||
              error instanceof PatchIssue ||
              error instanceof LockedCurve
            ? error.message
            : 'This edit could not be applied. Inspect the latest saved take. Try a different operation or return review.';
      const inspection = error instanceof NoRecoverableInk ? error.inspected : undefined;
      if (!job.current.steps.some((s) => s.task === task))
        await job.update({
          steps: [
            ...job.current.steps,
            { task, label: inspection ? message : ('未完成 · ' + label).slice(0, 180), time: Date.now() },
          ],
        });
      return {
        isError: true,
        output: [
          {
            type: 'text',
            text: JSON.stringify({
              message,
              progress: progressSinceSave(),
              ...(inspection && {
                inspection,
                applied: false,
                next: 'No patch is available. Do not repeat this selection or expand it without new evidence. Check placement and foreground ownership before assuming a stroke was lost.',
              }),
              savedLayers: available(job, 'use_saved_layers') ? await layerChoice(job) : undefined,
              ...stepsRemaining(job),
            }),
          },
        ],
        control: { terminate: pause() },
      };
    }
    if (!job.current.steps.some((s) => s.task === task))
      await job.update({
        steps: [
          ...job.current.steps,
          {
            task,
            label:
              result.step ??
              (result.error ? '未完成 · ' + label : result.preview ? '试放 · ' + label : label),
            time: Date.now(),
          },
        ],
      });
    const r = job.current,
      faceReviewed = !r.partition && r.checked !== undefined && r.checked === r.candidate?.number;
    const saved = available(job, 'use_saved_layers') ? await layerChoice(job) : undefined;
    const assignMap = available(job, 'inspect_ink')
      ? 'Compare the recovery columns with the original before assign_regions. Use restoreDetails for the fourth column if it preserves the actual strokes. For a smaller selection use inspect_ink.'
      : 'Use assign_regions with the printed numbers. Check any proposed repairs.';
    const status = {
      ...stepsRemaining(job),
      progress: progressSinceSave(),
      faceReviewed,
      ...(available(job, 'inspect_portrait') && r.needsFace && {
        recheckEyes: 'If the close-up contradicts your earlier reading, correct originalEyes with inspect_portrait on this take before choosing another action. Do not request a drawing here.',
        originalEyes: r.originalEyes,
        take: r.candidate?.number,
      }),
      savedLayers: saved,
      undoableTake: r.undoable ? r.candidate?.number : undefined,
      next:
        result.preview ??
        (r.maxCalls - r.calls === 1 && r.candidate && (!r.partition || savedLayers(job))
          ? r.partition
            ? 'Use finish_take for review. The replacement map remains unassigned.'
            : 'finish_take now.'
          : r.partition
            ? (saved ? 'If this map is worse, use_saved_layers. Otherwise: ' : '') + assignMap
            : r.needsFace
              ? r.opening
                ? 'Inspect the new open eyes, then mark_features or return review.'
                : r.eyesOnly || r.originalEyes === 'closed'
                  ? 'Use paint_open_eyes only for closed eyes if available. Otherwise report review. Never use a lid as an iris.'
                  : r.originalEyes === 'obscured'
                    ? job.canStudyCover
                      ? 'Check the crop for a profile or a foreground occlusion. Mark only visible ink. Paint only a visibly closed lid. If uncertain return review.'
                      : 'No aligned face was found. Return review.'
                    : 'Identify both eyes and the lips on this crop with mark_features.'
              : !r.candidate?.fitted
                ? 'The visible ink has not been extracted. Correct the guide or request review.'
                : motionGuidance(job, faceReviewed)),
    };
    return {
      isError: result.error,
      output: [
        { type: 'text', text: JSON.stringify({ ...result.text, ...status }) },
        ...(result.sample ? [image(result.sample)] : []),
      ],
      control: { terminate: !!result.done || pause() },
    };
  }

  const divide = defineTool({
    name: 'separate_ink',
    replay: 'safe',
    description:
      'Cut the actual source painting into editable body parts. A drawing call generates a false-colour region map. The visible ink always comes from the original. Best for highly textured characters. Supply 3..16 parts in back-to-front order. One face including eyes, lips, nose and brows, one main torso, hair and actual visible parts only. Separate sleeves from hands. Include objects needed to support the pose. Keep unrelated scenery out. The actual colour map and region keys will be returned for your review.',
    parameters: obj({
      parts: arr(
        obj({
          label: str({
            minLength: 1,
            description:
              'A short part name, up to 90 characters. Include position if needed. Omit production instructions.',
          }),
          role: oneOf(maskRoles),
          overlap: int({
            minimum: 0,
            maximum: 100,
            description:
              'How far to paint this part UNDER foreground neighbours, in thousandths of canvas width. Give the base, neck, inner sleeves and face sufficient overlap.',
          }),
        }),
        { minItems: 3, maxItems: 16 },
      ),
      reason,
    }),
    execute: ({ parts, reason }, api) =>
      act(api.taskId, reason, async () => {
        const plan = planSchema.safeParse(parts);
        if (!plan.success) {
          const long = plan.error.issues.find(
            (issue) => issue.code === 'too_big' && issue.path[1] === 'label',
          );
          if (long)
            throw new ToolProblem(
              'No drawing submitted. Shorten the name at part ' +
                (Number(long.path[0]) + 1) +
                ' and keep every label within 90 characters. Keep the same parts and order.',
            );
          throw new ToolProblem(
            'Specify a single visible face and a torso role body. Use a unique label for each moving piece.',
          );
        }
        if (job.current.steps.some((s) => s.task === api.taskId))
          return job.current.partition ? palette() : summary('all');
        if (job.current.partition && job.mapReview?.onlyDetached)
          throw new ToolProblem(
            'Use the existing map. Choose an owner or scenery for each D group before ordering another drawing.',
          );
        const drawing = await draw(
          job,
          api.taskId,
          source,
          drawingChoice('separate_ink'),
          plan.data,
          signal,
          (text) => progress(text + ' ' + reason),
        );
        await completeDrawing(job, source, drawing, reason);
        if (job.current.partition !== drawing.id)
          throw new ToolProblem(
            job.current.partition
              ? 'The new map failed. The previous map is retained. Check its original comparison before assigning it.'
              : 'The returned map did not separate the original correctly. Try the layered drawing method, within budget.',
          );
        return palette();
      }),
  });
  const rows = opt(
    arr(int({ minimum: 1, maximum: 16 }), {
      minItems: 1,
      maxItems: 3,
      description:
        'Optional region numbers from restore rows only. Recover the shown missing original ink. Omit for true openings, gaps between limbs, or uncertain edges.',
    }),
  );
  let inkPreview:
    | {
        task: number;
        plate: NonNullable<Production['mapReview']>;
        patch: ReturnType<typeof inspectInk>['patch'];
        selection: { region: number; polygon: number[] };
        restore?: number[];
      }
    | undefined;
  const keepLayers = defineTool({
    name: 'use_saved_layers',
    description:
      'Set aside this unassigned replacement map if it is worse or cannot be cut. Copy take and plate from savedLayers. Continue the existing fitted layers, without a new drawing or refund. Inspect them again before finishing.',
    parameters: obj({ take: int({ minimum: 1 }), plate: str({ pattern: '^[0-9a-f]{16}$' }), reason }),
    execute: ({ take: expected, plate, reason }, api) =>
      act(api.taskId, reason, async () => {
        const before = job.current;
        const choice = await layerChoice(job);
        // The decision being executed has already been charged. Leave a
        // decision for review even if there is no time for another edit.
        if (
          !choice ||
          choice.take !== expected ||
          choice.plate !== plate ||
          !before.candidate ||
          before.calls >= before.maxCalls
        )
          throw new ToolProblem('Use the current savedLayers choice only, leaving one decision to finish.');
        const work = requireDraft(await job.draft());
        if (
          work.sourceLink?.production !== before.id ||
          work.sourceLink.digest !== before.source ||
          work.sourceLink.original !== work.doc.original
        )
          throw new ToolProblem('The saved cut does not match this source.');
        await job.source();
        await mapBytes(job);
        if (before.cut) await mapBytes(job, before.cut.request);
        signal.throwIfAborted();
        if (before !== job.current) throw new ToolProblem('The take changed. Inspect the current map.');
        await job.update({
          partition: undefined,
          checked: undefined,
          candidate: { ...before.candidate, blinkHoldMs: undefined },
          steps: [...before.steps, { task: api.taskId, label: '保留已有分层，搁置新分区。', time: Date.now() }],
        });
        job.mapReview = undefined;
        inkPreview = undefined;
        lastCheck = undefined;
        take = job.inspect(work);
        return before.needsFace ? portrait() : summary('first');
      }),
  });
  async function facePreview(task: number, cut: CutRecipe, area: ReferenceSelection) {
    const base = await current();
    job.paintReview = undefined;
    const bytes = await mapBytes(job, cut.request);
    const proposed = await previewCut(base, source, bytes, cut, area);
    const layer = base.figure.parts.find((p) => p.joint.role === 'face')!.layer.id;
    const sample = new Uint8Array(await (await encodePNG(proposed.board)).arrayBuffer());
    signal.throwIfAborted();
    job.paintReview = { layer, task, base, proposed: proposed.work, cut: proposed.recipe };
    show?.(sample, '脸部笔触对照');
    return {
      sample,
      text: {
        layer,
        previewId: task,
        changedPixels: proposed.pixels,
        applied: false,
        ...(area.surface && { fromExcludedGroups: proposed.reclaimed }),
      },
      preview:
        (area.surface
          ? 'Check every cyan area, including any pixels listed from excluded D groups. Reject real openings and scenery. '
          : '') +
        'Compare original and cut above, restored face and footprint below. Only if faithful use keep_patch next with this layer and previewId.',
    };
  }
  const inspectCut = defineTool({
    name: 'inspect_ink',
    replay: 'safe',
    description:
      'Preview lost original ink on the map or, when prompted by missing eye paint, on the unfinished face. On the map include the intended restore rows. On the face omit restore and keep the existing cut. No drawing charge.',
    parameters: obj({
      region: int({ minimum: 1, maximum: 16 }),
      polygon: arr(int({ minimum: 0 }), {
        minItems: 6,
        maxItems: 96,
        description:
          'A tight simple polygon in original canvas pixels [x1,y1,x2,y2,...]. Avoid real holes and background.',
      }),
      restore: rows,
      surface: opt(
        bool({
          description:
            'Only on the uncompleted face. When visible eye or lip strokes share the backdrop colour, preview original pixels supported by the same face on crossing axes. May include a local part of excluded scenery. Never apply over an actual opening.',
        }),
      ),
      reason,
    }),
    execute: ({ region, polygon, restore, surface, reason }, api) =>
      act(api.taskId, reason, async () => {
        inkPreview = undefined;
        const cut = facePlate(job);
        if (!job.current.partition) {
          if (!cut || restore || job.current.maxCalls - job.current.calls < 4)
            throw new ToolProblem('This candidate cannot change the original face cut.');
          return facePreview(api.taskId, cut, {
            region,
            polygon,
            ...(surface ? { surface } : {}),
          });
        }
        if (surface)
          throw new ToolProblem('Assign the regions first. A surface review needs the assembled face.');
        const review = job.mapReview;
        const bytes = await mapBytes(job);
        if (!review || review.id !== job.current.partition || review.digest !== (await sha256(bytes)))
          throw new ToolProblem('Inspect the current plate first.');
        const plate = await readMap(source, bytes);
        let result: ReturnType<typeof inspectInk>;
        try {
          result = inspectInk(plate, { region, polygon }, restore);
        } catch (error) {
          if (error instanceof NoRecoverableInk) throw error;
          throw new ToolProblem(
            'No supported strokes in this selection. Check the region, polygon and restore rows, or assign without a local repair.',
          );
        }
        const { board, patch } = result;
        const sample = new Uint8Array(await (await encodePNG(board)).arrayBuffer());
        show?.(sample, '原笔触对照');
        inkPreview = { task: api.taskId, plate: review, patch, restore, selection: { region, polygon } };
        return {
          sample,
          text: { region, restore, previewId: api.taskId, xywh: patch.bounds, pixels: patch.pixels },
          preview:
            'Top: original and cut with chosen restore rows. Bottom: local recovery and its exact footprint in cyan. Only if faithful, use assign_regions with this inkPreviewId next. That includes the same restore rows. Otherwise omit the ID and choose restore separately.',
        };
      }),
  });
  const detachedIds = opt(arr(int({ minimum: 1, maximum: 16 }), { minItems: 1, maxItems: 16 }));
  const originalEyes = oneOf(['open', 'closed', 'obscured'], {
    description:
      'Inspect the original face. Open requires two visible irises. Closed means two closed eyelids without visible irises. Choose obscured for a missing eye, heavy occlusion or uncertainty.',
  });
  const assign = defineTool({
    name: 'assign_regions',
    description:
      'Use every printed colour number once across at least three parts in back-to-front order, including one face and a body. Keep independent props and foreground occluders separate. Use every D group once in detachedIds or exclude scenery with sceneIds. Returns the original face crop.',
    parameters: obj({
      sceneIds: detachedIds,
      originalEyes,
      acceptCrop: opt(
        bool({
          description:
            'Only if a comparison requests it. Confirm the registered crop preserves all essential visible parts of the subject.',
        }),
      ),
      restore: rows,
      restoreDetails: opt(
        arr(int({ minimum: 1, maximum: 16 }), {
          minItems: 1,
          maxItems: 3,
          description:
            'Region numbers for the FOURTH column only. Includes the third column. Choose for missing strokes such as brows and pupils only if the original openings are preserved.',
        }),
      ),
      inkPreviewId: opt(
        int({
          minimum: 0,
          description:
            'Accept the last inspect_ink comparison including its selected restore rows. Omit restore when using the ID.',
        }),
      ),
      parts: arr(
        obj({
          region: opt(
            int({
              minimum: 1,
              maximum: 16,
              description: 'The printed colour number. Omit only for a new layer made of a single D group.',
            }),
          ),
          additionalRegions: opt(
            arr(int({ minimum: 1, maximum: 16 }), {
              minItems: 1,
              maxItems: 15,
              description:
                'If one part spans several colours, keep region as its main number and list the others here, e.g. eye or lip strokes belonging to the face. All move together.',
            }),
          ),
          detachedIds,
          label: str({
            minLength: 1,
            maxLength: 60,
            description: 'Short Chinese name of the part, including the anatomical side if relevant.',
          }),
          role: oneOf(maskRoles),
          side: limbSide,
          overlap: int({
            minimum: 0,
            maximum: 100,
            description: 'Amount to extend this part under occluders in thousandths of canvas width.',
          }),
        }),
        { minItems: 3, maxItems: 32 },
      ),
      reason,
    }),
    execute: (
      { parts, reason, acceptCrop, restore, restoreDetails, originalEyes, inkPreviewId, sceneIds },
      api,
    ) =>
      act(api.taskId, reason, async () => {
        if (parts.some((p) => p.side && !supportsSide(p.role))) throw new ToolProblem(sideNote);
        const bytes = await mapBytes(job);
        let cut: CutRecipe;
        try {
          const review = job.mapReview;
          if (
            (acceptCrop ||
              restore ||
              restoreDetails ||
              inkPreviewId !== undefined ||
              sceneIds ||
              parts.some((p) => p.detachedIds)) &&
            (!review || review.id !== job.current.partition || review.digest !== (await sha256(bytes)))
          )
            throw new ToolProblem('Inspect the current plate before accepting repairs.');
          if (review?.crop && !acceptCrop)
            throw new ToolProblem(
              'Compare the proposed crop to the full original before accepting or requesting a different separation.',
            );
          const selected = inkPreviewId !== undefined ? inkPreview : undefined;
          if (
            inkPreviewId !== undefined &&
            (!selected ||
              restore ||
              restoreDetails ||
              selected.task !== inkPreviewId ||
              selected.plate !== review ||
              selected.task !== job.current.steps.at(-1)?.task)
          )
            throw new ToolProblem(
              'The local preview must be on this plate, from the previous step, with no separate restore rows. Inspect again or assign without the preview.',
            );
          cut = {
            request: job.current.partition!,
            digest: await sha256(bytes),
            parts,
            sceneIds,
            acceptCrop: !!(review?.crop && acceptCrop),
            ...(selected
              ? { restore: selected.restore, patches: [selected.selection] }
              : { restore, restoreDetails }),
          };
          take = await partition(source, bytes, parts, job.current.name, {
            acceptCrop,
            sceneIds,
            ...(selected
              ? { restore: selected.restore, patches: [selected.patch] }
              : reviewedInk(review?.details, restore, restoreDetails)),
          });
        } catch (error) {
          const view = await palette();
          return {
            ...view,
            text: {
              ...view.text,
              message:
                error instanceof ToolProblem || error instanceof CutIssue
                  ? error.message
                  : 'Assignment failed. Use each real region number once. Only restore ink in the listed comparison rows.',
            },
            error: true,
          };
        }
        await job.checkpoint(take, true, {
          cut,
          partition: undefined,
          needsFace: true,
          originalEyes,
          guide: undefined,
          acceptCrop: !!(job.mapReview?.crop && acceptCrop),
        });
        job.mapReview = undefined;
        inkPreview = undefined;
        return portrait();
      }),
  });
  const gaze = defineTool({
    name: 'inspect_gaze',
    replay: 'safe',
    description:
      'Compare whole-face gaze trials at the same head angle, then local face turns with the current gaze. Check the source, current turn and return. Use inspect_portrait for coordinates before marking eyes again.',
    parameters: obj({ reason }),
    execute: ({ reason }, api) =>
      act(api.taskId, reason, async () => {
        const work = await current();
        const study = gazeStudy(work, source, true);
        const sample = new Uint8Array(await (await encodePNG(gazeComparison(study))).arrayBuffer());
        job.faceInView = false;
        show?.(sample, '眼神对照');
        return {
          sample,
          text: {
            take: job.current.candidate!.number,
            ...study.measurements,
            faceTrialsFromLeft: study.portraits.map(({ name, setting }) => ({ name, ...setting })),
            trialNote: 'Face trials run left to right, then down. Only direct_motion changes the take. Check both eyes together on the whole face. Centering alone does not establish eye contact. Compare lift and drop against the lids and check the chosen look again after changing the turn.',
            units:
              'Iris ink delta from the open reference relative to the eye aperture, in illustration pixels. Right and down are positive. No shared visible pigment means unknown. Travel alone does not prove eye contact.',
          },
        };
      }),
  });
  const inspectFace = defineTool({
    name: 'inspect_portrait',
    replay: 'safe',
    description:
      'Inspect the original face crop for eyelids, visible pupils, lips or teeth before marking features. Before any eye drawing, if this close-up contradicts your initial reading, give take and the corrected originalEyes together. Changes no paint and makes no drawing request.',
    parameters: obj({ reason, take: opt(int({ minimum: 1 })), originalEyes: opt(originalEyes) }),
    execute: ({ reason, take: version, originalEyes: eyes }, api) =>
      act(api.taskId, reason, async () => {
        const r = job.current;
        if (version === undefined && eyes === undefined && !r.needsFace) return portrait();
        if (!eyes || version !== r.candidate?.number || !canRecheckEyes(job) || r.maxCalls - r.calls < 2)
          throw new ToolProblem('请先查看当前原画的面部特写，再核对这一版的眼睛。');
        if (eyes === r.originalEyes) {
          if (r.steps.some((s) => s.task === api.taskId)) return portrait();
          throw new ToolProblem('眼睛状态没有变化，请沿用当前选区或说明还需要作者确认的地方。');
        }
        const work = await current();
        await job.update({ originalEyes: eyes });
        job.inspect(work);
        return portrait();
      }),
  });
  const mark = arr(int({ minimum: 0, maximum: 1000 }), {
    minItems: 4,
    maxItems: 4,
    description: '[top_y,left_x,bottom_y,right_x] in the latest tight face crop (0..1000).',
  });
  const covered = opt(
    obj({
      side: oneOf(['viewerLeft', 'viewerRight'], {
        description: 'Image side of ONE completely hidden eye. Never give a hidden iris.',
      }),
      layer: opt(
        str({
          pattern: '^p[0-9]+$',
          description: 'For a foreground cover only. Give its ID and box the socket behind it.',
        }),
      ),
      profile: opt(
        bool({
          description:
            'True only when the nose hides the far eye in profile. Omit layer. On that side box the outer silhouette at eye height, across its edge.',
        }),
      ),
    }),
  );
  const eyeFields = { viewerLeft: mark, viewerRight: mark };
  const recut = defineTool({
    name: 'recut_eye',
    description:
      'Preview reselecting ONE open eye when the aperture or upper lashes took pupil ink. Use the same original face crop. Select the full opening and upper lash without brows. An optional iris box must be inside. Protect the other eye, lips and existing edits.',
    parameters: obj({ side: oneOf(['viewerLeft', 'viewerRight']), eye: mark, iris: opt(mark), reason }),
    execute: ({ side, eye, iris, reason }, api) =>
      act(api.taskId, reason, async () => {
        job.paintReview = undefined;
        const w = await current();
        let next: Active;
        try {
          next = await recutEye(w, source, side, eye, iris);
        } catch (e) {
          if (!(e instanceof SelectionProblem)) throw e;
          const view = await portrait({ [side]: eye, ...(iris && { [side + 'Iris']: iris }) });
          return {
            ...view,
            text: { ...view.text, message: e.message },
            error: true,
            preview:
              'No layers changed. Check the highlighted selection on the original. Leave the eye to the artist if the detail is ambiguous.',
          };
        }
        const dir = side === 'viewerLeft' ? -1 : 1;
        const layer = next.figure.parts.find((p) => p.joint.role === 'white' && p.joint.dir === dir)!.layer
          .id;
        const board = irisComparison(w.figure, next.figure, [layer], ['当前', '重选后']);
        const sample = new Uint8Array(await (await encodePNG(board)).arrayBuffer());
        signal.throwIfAborted();
        job.faceInView = false;
        const previewId = offerPatch(api.taskId, layer, w, next);
        show?.(sample, '单眼重选对照');
        return {
          sample,
          text: {
            take: job.current.candidate!.number,
            layer,
            previewId,
            applied: false,
            eyes: reviewIrises(w.figure, next.figure),
            problems: next.figure.issues,
            rows: 'Current and proposed. Isolated iris, gaze left, gaze right. This adjusts the selected eye and its backing on the face only.',
          },
          preview:
            'Only if the selected eye improves, use keep_patch next with this layer and previewId. Inspect actual motion after applying.',
        };
      }),
  });
  const drawEyes = defineTool({
    name: 'paint_open_eyes',
    replay: 'safe',
    description:
      'One paid masked drawing only if every visible eye is closed. Select closed lids including room for their natural open shapes, excluding brows. If one eye is fully occluded set covered and select its expected location. That eye receives no paint. Never use to replace a visible iris. New colours need author review. Start and end on the original closed pose. If the cut has a hole in a lid, inspect the returned ink preview before deciding whether to keep_patch. A preview does not use a drawing.',
    parameters: job.current.eyesOnly ? obj(eyeFields) : obj({ ...eyeFields, covered }),
    execute: (eyes, api) =>
      act(api.taskId, '补画睁眼时的样子', async () => {
        if (job.current.steps.some((s) => s.task === api.taskId)) return portrait();
        let paid;
        try {
          paid = await draw(job, api.taskId, source, drawingChoice('paint_open_eyes'), { eyes }, signal, () =>
            progress('正在补画睁眼时的样子…'),
          );
        } catch (error) {
          if (!(error instanceof SelectionProblem) || job.current.painting) throw error;
          const smaller = suggestLidBounds(await current(), source, eyes);
          const evidence = error.lidEvidence;
          const missing = evidence?.spots.some((spot) => spot.kind === 'missing');
          const cut = facePlate(job);
          const faceRegion = cut?.parts.find((p) => p.role === 'face')?.region;
          // Offer only a preview inside the director's own selection. The
          // next decision must explicitly accept it, before any paid study.
          let refusal: string | undefined;
          if (!smaller && missing && evidence && cut && faceRegion && available(job, 'inspect_ink')) {
            const [x, y, w, h] = evidence.boxXYWH;
            try {
              const fix = await facePreview(api.taskId, cut, {
                region: faceRegion,
                surface: true,
                polygon: [x, y, x + w, y, x + w, y + h, x, y + h],
              });
              return {
                ...fix,
                text: { ...fix.text, lidEvidence: evidence, rejectedBoxes: eyes, drawingSubmitted: false },
                step: '闭眼线有缺口，已对照原画。尚未提交绘图。',
                preview:
                  'No drawing was submitted. This is an ink preview within the rejected eye box. ' +
                  fix.preview,
              };
            } catch (issue) {
              if (!(issue instanceof CutIssue)) throw issue;
              refusal = issue.message;
            }
          }
          const view = await portrait(smaller ?? eyes);
          return {
            ...view,
            error: true,
            step:
              refusal ??
              (smaller ? '眼框碰到边缘，已标出较小选区。尚未提交绘图。' : '眼框未通过检查，尚未提交绘图。'),
            text: {
              ...view.text,
              message: error.message,
              lidEvidence: evidence,
              recoveryRefused: refusal,
              ...(smaller ? { rejectedBoxes: eyes, suggestedBoxes: smaller } : {}),
              correction: smaller
                ? 'No drawing was submitted. The highlighted boxes are a tighter proposal inside your selection. Inspect both lids. If both fit, use those exact suggestedBoxes in paint_open_eyes. Otherwise reselect or finish for review.'
                : refusal
                  ? 'The selected area was already checked against the source. No repair or drawing was applied. Do not repeat the same recovery.'
                  : missing
                    ? 'No drawing submitted. Inspect the missing original face pixels at sampleXY before deciding if local repair is warranted.'
                    : 'No drawing submitted. This result does not show lost face paint. Check the failed lid box and occlusion on the face crop. Do not repeat an ink recovery without evidence of missing ink.',
            },
          };
        }
        await completeDrawing(job, source, paid, '收到睁眼试稿，等待核对眼形和瞳色。');
        if (job.current.opening?.request !== paid.id)
          throw new ToolProblem('The eye study could not be used. The original is unchanged. Return review.');
        return portrait();
      }),
  });
  const recutMouth = defineTool({
    name: 'recut_mouth',
    description:
      'Preview a new opening from the original without changing the eyes. If a corner is missing, inspect_portrait then box the entire mouth in bounds. Use lipLine with bounds and no point for closed lips. For visible teeth use darkGap on a dark seam under the upper teeth or continuousTeeth on a connected tooth band without a seam below it. Never mark a lip reflection. Review in motion before keep_patch.',
    parameters: obj({
      take: int({ minimum: 1 }),
      mode: oneOf(['lipLine', 'darkGap', 'continuousTeeth']),
      bounds: opt(mark),
      point: opt(arr(int({ minimum: 0, maximum: 1000 }), {
        minItems: 2, maxItems: 2,
        description: 'Default: middle of the original lip selection. After inspect_portrait, specify a point [y,x] in that 0–1000 face crop on the dark seam or inside the continuous band.',
      })),
      reason,
    }),
    execute: ({ take: version, mode, point, bounds, reason }, api) =>
      act(api.taskId, reason, async () => {
        job.paintReview = undefined;
        if (version !== job.current.candidate?.number || !job.canReworkSmile)
          throw new ToolProblem('请先确认当前版本和原画。');
        if ((bounds || point) && !job.faceInView) throw new ToolProblem('先用 inspect_portrait 查看面部特写，再标记位置。');
        const base = await current();
        const { marks, lips, mouth } = smileSelection(base, mode, point, bounds);
        let next: Active;
        try {
          next = await revise(base, await featureEdits(base, source, marks));
        } catch (error) {
          if (!(error instanceof SelectionProblem || error instanceof MouthGapIssue)) throw error;
          const view = await portrait(marks);
          return {
            ...view, error: true, text: { ...view.text, message: error.message },
            preview: 'No ink changed. Check both corners against the actual stroke, excluding the nose and chin. Change the box or tooth marker only when supported by the source.',
          };
        }
        job.faceInView = false;
        return comparePatch(api.taskId, lips, base, next, true, '对照嘴型', mouth);
      }),
  });
  const extract = defineTool({
    name: 'mark_features',
    description:
      'Locate eyes (lids but no brows) and lips on the face crop, [top,left,bottom,right] in 0–1000. For one fully hidden eye use covered with either the profile contour or a foreground layer. Retain the same hidden box and cover after a paid study. Never turn a lid or foreground into a pupil. Mark mouthGap under upper teeth or teethBand inside a continuous strip with no gap. On a cut face correct only the visible iris boxes or only the mouth. Omit extra marks for a full recut.',
    parameters: obj({
      viewerLeft: mark,
      viewerRight: mark,
      covered,
      mouth: mark,
      splitLipLine: opt(bool({
        description: 'For closed lips drawn as two strokes separated by bare skin, include both corners in mouth and set true. Do not include dimples, a nose, teeth, occlusion or shadows. Excludes mouthGap and teethBand.',
      })),
      viewerLeftIris: opt(mark),
      viewerRightIris: opt(mark),
      mouthGap: opt(
        arr(int({ minimum: 0, maximum: 1000 }), {
          minItems: 2,
          maxItems: 2,
          description:
            'Only with visible upper teeth. One point [y,x] in the dark opening directly under the middle of those teeth, in the same 0–1000 face crop.',
        }),
      ),
      teethBand: opt(arr(int({ minimum: 0, maximum: 1000 }), {
        minItems: 2, maxItems: 2,
        description: 'Only when the visible teeth form one continuous light strip without a dark gap below them. Place [y,x] inside that strip. Excludes mouthGap. Never mark lipstick or a reflection.',
      })),
      reason,
    }),
    execute: ({ reason, ...boxes }, api) =>
      act(api.taskId, reason, async () => {
        const w = await current();
        const calibrating = !job.current.needsFace && (boxes.viewerLeftIris || boxes.viewerRightIris);
        if (calibrating && (boxes.mouthGap || boxes.teethBand || boxes.splitLipLine))
          throw new ToolProblem(
            'Correct the irises and the jaw separately to keep their previews independent.',
          );
        let next: Active;
        try {
          const study = job.current.opening;
          if (job.current.needsFace && !job.matchesEyeCover(boxes.covered))
            throw new SelectionProblem('请区分侧脸和前景遮挡。不能用单眼取代原本可见的双眼。');
          if (
            !study &&
            job.current.needsFace &&
            (job.current.eyesOnly || job.current.originalEyes === 'closed')
          )
            throw new SelectionProblem('原稿未显示完整双眼，不能把闭眼线或遮挡当作虹膜。');
          const changes = study
            ? await openEyeEdits(w, source, await readOpening(job, w, source), boxes, study.eyes)
            : await featureEdits(w, source, boxes);
          next = await revise(w, changes);
          // Only choose a binding for a newly extracted mouth. An eye
          // correction or a later review cannot change an existing smile.
          if (job.current.needsFace && !job.current.editBase && next.figure.matchedLips &&
            !w.figure.parts.some(({ joint }) => joint.role === 'mouth' || joint.role === 'lips')) {
            next = await revise(w, [
              ...changes.filter((change) => change.kind !== 'motion'),
              { kind: 'motion', motion: { ...next.figure.structure.motion, preserveLipShape: true } },
            ]);
          }
        } catch (error) {
          const view = await portrait(boxes);
          const evidence =
            error instanceof SelectionProblem && error.rejected
              ? eyeEvidence(w, source, error.rejected)
              : undefined;
          const options =
            error instanceof SelectionProblem &&
            error.irisLimit &&
            !job.current.opening &&
            job.current.needsFace
              ? await irisChoices(w, source, boxes, error.irisLimit)
              : undefined;
          if (evidence) {
            show?.(view.sample, '眼口选区', evidence.sheet, '眼部笔触对照');
            view.sample = new Uint8Array(await (await encodePNG(evidence.sheet)).arrayBuffer());
            view.text.focus =
              'The comparison shows the actual ownership failure on one eye. Keep coordinates relative to the last original face crop. If paint is absent, shrinking the pupil to fit incomplete ink will not restore it.';
          } else if (options?.board) {
            show?.(view.sample, '眼口选区', options.board, '虹膜与眼神对照');
            view.sample = new Uint8Array(await (await encodePNG(options.board)).arrayBuffer());
            view.text.focus =
              'The last image compares locally tested iris options. Coordinates remain relative to the earlier face crop, not this comparison. Only explicit mark_features can change the candidate.';
          }
          const context =
            error instanceof SelectionProblem ||
            (error instanceof Error &&
              /^(?:需要完整|眼口定位|眼口下方|请先将脸部|该部位包含|无法找到)/.test(error.message))
              ? error.message
              : '未能从选区分离出有效的眼口层。';
          return {
            ...view,
            text: {
              ...view.text,
              message: context,
              mouthEvidence: error instanceof MouthGapIssue ? {
                mouthGap: error.alternative && eyePoint(
                  w.page, source, faceWindow(faceOf(w), w.page.w, w.page.h), ...error.alternative,
                ).faceYX,
                note: error.alternative
                  ? 'A nearby dark edge under a bright band. Inspect the face before trying this mouthGap. It may be a reflection.'
                  : 'No supported dark opening. Inspect the original. Use teethBand only if it shows a continuous strip of teeth. If unclear omit both markers and review the rendered smile.',
              } : undefined,
              eyeEvidence: evidence?.details,
              lidEvidence: error instanceof SelectionProblem ? error.lidEvidence : undefined,
              faceRecovery:
                available(job, 'inspect_ink') &&
                job.current.cut &&
                (evidence?.details.spots.some((spot) => spot.kind === 'original') ||
                  (error instanceof SelectionProblem &&
                    error.lidEvidence?.spots.some((spot) => spot.kind === 'missing')))
                  ? {
                      region: job.current.cut.parts.find((p) => p.role === 'face')!.region,
                      instructions:
                        'When the original face cut is missing visible source ink, inspect_ink on that face region in document pixels before shrinking the eye. For strokes similar in colour to the background use surface=true on visible missing eye and lip ink together. Inspect the footprint. A front occluder or an invalid aperture needs a different correction. Preserve genuine openings and transparent parts of glasses.',
                    }
                  : undefined,
              irisChoices: options?.advice,
              correction:
                'No parts changed. Correct only the reported regions. The 0–1000 axes have different scales. Use faceSizePx [width,height] and the actual pigment. Do not trim a pupil, discard a reflection or repeat an ineffective cut to satisfy dimensions.',
            },
            error: true,
            step:
              error instanceof SelectionProblem && error.rejected
                ? ('眼部选区未采用 · ' + error.rejected.message).slice(0, 180)
                : job.current.opening && error instanceof SelectionProblem
                  ? ('眼口未分开 · ' + context).slice(0, 180)
                  : undefined,
          };
        }
        if (calibrating) {
          const eyes = reviewIrises(w.figure, next.figure);
          if (!eyes.length)
            throw new ToolProblem('No changed iris partition. The current take is unchanged.');
          const layer = eyes[0].id;
          const board = irisComparison(
            w.figure,
            next.figure,
            eyes.map((eye) => eye.id),
          );
          const sample = new Uint8Array(await (await encodePNG(board)).arrayBuffer());
          signal.throwIfAborted();
          job.faceInView = false;
          const shadeConflict = eyes.some((eye) => eye.shadeChanged);
          const previewId = shadeConflict ? undefined : offerPatch(api.taskId, layer, w, next);
          show?.(sample, '虹膜分层与视线');
          return {
            text: {
              take: job.current.candidate!.number,
              layer,
              previewId,
              applied: false,
              eyes,
              rows: 'Current and proposed for each eye. Columns: isolated iris, gaze left, gaze right. A layer-only edit does not change the visible gaze.',
            },
            sample,
            preview: shadeConflict
              ? 'This would move existing color edits. Leave affected eyes to the author. Inspect again for an independent change.'
              : previewId === undefined
                ? 'No edit saved. Resolve bindings and leave time for the final check before changing an iris.'
                : 'Only keep_patch on this previewId and layer next can apply the shown changes together. Preserve reflections. Do not claim gaze improved if only the partition changed.',
          };
        }
        await job.checkpoint(next, job.current.candidate!.fitted, {
          needsFace: false,
          undoable: job.current.needsFace ? undefined : true,
        });
        take = next;
        return summary('first');
      }),
  });
  const create = defineTool({
    name: 'draw_layers',
    replay: 'safe',
    description:
      'Ask the approved drawing model to trace the original and complete occluded parts. Costs one drawing. Returns an editable candidate, rendered motion sheet and checks. Replaces the draft with a new take. Use again only if local corrections cannot fix it.',
    parameters: obj({
      plan: str({
        minLength: 16,
        description:
          'Brief with source coordinates, landmarks, occlusion, independent parts and essential colours. 6144 characters maximum. Keep local refinements for the editing tools after rendering. For a design too detailed to describe use separate_ink instead.',
      }),
      reason,
    }),
    execute: ({ plan, reason }, api) =>
      act(api.taskId, reason, async () => {
        if (plan.length > 6144)
          throw new ToolProblem(
            'No drawing submitted. Keep the drawing brief within 6144 characters. Use separate_ink if the artwork is too detailed for a short tracing brief.',
          );
        const retained = async () => {
          const view = job.current.needsFace ? await portrait() : await summary('all');
          return {
            ...view,
            error: true,
            text: {
              ...view.text,
              message:
                'The new tracing could not recover the original ink. The existing aligned layers are intact. Check the retained take. Do not redraw the whole character for a missing facial detail.',
            },
          };
        };
        if (job.current.steps.some((s) => s.task === api.taskId))
          return job.current.candidate?.fitted && job.current.failedDrawing === 'svg'
            ? retained()
            : summary(job.current.candidate?.fitted ? 'first' : 'all');
        const drawing = await draw(
          job,
          api.taskId,
          source,
          drawingChoice('draw_layers'),
          plan,
          signal,
          (text) => progress(text + ' ' + reason),
        );
        take = await completeDrawing(job, source, drawing, reason);
        if (!take && job.current.candidate?.fitted) return retained();
        if (!take)
          throw new ToolProblem(
            'The drawing could not be imported as layered artwork. Request a simpler valid static SVG or stop for review.',
          );
        return summary(job.current.candidate?.fitted ? 'first' : 'all');
      }),
  });
  const align = defineTool({
    name: 'fit_source',
    description:
      'Reposition the entire last SVG on the source canvas and re-extract original pixels. Supply the new x,y,width,height of the entire SVG canvas, not just the person. Use this if ink has not been extracted. Start from the last drawing before local edits. Omit coordinates for geometry-based registration. The current motion is retained.',
    parameters: obj({
      x: opt(num()),
      y: opt(num()),
      width: opt(num({ minimum: 1, maximum: 4096 })),
      height: opt(num({ minimum: 1, maximum: 4096 })),
      reason,
    }),
    execute: ({ reason, ...box }, api) =>
      act(api.taskId, reason, async () => {
        const { w, h } = dimensions(source);
        const before = take ?? (await job.draft());
        const suggested = before && recommendPlacement(source, before.figure);
        const placement = Object.keys(box).length
          ? { x: box.x ?? 0, y: box.y ?? 0, width: box.width ?? w, height: box.height ?? h }
          : (suggested ?? { x: 0, y: 0, width: w, height: h });
        const { result, fitted } = await refit(job, source, placement);
        const motion = before?.figure.structure.motion;
        const restored = motion ? await revise(result, [{ kind: 'motion', motion }]) : result;
        await job.checkpoint(restored, fitted);
        take = restored;
        return summary(fitted ? 'first' : 'all');
      }),
  });
  const inspect = defineTool({
    name: 'view_motion',
    replay: 'safe',
    description:
      'Inspect motion at selected times. Use face for eyes and lips, chest for cuffs, all for body. Zoom a current detail (seams, matte, revealed, openings) with its number and include its ms, zero and return in times. For revealed use detail here, reveal in repair_trail. Use layers alone to isolate a group. Combine area with up to four layer IDs to identify which overlapping layer causes an edge.',
    parameters: obj({
      focus,
      times: arr(int({ minimum: 0, maximum: 3200 }), { minItems: 3, maxItems: 6 }),
      layers: opt(arr(id, { minItems: 1, maxItems: 64 })),
      detail: opt(int({ minimum: 1, maximum: 18 })),
      area: opt(
        arr(int({ minimum: 0 }), {
          minItems: 4,
          maxItems: 4,
          description:
            'On aligned artwork give [x,y,width,height] in document pixels for the source and rest grid. Omit detail. With layers, set the second time to the problem frame for a side-by-side comparison with each layer visible and hidden.',
        }),
      ),
      reason,
    }),
    execute: ({ focus, times, layers, reason, detail, area }, api) =>
      act(api.taskId, reason, () => summary(focus, times, layers, detail, area)),
  });
  const checkFace = defineTool({
    name: 'check_face',
    replay: 'safe',
    description:
      'Reopen and play the current delivery. Inspect the actual export at the shown timestamps and compare face, whole body, contacts and edges to the original. Required before approval.',
    parameters: obj({ reason }),
    execute: ({ reason }, api) =>
      act(api.taskId, reason, async () => {
        const work = await current();
        return summary('final', eyeTimes(work.figure.structure.motion));
      }),
  });
  const pose = defineTool({
    name: 'direct_motion',
    description:
      'Change only the listed animation controls. Preserve the original intent and unrequested timing. The result shows the complete new clip.',
    parameters: obj({
      turn: opt(num({
        minimum: -1,
        maximum: 1,
        description: 'Turn with the upper body, hands and hair swing. Keep unchanged for local face turns.',
      })),
      yaw: opt(num({
        minimum: -1,
        maximum: 1,
        description: 'Local face turn when canYaw is true. Negative faces screen left, positive right. Zero keeps the existing turn alone. Compare inspect_gaze trials before changing an approved look.',
      })),
      gaze: opt(signed),
      gazeY: opt(num({
        minimum: -1,
        maximum: 1,
        description: 'Vertical gaze inside each visible eye. Negative looks up, positive looks down. Zero keeps the original height. Inspect the full face before and after.',
      })),
      centerGaze: opt(num({
        minimum: 0,
        maximum: 1,
        description: 'Draw each painted pupil toward the middle of its opening before applying gaze. 0 keeps its original placement. Compare inspect_gaze trials on the whole face first.',
      })),
      blink: opt(unit),
      breath: opt(num({
        minimum: 0,
        maximum: 1,
        description: 'Idle breathing intensity. A separate loop with shoulder expansion and gentle head rise. Zero is still. Leaves the Listening gesture unchanged.',
      })),
      idleBlink: opt(bool({
        description: 'Occasional natural blinks in the separate Idle loop. Only with open eyes at rest. Independent of the requested Listening blink.',
      })),
      openEyes: opt(
        num({
          minimum: 0,
          maximum: 1,
          description:
            'Openness between blinks. 1 is the original eye, 0 the narrowest open eye. Keeps blink timing.',
        }),
      ),
      hairFlow: opt(
        num({ minimum: 0, maximum: 1.5, description: 'Swing amplitude of all hair. Default 1.' }),
      ),
      clothFlow: opt(
        num({
          minimum: 0,
          maximum: 1.5,
          description: 'Scales existing skirt and sleeve swing. With arm=0 a sleeve needs adjust_parts.sleeveFollow to move independently. Check draftSwing before polishing. Default 1.',
        }),
      ),
      mouth: opt(unit),
      singleOpening: opt(
        bool({
          description:
            'True for one gentle opening, false for two speaking beats. This affects the listening motion only.',
        }),
      ),
      blinkMs: opt(
        int({
          minimum: 40,
          maximum: 420,
          description: 'Time held fully closed, independent of closing and reopening speeds.',
        }),
      ),
      blinkCloseMs: opt(
        int({ minimum: 1, description: 'Time to close the lids. See blinkTiming for limits.' }),
      ),
      blinkOpenMs: opt(int({ minimum: 1, description: 'Time for reopening. See blinkTiming for limits.' })),
      arm: opt(unit),
      leftInward: opt(unit),
      rightInward: opt(unit),
      drag: opt(
        num({ minimum: 0, maximum: 1, description: 'Global spring amplitude. Does not change timing.' }),
      ),
      preserveLipShape: opt(
        bool({ description: 'Only for matchedLipPaint. Keep the original lip strokes at full thickness throughout opening. Inspect the smile and teeth in motion.' }),
      ),
      reduceLipOverlap: opt(
        bool({ description: 'For replacement mouth layers only. Omit for an articulated jaw.' }),
      ),
      leftCorrection: opt(num({ minimum: -1, maximum: 1, description: 'Omit if the left eye is covered.' })),
      reason,
    }),
    execute: ({ reason, ...patch }, api) =>
      act(api.taskId, reason, async () => {
        if (!Object.keys(patch).length) throw new ToolProblem('未指定要调整的动作。');
        const w = await current();
        if (patch.preserveLipShape !== undefined && !w.figure.matchedLips)
          throw new ToolProblem('这份嘴形没有可对应的两层笔触。请沿用原绑定。');
        if (patch.reduceLipOverlap !== undefined &&
          (w.figure.structure.jaw.size || (patch.preserveLipShape ?? w.figure.structure.motion.preserveLipShape)))
          throw new ToolProblem('上唇和下唇已单独移动，不需要切换唇线。请直接调张口幅度。');
        if (
          patch.leftCorrection !== undefined &&
          w.figure.parts.some((p) => p.joint.role === 'face' && p.joint.coveredEye?.side === 'left')
        )
          throw new ToolProblem('左眼已被遮挡，不能检查左眼补偿效果。请保留该项。');
        const motion = { ...w.figure.structure.motion, ...patch };
        const valid = motionSpec.safeParse(motion);
        if (!valid.success) throw new ToolProblem(valid.error.issues[0].message);
        if (patch.yaw && !canYaw(w.figure))
          throw new ToolProblem('目前无法单独转脸。请检查脸部、眼睛和嘴唇的绑定，保留现有动作。');
        if (JSON.stringify(motionValues(motion)) === JSON.stringify(motionValues(w.figure.structure.motion)))
          throw new ToolProblem('These controls already have these values. Use check_face or finish_take.');
        const next = await revise(w, [{ kind: 'motion', motion }]);
        if (patch.gazeY && !canTiltGaze(next.figure))
          throw new ToolProblem('当前眼睛无法一起上下移动。请检查可见的虹膜与眼睑，保留已设好的眼神。');
        return save(next);
      }),
  });
  const adjust = defineTool({
    name: 'adjust_parts',
    description:
      'Edit named layer uses. Move or resize artwork, change binding or movement gain, repair draw order or set layer brightness. x,y are offsets in pixels. widthScale is the local sleeve rebind control. Use only the necessary fields. Change role only to correct a misidentified part, never to borrow a motion.',
    parameters: obj({
      changes: arr(
        obj({
          id,
          role: opt(partRole),
          side: opt(
            oneOf(['left', 'right', 'auto'], {
              description: sideNote + ' Use auto to return to position-based assignment.',
            }),
          ),
          x: opt(num()),
          y: opt(num()),
          scaleX: opt(num({ minimum: 0.25, maximum: 3 })),
          scaleY: opt(num({ minimum: 0.25, maximum: 3 })),
          gain: opt(num({ minimum: 0, maximum: 1.5 })),
          sleeveFollow: opt(num({
            minimum: 0,
            maximum: 1,
            description: 'On a layer listed in sleeveFollow, let free sleeve fabric trail the torso turn independently of raising an arm. Leaves the hand and seam in place. Zero removes this response. Keep its sleeve role and side.',
          })),
          swayDelayMs: opt(
            int({
              minimum: 0,
              maximum: maxSwayDelayMs,
              description:
                'Delay the free swing of one layer listed in swayDelayMs. Hair and hems trail the turn. A sleeve trails the arm, and with sleeveFollow also the turn. Absolute milliseconds, 0 restores normal timing. Keeps the driving gesture and amplitude.',
            }),
          ),
          widthScale: opt(num({ minimum: 0.7, maximum: 1.5 })),
          keepBottom: opt(
            bool({
              description:
                'Only for an arm or sleeve listed in bottomCrop. Keep its lower edge aligned with the cropped frame. Use false to release this constraint.',
            }),
          ),
          follow: opt(
            str({
              pattern: '^(p[0-9]+|none)$',
              description:
                'Attach a prop or cuff to a moving parent ID. Use none to detach. No eyes, mouth, cycles or self links.',
            }),
          ),
          inFrontOf: opt(id),
          shade: opt(num({
            minimum: 0.15,
            maximum: 1.5,
            description: 'Brightness relative to the layer before your adjustment in this request. A new setting replaces your previous one. Below 1 darkens, above 1 lightens, 1 resets. Check the result in motion.',
          })),
        }),
        { minItems: 1, maxItems: 12 },
      ),
      reason,
    }),
    execute: ({ changes, reason }, api) =>
      act(api.taskId, reason, async () => {
        const w = await current(),
          edits: Operation[] = [];
        const ids = new Set<string>();
        for (const c of changes) {
          const layer = part(w, c.id);
          if (ids.has(c.id)) throw new ToolProblem('请合并同一部件的改动。');
          ids.add(c.id);
          const settings = { ...w.figure.structure.bindings.get(c.id)! };
          if (settings.flex && (c.follow || c.role || c.x || c.y || c.scaleX || c.scaleY))
            throw new ToolProblem('Release the flexible attachment before rebinding or moving this item.');
          if (settings.grip && (c.follow || c.role || c.x || c.y || c.scaleX || c.scaleY))
            throw new ToolProblem('Release the hand contact before changing the object binding or position.');
          if (c.role) settings.role = c.role;
          if (c.side && c.side !== 'auto') {
            if (!supportsSide(settings.role)) throw new ToolProblem(sideNote);
            settings.side = c.side;
          } else if (!supportsSide(settings.role) || c.side === 'auto') delete settings.side;
          if (c.follow === 'none') delete settings.follow;
          else if (c.follow) settings.follow = c.follow;
          if (c.keepBottom) {
            if (
              settings.follow ||
              !['arm', 'sleeve'].includes(settings.role) ||
              !bottomCrop(w.figure).includes(c.id)
            )
              throw new ToolProblem(
                'Use keepBottom only on independent layers at the shared lower cut of the artwork.',
              );
            settings.cut = 'bottom';
          } else if (
            c.keepBottom === false ||
            settings.follow ||
            !['arm', 'sleeve'].includes(settings.role)
          ) {
            delete settings.cut;
          }
          if (c.gain !== undefined) settings.gain = c.gain;
          if (c.sleeveFollow && (settings.role !== 'sleeve' || settings.follow || !canFollowTurn(w.figure, c.id)))
            throw new ToolProblem('Choose an independent sleeve with loose fabric and an active torso turn. Check sleeveFollow in the current take.');
          if (settings.role !== 'sleeve' || settings.follow || c.sleeveFollow === 0) delete settings.sleeveFollow;
          else if (c.sleeveFollow !== undefined) settings.sleeveFollow = c.sleeveFollow;
          if (c.swayDelayMs && !supportsSway(settings))
            throw new ToolProblem(
              'Choose an independently moving hair, skirt or sleeve layer for a delayed swing.',
            );
          if (!supportsSway(settings) || c.swayDelayMs === 0) delete settings.swayDelayMs;
          else if (c.swayDelayMs !== undefined) settings.swayDelayMs = c.swayDelayMs;
          if (c.widthScale !== undefined) settings.width = c.widthScale;
          if (c.x || c.y || c.scaleX || c.scaleY) {
            const width = layer.w * (c.scaleX ?? 1),
              height = layer.h * (c.scaleY ?? 1);
            const target = {
              ...layer,
              w: width,
              h: height,
              x: layer.x + (c.x ?? 0) + (layer.w - width) / 2,
              y: layer.y + (c.y ?? 0) + (layer.h - height) / 2,
            };
            edits.push(await makeRedraw(target, layer, settings, true, true));
          } else if (
            c.role ||
            c.side ||
            c.follow ||
            c.keepBottom !== undefined ||
            c.sleeveFollow !== undefined ||
            c.swayDelayMs !== undefined ||
            c.gain !== undefined ||
            c.widthScale !== undefined
          )
            edits.push({ kind: 'bind', layer: c.id, settings });
          if (c.inFrontOf) edits.push({ kind: 'stack', layer: c.id, inFrontOf: c.inFrontOf });
          if (c.shade !== undefined) {
            // Resume the same adjustment without putting a private production
            // identifier into the portable project. A new request starts fresh.
            const adjustment = await sha256(new TextEncoder().encode('brightness/' + job.current.id));
            edits.push({ kind: 'shade', stain: { layers: [c.id], shade: c.shade }, adjustment });
          }
        }
        if (!edits.length) throw new ToolProblem('没有指定部件改动。');
        const next = await revise(w, edits);
        if (edits.every((e) => e.kind === 'shade') &&
            JSON.stringify(w.figure.structure.stains) === JSON.stringify(next.figure.structure.stains))
          throw new ToolProblem('The layer brightness is already set to that value. Check the current take.');
        if (changes.some((c) => c.sleeveFollow && !canFollowTurn(next.figure, c.id)))
          throw new ToolProblem('This change leaves no free sleeve response. Keep the previous binding or choose another approach.');
        const before = armResponse(w.figure),
          after = armResponse(next.figure);
        for (const side of ['left', 'right'] as const)
          if (before[side] && !after[side])
            throw new ToolProblem(
              'This disables the ' +
                side +
                ' arm control. Keep articulated limbs independent. Use split_part to separate a sleeve from a coat and attach accessories to the correct parent.',
            );
        return save(next);
      }),
  });
  const split = defineTool({
    name: 'split_part',
    description:
      'Separate a sleeve, accessory or limb painted on the same layer as another part. Give a closed polygon on the full neutral canvas, enclosing only the desired paint on that one layer. Keeps the other layers unchanged and fills the overlap behind this cut. Returns the changed motion. A fixed prop needs a moving parent in follow.',
    parameters: obj({
      id,
      polygon: arr(num({ minimum: 0, maximum: 8192 }), {
        minItems: 6,
        maxItems: 96,
        description: 'Flat [x1,y1,x2,y2,x3,y3,...] original canvas pixels.',
      }),
      name: str({ minLength: 1, maxLength: 60 }),
      role: oneOf(['body', 'hair', 'arm', 'sleeve', 'leg', 'skirt', 'collar', 'fixed', 'stationary']),
      side: limbSide,
      follow: opt(id),
      overlap: int({ minimum: 0, maximum: 96, description: 'Underpaint depth in pixels.' }),
      reason,
    }),
    execute: ({ reason, id, polygon, name, role, follow, overlap, side }, api) =>
      act(api.taskId, reason, async () => {
        if (polygon.length % 2 !== 0) throw new ToolProblem('Use complete x,y pairs.');
        const w = await current();
        const path: Point[] = [];
        for (let i = 0; i < polygon.length; i += 2) path.push([polygon[i], polygon[i + 1]]);
        if (role === 'fixed' && !follow) throw new ToolProblem('Specify the moving parent of the prop.');
        if (side && !supportsSide(role)) throw new ToolProblem(sideNote);
        const changes = await cutPart(
          w,
          id,
          path,
          name,
          { role, follow, ...(side ? { side } : {}) },
          overlap,
          true,
        );
        return save(await revise(w, changes));
      }),
  });
  async function comparePatch(
    task: number,
    id: string,
    base: Active,
    proposed: Active,
    requireVisible: boolean,
    action: string,
    alsoChange?: string,
    contact?: ReturnType<typeof propContact>,
  ): Promise<Result> {
    const revealed = job.revealed;
    const change = await previewPaint(
      base.figure,
      proposed.figure,
      id,
      revealed?.digest === job.current.candidate?.digest ? revealed?.areas : undefined,
      contact,
    );
    signal.throwIfAborted();
    if (!change && requireVisible) throw new ToolProblem('试放中未看到这笔修改，未保存。请检查图层和遮挡。');
    const layer = layerName(part(proposed, id).name).slice(0, 64);
    if (!change) return { ...(await save(proposed)), step: '已将「' + layer + '」的修改存入候选' };
    const { sample, ms, rest, motion } = change;
    const previewId = offerPatch(task, id, base, proposed, alsoChange);
    show?.(sample, '原画笔触对照');
    return {
      step: '试放 · ' + layer + ' · ' + action + (rest.pixels ? '（静止画面也有变化）' : ''),
      text: {
        take: job.current.candidate!.number,
        layer: id,
        alsoChange,
        applied: false,
        exportBlockers: { before: base.figure.issues, proposed: proposed.figure.issues },
        rest,
        motionChanges: motion,
        ms,
        ...(contact && {
          contact,
          contactGuide:
            'At the sampled frame shown, retreatPx counts vacated contact pixels, gapPx those left empty by vacatedBy layers. overPx and behindPx count strokes crossing the prop above or below. revealedPx counts uncovered estimates. Inspect xy. If the departing part should stay in front, preview the prop behind it. Preserve intentional openings.',
        }),
        rows: ['at rest', ms + ' ms', 'visible layers BEFORE editing: rest, motion, key'],
        owners: change.owners,
        source:
          'sourceXYWH gives the unposed paint bounds sampled from each visible layer in those two crops. Grey has no certain attribution. Never erase a whole box. If the unwanted mark belongs to another layer, discard this edit.',
        columns: ['current', 'proposed', 'changed pixels'],
        coverage:
          'lostCoveragePx and addedCoveragePx measure lost and gained alpha separately. clearedPx counts opaque pixels turned fully transparent. Check moving gaps even if rest barely changed.',
        outside: 'Number of changes outside this crop. Inspect the full take after applying.',
        previewId,
        ...plots(base.figure),
      },
      sample,
      preview:
        previewId !== undefined
          ? 'Nothing changed yet. If real contours or texture would be lost, abandon this preview by choosing another tool. Only keep_patch on this previewId and layer next can save it.'
          : 'Insufficient steps to apply and recheck. The original is intact. Report any unresolved defect.',
    };
  }
  const backdrop = defineTool({
    name: 'restore_backdrop',
    description:
      'When the artist asks to keep the original composition or setting, preview the scene behind the character as a separate still layer. Hidden paint is estimated locally. Compare edges in motion before keep_patch. For a transparent character keep only essential objects with extract_prop. No drawing call.',
    parameters: obj({
      take: int({ minimum: 1 }),
      request: str({
        minLength: 1,
        description: 'Quote the artist’s words asking to preserve the composition or setting in this exchange.',
      }),
    }),
    execute: ({ take: version, request }, api) =>
      act(api.taskId, '对照原画背景', async () => {
        const { candidate, maxCalls, calls, intent, editBase } = job.current;
        if (!canRestoreScene(job) || candidate?.number !== version || maxCalls - calls < 3)
          throw new ToolProblem('请先核对当前画面及原画。需要留出采用、试放和检查的步骤。');
        const quote = request.trim();
        if (!quote || !authorIntent(intent, editBase?.dialogue).includes(quote))
          throw new ToolProblem('请引用作者本轮要求保留构图或背景的原话。');
        const base = await current();
        job.paintReview = undefined;
        let proposed;
        try {
          proposed = await addBackdrop(base, source);
        } catch (error) {
          throw new ToolProblem(error instanceof Error ? error.message : '无法补回原画背景。');
        }
        return comparePatch(api.taskId, proposed.figure.structure.order[0], base, proposed, true, '恢复背景');
      }),
  });
  const prop = defineTool({
    name: 'extract_prop',
    description:
      'Preview one missing object from the original PNG. Use follow for a moving accessory OR inFrontOf to place a still object immediately above that layer. Keep hands passing in front on higher layers. Omit both for a support behind the figure. Trace only this object in unposed pixels with closed SVG paths. Even-odd fill preserves openings. Check motion and estimated hidden paint before keep_patch. No drawing charge.',
    parameters: obj({
      take: int({ minimum: 1 }),
      name: str({
        minLength: 1,
        maxLength: 60,
        description: 'Short name of the object in the language of the artist.',
      }),
      path: str({ pattern: '^[Mm][0-9EeMmLlHhVvCcSsQqTtAaZz., +\\-]+[Zz]$', maxLength: 3000 }),
      follow: opt(id),
      inFrontOf: opt(id),
      reason,
    }),
    execute: ({ take: version, name, path, follow, inFrontOf }, api) =>
      act(api.taskId, follow ? '对照原画里的配饰' : '对照原画里的静物', async () => {
        if (follow && inFrontOf) throw new ToolProblem('静物可以遮挡角色，配饰可以跟随部位，请只选一种。');
        const { candidate, maxCalls, calls, restoreOnly, eyesOnly, painting, partition, needsFace } =
          job.current;
        if (
          !candidate?.fitted ||
          candidate.number !== version ||
          job.revealed?.digest !== candidate.digest ||
          !(follow || inFrontOf ? job.canExtractAccessory : job.canExtractProp) ||
          restoreOnly ||
          eyesOnly ||
          painting ||
          partition ||
          needsFace ||
          job.unbound.length ||
          maxCalls - calls < 3
        )
          throw new ToolProblem('请核对当前动作与原画。配饰要选跟随部位，前景要指定被遮挡的图层。');
        const base = await current();
        job.paintReview = undefined;
        if (inFrontOf && !base.doc.generated) throw new ToolProblem('前景静物需要从当前原画分层的工程提取。');
        let proposed;
        try {
          proposed = follow
            ? await addAccessory(base, source, name, path, follow)
            : await addScenePiece(base, source, name, path, inFrontOf);
        } catch (error) {
          throw new ToolProblem(error instanceof Error ? error.message : '请沿原画上的物件重新圈选。');
        }
        const layer = proposed.figure.structure.order.find((id) => !base.figure.structure.bindings.has(id))!;
        const contact = inFrontOf
          ? propContact(proposed.figure, layer, [
              ...new Set([950, 1460, 2200, ...playback(proposed.figure.structure.motion).slice(1, -1)]),
            ])
          : undefined;
        return comparePatch(
          api.taskId,
          layer,
          base,
          proposed,
          true,
          follow ? '跟随' + part(base, follow).name : '从原画取回静物',
          undefined,
          contact,
        );
      }),
  });
  const recover = defineTool({
    name: 'recover_original',
    description:
      'Preview missing foreground paint in a stationary prop. Pick detail numbers from openings on ONE layer in the current take. Restore only what is present in the original and missing in the cut. Leave actual openings that show the background clear. Compare before using keep_patch.',
    parameters: obj({
      take: int({ minimum: 1 }),
      id,
      details: arr(int({ minimum: 1, maximum: 18 }), { minItems: 1, maxItems: 4 }),
    }),
    execute: ({ take: version, id, details }, api) =>
      act(api.taskId, '对照原画中缺少的部分', async () => {
        const { candidate } = job.current;
        const seen = job.revealed;
        if (
          !candidate?.fitted ||
          candidate.number !== version ||
          seen?.digest !== candidate.digest ||
          !seen.masks.size ||
          new Set(details).size !== details.length
        )
          throw new ToolProblem('请先看当前版本的局部对照，只选一次要补回的区域。');
        const cuts = details.map((n) => {
          const cut = seen.masks.get(n);
          if (cut?.layer !== id) throw new ToolProblem('请只选当前图层对照中标出的空缺。');
          return cut;
        });
        const base = await current();
        job.paintReview = undefined;
        const proposed = await recoverOpenings(base, source, part(base, id), cuts);
        return comparePatch(api.taskId, id, base, proposed, true, '补回原画细节');
      }),
  });
  const trail = defineTool({
    name: 'repair_trail',
    description:
      'Compare original, rest and motion around a possible duplicate line. Use the current take, reveal and base as id. Choose a cover from repairedUnder for a local fill. For a duplicated line, carryOutline true with a cover from outlineTo previews moving the original stroke to the foreground. Both layers change together for the author to review. No new drawing. Leave genuine details alone.',
    parameters: obj({
      id,
      take: int({ minimum: 1 }),
      cover: id,
      carryOutline: opt(
        bool({
          description: 'Propose moving the duplicate line onto the specified foreground for author review.',
        }),
      ),
      reveal: int({ minimum: 1, description: 'One-based index in revealed, not the detail number.' }),
      reason,
    }),
    execute: ({ id, take: version, cover, reveal, carryOutline }, api) =>
      act(api.taskId, '对照底色和残边', async () => {
        const candidate = job.current.candidate,
          seen = job.revealed;
        const region = seen?.areas[reveal - 1];
        if (
          !candidate?.fitted ||
          candidate.number !== version ||
          candidate.digest !== seen?.digest ||
          region?.base !== id ||
          !(carryOutline ? region.outlineTo : region.repairedUnder)?.includes(cover)
        )
          throw new ToolProblem('请选择当前试放中可修补的底层、前景和对应方式。只有 outlineTo 标出的前景能带走轮廓。');
        const base = await current();
        job.paintReview = undefined;
        const site = trailSites(base, id).find(
          (s) =>
            s.cover === cover &&
            s.ms === region.ms &&
            s.restBounds.every((v, i) => v === region.restBounds[i]),
        );
        if (!site) throw new ToolProblem('没找到相应的补色范围，请重新检查当前画面。');
        let proposed;
        try {
          proposed = await repairTrail(base, site, carryOutline ? 'proposeMove' : 'fill');
        } catch (error) {
          throw new ToolProblem(error instanceof Error ? error.message : '没有可修整的残边。');
        }
        const action = carryOutline
          ? '试移轮廓到「' + layerName(part(base, cover).name).slice(0, 48) + '」'
          : '修补残影';
        return comparePatch(api.taskId, id, base, proposed, true, action, carryOutline ? cover : undefined);
      }),
  });
  const paint = defineTool({
    name: 'patch_layer',
    description:
      'Preview one closed SVG path in unposed document pixels. For omitted strokes use reference on an aligned cut (garment, prop or hair). It restores missing original paint. If the stroke remained on the restored background, select the moving layer. Both sheets change together. Preserve real background lines and openings. Optional covers extend the stroke under named upper layers. Use restore for previously erased strokes. Erase can trim added paint and covered padding. Visible original strokes on a separated PNG are protected. Only behind or over require sampleOffset or color. Compare rest and motion before keep_patch.',
    parameters: obj({
      id,
      path: str({ pattern: '^[Mm][0-9EeMmLlHhVvCcSsQqTtAaZz., +\\-]+$', maxLength: 3000 }),
      color: opt(str({ pattern: '^#[a-fA-F0-9]{6}$' })),
      sampleOffset: opt(
        obj({
          x: num({
            minimum: -8192,
            maximum: 8192,
            description:
              'Sample from this many document pixels to the right on this same layer. Negative means left.',
          }),
          y: num({
            minimum: -8192,
            maximum: 8192,
            description: 'Sample from this many pixels below. Negative means above.',
          }),
        }),
      ),
      mode: oneOf(['behind', 'over', 'erase', 'restore', 'reference']),
      preserveTone: opt(
        bool({
          description:
            'For covered samples only. True borrows the grain while keeping the existing shadows. Pick a donor without seams or outlines. Omit to copy its colour too.',
        }),
      ),
      covers: opt(
        arr(id, {
          minItems: 1,
          maxItems: 64,
          description:
            'For reference, extend repaired edges behind these layers inside the path. For over with sampleOffset, restrict to paint hidden by these layers at rest.',
        }),
      ),
      reason,
    }),
    execute: ({ id, path, color, mode, sampleOffset, covers, preserveTone }, api) =>
      act(api.taskId, '对照局部修改', async () => {
        const base = await current();
        job.paintReview = undefined;
        const target = part(base, id);
        if (mode === 'reference') {
          if (!job.current.candidate?.fitted || !job.canRecoverInk || color || sampleOffset || preserveTone !== undefined)
            throw new ToolProblem('请在已对齐的分区稿上选择原画范围，不要指定颜色、取样或阴影。');
          const proposed = await sourceStroke(base, target, source, path, covers ?? []);
          const from = proposed.figure.structure.redraws.get(id)?.outlineFrom;
          return comparePatch(api.taskId, id, base, proposed, true,
            from ? '从背景取回原画笔触' : '补回原画笔触', from);
        }
        const proposed = await patch(base, target, path, {
          color,
          mode,
          sampleOffset,
          covers,
          preserveTone,
        });
        const action = { erase: '擦除', restore: '找回误擦的笔触', behind: '补画底色', over: '覆盖重画' };
        return comparePatch(
          api.taskId,
          id,
          base,
          proposed,
          mode === 'restore' || mode === 'erase' || !!sampleOffset,
          action[mode],
        );
      }),
  });
  const keep = defineTool({
    name: 'keep_patch',
    description:
      'Save the exact local edit just previewed to this candidate. Use layer as id and copy previewId. Copy alsoChange or the entire ordered affectedLayers only when supplied. Reject by choosing another tool.',
    parameters: obj({ id, previewId: int({ minimum: 0 }), alsoChange: opt(id), affectedLayers: opt(arr(id)), reason }),
    execute: ({ id, previewId, alsoChange, affectedLayers }, api) =>
      act(api.taskId, '保存局部修改到候选', async () => {
        const review = job.paintReview;
        job.paintReview = undefined;
        if (
          !review ||
          review.task !== previewId ||
          review.layer !== id ||
          review.alsoChange !== alsoChange ||
          review.affectedLayers?.length !== affectedLayers?.length ||
          review.affectedLayers?.some((item, i) => item !== affectedLayers?.[i]) ||
          review.base !== take ||
          job.current.steps.at(-1)?.task !== previewId ||
          job.current.maxCalls - job.current.calls < 2
        )
          throw new ToolProblem(
            'This preview no longer matches the current layer or take. No paint changed.',
          );
        if (review.cut) {
          if (!facePlate(job) || job.current.maxCalls - job.current.calls < 3)
            throw new ToolProblem('The original cut can no longer be revised.');
          await job.checkpoint(review.proposed, true, {
            needsFace: true,
            originalEyes: job.current.originalEyes,
            cut: review.cut,
            acceptCrop: review.cut.acceptCrop,
          });
          take = review.proposed;
          return portrait();
        }
        const saved = await save(review.proposed);
        return {
          ...saved,
          text: { ...saved.text, layer: id, alsoChange, affectedLayers, applied: true },
          step: affectedLayers ? '已把夹缝去底色的 ' + affectedLayers.length + ' 层修改一起存入候选。' :
            '已将「' +
            layerName(part(review.proposed, id).name).slice(0, 64) +
            '」' +
            (alsoChange ? '与「' + layerName(part(review.proposed, alsoChange).name).slice(0, 64) + '」' : '') +
            '的修改存入候选',
        };
      }),
  });
  const hold = defineTool({
    name: 'hold_object',
    description:
      'Choose an item from possibleGrips only after seeing the contact. For stationary scenery give ONE hand and its cuff to keep that hand planted. For a rigid fixed prop carried by BOTH hands give two different hands and their separate cuffs. Requires overlapping solid paint at each joint. Check changed trajectories and occlusion. Empty pairs releases a contact. Do not pin sliding hands, flexible objects or mere overlaps.',
    parameters: obj({ item: id, pairs: arr(obj({ hand: id, cuff: id }), { maxItems: 2 }), reason }),
    execute: ({ item, pairs, reason }, api) =>
      act(api.taskId, reason, async () => {
        const work = await current();
        if (pairs.length && !canHold(work.figure, item))
          throw new ToolProblem(
            'Choose a free item touching a separate hand and cuff. Use two pairs for a carried prop.',
          );
        let settings;
        try {
          settings = pairs.length ? gripBinding(work.figure, item, pairs) : releaseGrip(work, item);
        } catch (e) {
          throw new ToolProblem(e instanceof Error ? e.message : '请核对手与物件的搭接。');
        }
        const next = await revise(work, [{ kind: 'bind', layer: item, settings }]);
        const review = gripReview(next.figure, item);
        if (pairs.length && (!review || review.issue))
          throw new ToolProblem(review?.issue ?? '无法保持手与物件的接触。');
        return save(next);
      }),
  });
  const flexible = defineTool({
    name: 'attach_flexible',
    description:
      'For a flexible prop held in several places, such as a cord between a hand and a support. Omit sites to inspect numbered contact points on the current take. Then preview with selected numbers. Empty list releases the attachment. Leaves the drivers unchanged. Use hold_object for rigid items.',
    parameters: obj({
      take: int({ minimum: 1 }),
      id,
      sites: opt(arr(int({ minimum: 1 }), { maxItems: maxFlexPins })),
      reason,
    }),
    execute: ({ take: number, id, sites: chosen, reason }, api) =>
      act(api.taskId, reason, async () => {
        const work = await current(),
          item = part(work, id);
        job.paintReview = undefined;
        if (number !== job.current.candidate?.number)
          throw new ToolProblem('The take changed. Inspect contacts again on the new take.');
        if (!canFlex(work.figure, id))
          throw new ToolProblem('Choose a separate prop layer without an active grip.');
        const sites = contactSites(work.figure, item);
        if (!chosen) {
          if (new Set(sites.map((s) => s.target)).size < 2)
            throw new ToolProblem(
              'Fewer than two independent surfaces touch this prop. Check the separation.',
            );
          const map = contactMap(work.figure, item, sites);
          const sample = new Uint8Array(await (await encodePNG(map.image)).arrayBuffer());
          show?.(sample, '牵引点');
          return {
            sample,
            text: { take: number, layer: id, sites, applied: false },
            preview:
              'Choose only physically attached points. Include a fixed end if present. Overlap alone does not imply contact. Separate strips may need separate points. Then use attach_flexible with sites on this take, or leave the prop free.',
          };
        }
        const selected = sites.filter((site) => chosen.includes(site.number));
        if (selected.length !== chosen.length)
          throw new ToolProblem('Use distinct numbers on the current contact map.');
        let next: Active;
        try {
          next = selected.length
            ? (await previewFlex(work, item, selected)).next
            : await revise(work, [{ kind: 'bind', layer: id, settings: releaseFlex(work, id) }]);
        } catch (e) {
          throw new ToolProblem(e instanceof Error ? e.message : '请重新选择牵引点。');
        }
        const sample = await filmstrip(next.figure, 'all', [0, 720, 1460, 2200, 3200], undefined, [
          item.x,
          item.y,
          item.w,
          item.h,
        ]);
        signal.throwIfAborted();
        const review = next.figure.parts.find((p) => p.layer.id === id)?.joint.flexReview;
        const previewId = offerPatch(api.taskId, id, work, next);
        show?.(sample, '牵引试放');
        return {
          sample,
          text: { take: number, layer: id, previewId, applied: false, review, selected },
          preview:
            'Inspect the prop, hands, seams and stationary end. If improved, use keep_patch with this layer and previewId next, then check the delivery.',
        };
      }),
  });
  const breeze = defineTool({
    name: 'breeze',
    description:
      'Add a gentle breeze to free hair, scarf ends or a skirt only on request. First omit direction to inspect actual anchors and tips of the selected layers. Then specify each site number, one direction and strength. Use off to remove. Does not move the rest of the body.',
    parameters: obj({
      take: int({ minimum: 1 }),
      layers: arr(obj({ id, site: opt(int({ minimum: 1 })) }), { minItems: 1, maxItems: 6 }),
      direction: opt(oneOf(['left', 'right', 'up', 'down', 'off'])),
      strength: opt(unit),
      startMs: opt(int({ minimum: 0, maximum: duration })),
      endMs: opt(int({ minimum: 0, maximum: duration })),
      reason,
    }),
    execute: ({ take: version, layers, direction, strength, startMs = 0, endMs = duration, reason }, api) =>
      act(api.taskId, reason, async () => {
        const w = await current();
        if (version !== job.current.candidate?.number)
          throw new ToolProblem('The take changed. Inspect the free ends again.');
        const ids = layers.map((l) => l.id);
        if (new Set(ids).size !== ids.length) throw new ToolProblem('Choose one free end per layer.');
        const contacts = layers.map(({ id }) => ({
          id,
          name: part(w, id).name,
          sites: breezeSites(w.figure, id),
        }));
        if (!direction) {
          const sample = await filmstrip(w.figure, 'all', [0, 720, 1460], ids);
          show?.(sample, '查看发梢与衣摆');
          return {
            sample,
            text: {
              take: version,
              ends: contacts.map(({ id, name, sites }) => ({
                id,
                name,
                sites: sites.map((p, i) => ({ site: i + 1, ...p, anchor: part(w, p.root.target).name })),
              })),
            },
            preview:
              'Choose the correct attached root and a free tip. Image coordinates in pixels. Do not attach two moving ends to one another. Leave unrelated material unchanged.',
          };
        }
        const edits: Operation[] = layers.map(({ id, site }, i) => {
          const settings = { ...w.figure.structure.bindings.get(id)! };
          if (direction === 'off') {
            if (!settings.breeze) throw new ToolProblem('No breeze is applied to that layer.');
            delete settings.breeze;
          } else {
            const endpoint = site && contacts[i].sites[site - 1];
            if (!endpoint || !canBreeze(w.figure, id))
              throw new ToolProblem('Inspect the current layer and choose a free end with a visible anchor.');
            if (!strength || startMs >= endMs)
              throw new ToolProblem('Specify positive strength and a time interval within the clip.');
            const { root, tip } = endpoint;
            if (ids.includes(root.target))
              throw new ToolProblem(
                'Choose a stationary anchor on the head, body or collar, outside this breeze.',
              );
            settings.breeze = { root, tip, direction, strength, startMs, endMs };
          }
          return { kind: 'bind', layer: id, settings };
        });
        const next = await revise(w, edits);
        const issue = next.figure.issues.find((i) => !w.figure.issues.includes(i));
        if (issue) throw new ToolProblem(issue);
        return save(next);
      }),
  });
  const sampleXY = arr(int({ minimum: 0 }), { minItems: 2, maxItems: 2 });
  const shadow = defineTool({
    name: 'preview_shadow',
    description:
      'Preview a soft cast shadow baked onto a plain background across one or two original leg, arm or sleeve layers. Not for a solid support, translucent material or highlights. Use remove to clear it when requested, lift to keep shading on a separate translucent layer. Use view_motion area first for a grid. Give [x,y,width,height] enclosing the whole shadow with clear paper inside. In original canvas pixels choose paper [x,y] on empty background, shadow [x,y] inside the shadow and keep one [x,y] on visible solid foreground per layer in the same order. All samples inside the area.',
    parameters: obj({
      take: int({ minimum: 1 }),
      layers: arr(id, { minItems: 1, maxItems: 2 }),
      mode: oneOf(['lift', 'remove']),
      area: arr(int({ minimum: 0 }), { minItems: 4, maxItems: 4 }),
      paper: sampleXY,
      shadow: sampleXY,
      keep: arr(sampleXY, { minItems: 1, maxItems: 2 }),
      reason,
    }),
    execute: ({ take: version, layers, mode, area, paper, shadow, keep, reason }, api) =>
      act(api.taskId, reason, async () => {
        job.paintReview = undefined;
        if (!canSeparateShadow(job) || job.current.candidate?.number !== version ||
            job.current.maxCalls - job.current.calls < 3)
          throw new ToolProblem('Inspect the current cut first. This shadow selection is no longer available.');
        const base = await current();
        const [x, y, w, h] = area;
        const { next, sample, ...details } = await previewShadow(base, source, {
          mode, layers, area: { x, y, w, h },
          paper: [paper[0], paper[1]],
          shadow: [shadow[0], shadow[1]],
          keep: keep.map(([u, v]) => [u, v]),
        }).catch((e) => {
          throw new ToolProblem(e instanceof Error ? e.message : '不能分离这片投影，请保留原稿。');
        });
        const [layer, alsoChange] = layers;
        const previewId = offerPatch(api.taskId, layer, base, next, alsoChange);
        show?.(sample, '投影对照');
        return {
          text: { ...details, mode, layer, alsoChange, take: version, previewId, applied: false },
          sample,
          preview: 'Check the highlighted region and both backgrounds. Preserve all foreground outlines. Only if improved use keep_patch next with layer as id, previewId and alsoChange when supplied. Otherwise leave the original intact.',
        };
      }),
  });
  const spill = defineTool({
    name: 'preview_spill',
    description:
      'Preview leftover background. For a gap between limbs and clothing, give enclosed only: one layer ID from each enclosed matte observation to inspect. It follows the same paper across cuts. Otherwise use one id, area [x,y,width,height], keep [x,y] on solid material of that layer and remove [x,y] on empty background or matching trapped paper. Include clear paper in the area. Protect fabric, skin, glints and glass. Inspect both backgrounds before keep_patch.',
    parameters: obj({
      take: int({ minimum: 1 }),
      enclosed: opt(arr(id, { minItems: 1, maxItems: 3 })),
      id: opt(id),
      area: opt(arr(int({ minimum: 0 }), { minItems: 4, maxItems: 4 })),
      keep: opt(sampleXY),
      remove: opt(sampleXY),
      reason,
    }),
    execute: ({ take: version, id, area, keep, remove, enclosed, reason }, api) =>
      act(api.taskId, reason, async () => {
        job.paintReview = undefined;
        const r = job.current;
        if (
          !r.candidate?.fitted ||
          r.candidate.number !== version ||
          r.restoreOnly ||
          r.eyesOnly ||
          r.needsFace ||
          job.revealed?.digest !== r.candidate.digest
        )
          throw new ToolProblem('Inspect the current cut and motion before selecting edge paint.');
        const base = await current();
        if (enclosed) {
          if (id || area || keep || remove || !job.canRecoverInk)
            throw new ToolProblem('请只选择当前原稿的封闭底色，不要同时指定单层取样。');
          const { next, sample, layers, covered } = await previewFringe(base, source, enclosed, 'enclosed').catch((error) => {
            throw new ToolProblem(error instanceof Error ? error.message : '请核对选区和底色。');
          });
          const affectedLayers = layers.map(l => l.id);
          const layer = affectedLayers[0];
          const previewId = offerPatch(api.taskId, layer, base, next, undefined, affectedLayers);
          show?.(sample, '夹缝去底色');
          return {
            text: { take: version, layer, affectedLayers, layers, protectedPixelsByGap: covered, previewId, applied: false },
            sample,
            preview: 'Removes matching background and its generated edge copies. Protected overlaps can retain visible colour. Check each gap at rest and in motion against both backgrounds. Describe visible residue accurately. If the result improves, use keep_patch with id, previewId and affectedLayers exactly as returned.',
          };
        }
        if (!id || !area || !keep || !remove) throw new ToolProblem('请指定一个图层、区域和两处取样。');
        const [x, y, w, h] = area;
        const { next, sample, count } = await previewSpill(base, source, id, {
          area: { x, y, w, h },
          keep: [keep[0], keep[1]],
          remove: [remove[0], remove[1]],
        }).catch((error) => {
          throw new ToolProblem(error instanceof Error ? error.message : '请重选边缘和底色。');
        });
        const previewId = offerPatch(api.taskId, id, base, next);
        show?.(sample, '去底色对照');
        return {
          text: {
            take: version,
            layer: id,
            previewId,
            applied: false,
            area,
            keep,
            remove,
            pixels: count,
            columns: ['dark current', 'dark proposed', 'light current', 'light proposed'],
          },
          sample,
          preview:
            previewId === undefined
              ? 'No steps left to accept and recheck. The existing take is unchanged.'
              : 'Use keep_patch with this layer and previewId next only if both backgrounds improve without lost strands or glints. Otherwise discard this cut.',
        };
      }),
  });
  const refineEdges = defineTool({
    name: 'refine_edges',
    description:
      'Compare possible edge halos on dark and light backgrounds. Select IDs from fringe (ID, affected pixels). For a common halo around the whole silhouette, preview the affected layers together. For local requests select only the relevant parts. Each detail shows both backgrounds. Apply the exact list in preview order only if the result preserves legitimate bright strokes. Otherwise keep the original or preview a narrower selection.',
    parameters: obj({
      action: oneOf(['preview', 'apply']),
      layers: arr(id, { minItems: 1, maxItems: edgeLayerLimit }),
      reason,
    }),
    execute: ({ action, layers, reason }, api) =>
      act(api.taskId, reason, async () => {
        const work = await current();
        if (action === 'preview') {
          edgeReview = undefined;
          job.edgeReview = 'available';
          const { sample, next } = await previewFringe(work, source, layers);
          edgeReview = { work, layers: [...layers], adjusted: next };
          job.edgeReview = 'previewed';
          show?.(sample, '亮边对照');
          return {
            text: {
              take: job.current.candidate!.number,
              layers,
              columns: ['dark original', 'dark candidate', 'light original', 'light candidate'],
            },
            sample,
          };
        }
        if (
          !edgeReview ||
          edgeReview.work !== work ||
          edgeReview.layers.length !== layers.length ||
          layers.some((id, i) => id !== edgeReview!.layers[i])
        )
          throw new ToolProblem(
            'Preview this exact selection on the current take before applying any edge edits.',
          );
        const next = edgeReview.adjusted;
        edgeReview = undefined;
        job.edgeReview = undefined;
        return save(next);
      }),
  });
  const restore = defineTool({
    name: 'restore_hidden',
    replay: 'safe',
    description:
      'One paid masked drawing. Reconstruct an underlying surface beneath named foreground layers when a turn reveals smears or missing detail. Supply the single base layer and only its actual front occluders. Can repaint only hidden opaque overlap inside the base. Not for gaps outside its extent, bad binding, loose edges or visible brushwork. Inspect the returned turn before proceeding.',
    parameters: obj({
      base: id,
      covers: arr(id, { minItems: 1, maxItems: 12 }),
      instruction: str({
        minLength: 10,
        maxLength: 640,
        description:
          'Use 10 to 640 characters. Name the underlying material to continue and the foreground shapes to remove. Keep the directions brief.',
      }),
      reason,
    }),
    execute: ({ base, covers, instruction, reason }, api) =>
      act(api.taskId, reason, async () => {
        if (job.current.steps.some((s) => s.task === api.taskId)) return summary('all');
        const draft = await current();
        const ids = new Set(covers);
        if (ids.size !== covers.length || ids.has(base))
          throw new ToolProblem('Choose distinct front layers and one different underlying layer.');
        const order = draft.figure.structure.order;
        if (order.indexOf(base) < 0 || covers.some((c) => order.indexOf(c) <= order.indexOf(base)))
          throw new ToolProblem('Use IDs of layers in front of this surface.');
        const paid = await draw(
          job,
          api.taskId,
          source,
          drawingChoice('restore_hidden'),
          { base, covers, instruction },
          signal,
          () => progress('正在补画遮挡处… ' + reason),
        );
        const result = await completeDrawing(job, source, paid, reason);
        if (!result)
          throw new ToolProblem(
            'The masked edit was unusable. The prior candidate remains unchanged. Check the other parts.',
          );
        take = result;
        return summary('first');
      }),
  });
  const fill = defineTool({
    name: 'complete_underlap',
    description:
      'Local fill using adjacent paint on the same layer. Before cutting facial features, supply the face base and ONE verified foreground ID to extend missing skin behind an obscured eye. Never paint an eye there. After assembly, supply one base and exactly its covers from repairableGaps for an interior gap. Use patch_layer behind for a visible outer edge.',
    parameters: obj({ base: id, covers: arr(id, { minItems: 1, maxItems: 64 }), reason }),
    execute: ({ base, covers, reason }, api) =>
      act(api.taskId, reason, async () => {
        const work = await current();
        const r = job.current;
        if (r.needsFace) {
          if (
            covers.length !== 1 ||
            !job.matchesEyeCover({ layer: covers[0] }) ||
            r.painting ||
            r.opening ||
            r.undoable ||
            !r.candidate?.fitted
          )
            throw new ToolProblem('请在眼口拆分前选择脸部和挡住眼睛的一层前景。');
          let change;
          try {
            change = await coverBase(work, base, covers[0]);
          } catch (error) {
            throw new ToolProblem(
              error instanceof Error ? error.message : '未找到可在遮挡下补齐的脸部底色。',
            );
          }
          const next = await revise(work, [change]);
          await job.checkpoint(next, true, { needsFace: true, originalEyes: r.originalEyes, undoable: true });
          take = next;
          return { ...(await portrait()), step: '在遮挡物下延伸脸部底色，等待眼口定位' };
        }
        const change = await completeUnderlap(work.figure, base, covers);
        return save(await revise(work, [change]));
      }),
  });
  const undoEdit = defineTool({
    name: 'undo_edit',
    description:
      'Undo just your latest edit if the rendered result is worse. Use the exact undoableTake number supplied by Studio. Does not undo the artist’s edits, refund a drawing, or start another drawing. Check the restored take again.',
    parameters: obj({ take: int({ minimum: 1 }), reason }),
    execute: ({ take: expected, reason }, api) =>
      act(api.taskId, reason, async () => {
        const { candidate, undoable, painting } = job.current;
        if (!undoable || !candidate || candidate.number !== expected || painting || job.current.opening)
          throw new ToolProblem('This take is not available for undo. Inspect the latest saved result.');
        const work = await current();
        if (!work.doc.past.length) throw new ToolProblem('No reversible edit on this take.');
        const next = await prepare({ ...work, doc: edit(work.doc, 'undo') });
        const { needsFace, originalEyes } = job.current;
        await job.checkpoint(next, candidate.fitted, { needsFace, originalEyes });
        take = next;
        if (needsFace) return portrait();
        return summary('first');
      }),
  });
  const finish = defineTool({
    name: 'finish_take',
    description:
      'End this round after viewing the delivered animation. Use ready when it serves the artist’s current purpose, including with minor imperfections. Choose review for broken or unusable work, missing key requirements or evidence, or an author decision. Acceptance is separate.',
    parameters: obj({
      verdict: oneOf(['ready', 'review']),
      summary: str({
        minLength: 1,
        maxLength: 480,
        description:
          'Write a short Chinese note to the artist. Point out one change they can see, then the most relevant limitation or decision. Aim for 70 Chinese characters. Do not list the brief, controls or every part you preserved. State any important unresolved issue plainly.',
      }),
    }),
    execute: ({ verdict, summary: report }, api) =>
      act(api.taskId, '检查可编辑工程和独立动画', async () => {
        const { candidate, checked } = job.current;
        if (
          verdict === 'ready' &&
          job.current.calls < job.current.maxCalls &&
          !(lastCheck?.digest === candidate?.digest && lastCheck?.blockers.length)
        ) {
          if (!candidate?.fitted)
            throw new ToolProblem(
              'Visible ink has not been extracted. Try fit_source, or return review with the blocker.',
            );
          if (job.unbound.length)
            throw new ToolProblem(
              'Use adjust_parts to assign roles to ' +
                job.unbound.join(', ') +
                ' first. If impossible choose review.',
            );
          if (checked !== candidate.number)
            throw new ToolProblem('Use check_face on this version before choosing ready.');
        }
        const reopened = requireDraft(await job.draft());
        const checks = takeChecks(reopened, job.reference(reopened, source), !!candidate?.fitted);
        if (lastCheck && lastCheck.digest === candidate?.digest) checks.blockers.push(...lastCheck.blockers);
        const status = await job.finish(verdict, report, checks);
        return { text: { status, take: candidate!.number }, done: true };
      }),
  });
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: 'artwork',
      tools: [
        divide,
        keepLayers,
        inspectCut,
        assign,
        create,
        align,
        inspectFace,
        gaze,
        recut,
        recutMouth,
        drawEyes,
        extract,
        inspect,
        checkFace,
        pose,
        adjust,
        split,
        paint,
        trail,
        backdrop,
        prop,
        recover,
        keep,
        hold,
        flexible,
        breeze,
        spill,
        shadow,
        refineEdges,
        undoEdit,
        restore,
        fill,
        finish,
      ].filter(({ name }) => !drawingTools.has(name) || authorized(name)),
    }),
  );
  return registry;
}
