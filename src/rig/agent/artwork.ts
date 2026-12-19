import { canvas, decodeCanvas, encodePNG, parseSVG } from '../artwork';
import { start } from '../document';
import * as drawing from '../illustrate';
import { matchArtwork, prepare, revise, type Active } from '../project';
import { hiddenMask, applyHiddenPaint } from './hidden-paint';
import type { Production } from './record';
import { MapIssue, maskBrief, readMap, numberedMap, type Plan } from './partition';
import { sha256 } from '../../glb';
import { dimensions, recommendPlacement, type Placement } from './registration';
import { mapReview } from './map-review';
import { eyeInputs, openView } from './eye-art';
import { SelectionProblem, type ClosedEyeMarks } from './portrait';

// Preserve the source composition. The director, not a fixed character
// template, specifies the parts, pose, overlaps and visual landmarks.
export function drawingBrief(width: number, height: number, plan: string, intent: string) {
  return `Make a layered SVG tracing THIS reference image, preserving the exact crop, proportions, pose, silhouette, colours and framing. Use viewBox="0 0 ${width} ${height}" and a transparent background. Do not center, mirror, stretch, change the outfit or invent off-canvas limbs.
The director's plan for this picture:
${plan}
Artist's intent: ${intent}
Follow the source for visible details. Complete occluded paint underneath joints, the jaw, bangs, eyes and lips. Keep each independently moving part in a separate g with its own unique short id. Draw back-to-front. Use semantic IDs for the parts actually present, e.g. back_hair, body, collar, skirt, sleeve_L, arm_L, leg_R, face_base, nose, ear_L, brow_L, hair_bangs. Suffix L is the character's own left. A garment, its decorations and its skin underlay must not be a single flattened shape.
The face_base must be intact skin, without baked eyes or lips. Give each visible eye separate eye_L_sclera, eye_L_iris, eye_L_highlight and eye_L_lashes groups (use R on the other eye), with room for iris movement. Include mouth_closed. Use opacity="0" on the separately painted, aligned alternate closed lid groups eye_L_closed, eye_R_closed and open mouth group mouth_open. Preserve foreground occlusions.
Only return an SVG. Use path/rect/circle/ellipse/polygon and local defs with gradients or clipPath. Use presentation attributes. No text, scripts, style, use, embedded images or URLs. Draw visible marks under named groups. No decorative background or guide marks.`;
}

function scaledCopy(source: HTMLCanvasElement, scale: number) {
  const preview = canvas(
    Math.max(1, Math.round(source.width * scale)),
    Math.max(1, Math.round(source.height * scale)),
  );
  const ctx = preview.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, preview.width, preview.height);
  return preview;
}

export function pngPreview(source: HTMLCanvasElement) {
  const preview = scaledCopy(source, Math.min(1, 896 / Math.max(source.width, source.height)));
  return {
    type: 'image' as const,
    mimeType: 'image/png',
    data: preview.toDataURL('image/png').split(',')[1],
  };
}

// Direct submission, a recovered job and an explicit stop must all close
// only their own request. Keep the last draft and the charged attempt count.
export async function settleDrawingFailure(
  job: Production,
  requestId: string,
  error: unknown,
  canReplan = false,
) {
  const pending = job.current.painting;
  if (
    !pending ||
    pending.request !== requestId ||
    !(error instanceof drawing.ArtworkIssue) ||
    !error.terminal
  )
    return false;
  const format = pending.patch || pending.opening ? 'patch' : pending.map ? 'png' : 'svg';
  const label = error.invalidOutput
    ? pending.patch || pending.opening
      ? '绘图服务未返回有效补画'
      : pending.map
        ? '绘图服务未返回有效分区图'
        : '绘图服务未返回有效分层稿'
    : error.message;
  const tooLarge = pending.map && error.inputLimit;
  const nextPlan = tooLarge && canReplan && !job.current.smallMap;
  // Return the confirmed rejection to the assistant as an observation.
  // Only a fresh decision may spend another drawing, never a lookup.
  await job.update({
    painting: undefined,
    ...(tooLarge
      ? job.current.smallMap
        ? { failedDrawing: 'png' as const }
        : { smallMap: true as const }
      : {}),
    ...(error.invalidOutput
      ? { failedDrawing: format }
      : nextPlan
        ? {}
        : { status: 'paused', result: label }),
    steps: [...job.current.steps, { task: pending.task, label, time: Date.now() }],
  });
  job.halted = '';
  return true;
}

export type PaintPlan = { base: string; covers: string[]; instruction: string };
export type EyePlan = { eyes: ClosedEyeMarks };

// After the drawing decision, a new plate needs assignment and a face
// cut, an opening needs the cut, and all edits need inspection and finish.
export const afterDrawing = { png: 4, eyes: 3, svg: 2, patch: 2 };

function fitCanvas(input: HTMLCanvasElement, w: number, h: number, mask = false) {
  if (input.width === w && input.height === h) return input;
  if (Math.abs(input.width * h - input.height * w) > Math.max(w, h))
    throw new Error('补画改变了画幅，未写入候选。');
  const target = canvas(w, h),
    ctx = target.getContext('2d')!;
  ctx.imageSmoothingEnabled = !mask;
  ctx.drawImage(input, 0, 0, w, h);
  return target;
}

export async function draw(
  job: Production,
  task: number,
  source: HTMLCanvasElement,
  choice: drawing.Choice,
  plan: string | Plan | PaintPlan | EyePlan,
  signal: AbortSignal,
  progress: (status: string) => void,
) {
  const { scope, current } = job;
  const { w, h } = dimensions(source);
  const pending = current.painting;
  if (pending && task !== pending.task) throw new Error('上一份分层仍待核对。请先找回原请求。');
  const map = pending ? pending.map : Array.isArray(plan) ? plan : undefined;
  const taskPlan = !pending && typeof plan === 'object' && !Array.isArray(plan) ? plan : undefined;
  if (current.eyesOnly && !(pending ? pending.opening : taskPlan && 'eyes' in taskPlan))
    throw new Error('这次只允许补画睁眼。');
  const format = taskPlan || pending?.patch || pending?.opening ? 'patch' : map ? 'png' : 'svg';
  let id: string | undefined, bytes: Uint8Array<ArrayBuffer>;
  try {
    if (pending) {
      id = pending.request;
      const saved = await drawing.recover(scope, drawing.requestPath(id, format), format).catch(() => {
        throw new Error('原绘图请求暂时不可查询。请核对服务状态与用量，未重新绘图。');
      });
      bytes = saved.bytes ?? (await drawing.result(scope, saved.job!, signal, progress, format));
    } else {
      if (current.drawings >= current.maxDrawings)
        throw new Error('已用完本次绘图次数。请使用现有分层修正，或交给作者检查。');
      if (current.maxCalls - current.calls < afterDrawing[taskPlan && 'eyes' in taskPlan ? 'eyes' : format])
        throw new Error('剩余步骤不足以复核这次绘图，未提交新请求。');
      let mask: Blob | undefined;
      let instruction: string;
      let portrait: Blob | undefined;
      let opening: NonNullable<Production['current']['painting']>['opening'];
      let patch: NonNullable<Production['current']['painting']>['patch'];
      if (taskPlan && 'eyes' in taskPlan) {
        const cover = taskPlan.eyes.covered;
        if (!job.matchesEyeCover(cover)) throw new SelectionProblem('单眼补画需要确认侧脸轮廓或遮挡图层。');
        if (
          !current.needsFace ||
          (!cover && !current.eyesOnly && current.originalEyes !== 'closed') ||
          !current.candidate?.fitted ||
          current.opening ||
          current.restoreOnly ||
          !choice.mask ||
          current.failedDrawing === 'patch'
        )
          throw new Error('当前工程不能补画睁眼。');
        const eyes = taskPlan.eyes;
        const prepared = await eyeInputs(requireDraft(await job.draft()), source, eyes);
        portrait = prepared.portrait;
        mask = prepared.selection;
        opening = { eyes, target: current.candidate.digest };
        instruction =
          (cover
            ? 'Open only the visible closed eye inside the single white selection. Keep the far eye hidden. Preserve the profile and any foreground exactly. '
            : 'Paint the same character naturally opening both eyes inside the two white selections. ') +
          'Keep the corners, head angle, expression, perspective, lighting and brushwork. Fit a complete upper lash line, iris, pupil and visible whites within each white selection. Respect the nose and face outline. Preserve skin at mask edges. Do not paint on the mask boundary or change eyebrows, lips or surrounding face. Keep the exact square framing. ' +
          'Use the artist’s brief only to guide the gaze and eye details in this single still: ' +
          current.intent;
      } else if (taskPlan) {
        const draft = requireDraft(await job.draft());
        if (!choice.mask || !current.candidate?.fitted || current.needsFace)
          throw new Error('当前图层或模型不支持局部补画。');
        const { base, covers } = taskPlan;
        const selected = fitCanvas(hiddenMask(draft, base, covers), source.width, source.height, true);
        mask = await encodePNG(selected);
        patch = { base, covers, target: current.candidate.digest };
        instruction =
          'Restore only the underlying surface inside the white selection. Remove the occluding parts there. Continue the strokes, material, lighting and contours of the surrounding painting at identical scale. Preserve everything outside the selection. ' +
          taskPlan.instruction;
      } else
        instruction = typeof plan === 'string' ? drawingBrief(w, h, plan, current.intent) : maskBrief(map!);
      const reduced = current.smallMap && map;
      if (reduced && choice.role !== 'reference')
        throw new Error('此模型要求原尺寸底图，不能用分区参考图副本。');
      const image = reduced ? await encodePNG(scaledCopy(source, 0.5)) : (portrait ?? (await job.source()));
      const result = await drawing.submit(
        scope,
        choice,
        image,
        instruction,
        signal,
        (r) =>
          job.update({
            painting: {
              task,
              request: r.id,
              ...(map ? { map } : {}),
              ...(patch ? { patch } : {}),
              ...(opening ? { opening } : {}),
            },
            drawings: current.drawings + 1,
          }),
        format === 'patch' ? 'png' : format,
        opening ? { w: 1024, h: 1024 } : mask ? { w: source.width, h: source.height } : { w, h },
        mask,
      );
      id = result.request.id;
      bytes = await drawing.result(scope, result.job, signal, progress, format);
    }
  } catch (err) {
    if (id) {
      const canReplan =
        !pending &&
        !signal.aborted &&
        !current.candidate &&
        !current.partition &&
        !current.waiting &&
        current.status === 'working' &&
        choice.role === 'reference' &&
        job.current.drawings < current.maxDrawings &&
        current.maxCalls - current.calls > afterDrawing.png;
      await settleDrawingFailure(job, id, err, canReplan);
    }
    throw err;
  }
  signal.throwIfAborted();
  await drawing.storeResult(scope, id, bytes, format);
  return { id, bytes };
}

// Hold the job ID through import and the durable draft checkpoint. A
// restart must look up those exact bytes rather than dispatch a new image.
export async function completeDrawing(
  job: Production,
  source: HTMLCanvasElement,
  receipt: { id: string; bytes: Uint8Array<ArrayBuffer> },
  label = '找回原分层稿',
) {
  const pending = job.current.painting;
  if (!pending || pending.request !== receipt.id) throw new Error('绘图请求与当前制作不符。');
  const steps = (label: string) => [...job.current.steps, { task: pending.task, label, time: Date.now() }];
  const parts = pending.map;
  const patch = pending.patch;
  const opening = pending.opening;
  const edit = patch ?? opening;
  if (edit && edit.target !== job.current.candidate?.digest)
    throw new Error('补画对应的候选已经改变，未覆盖新稿。');
  let take;
  try {
    if (opening) {
      const work = requireDraft(await job.draft());
      await openView(work, source, opening.eyes, receipt.bytes);
      await job.update({
        painting: undefined,
        opening: { ...opening, request: receipt.id, digest: await sha256(receipt.bytes) },
        failedDrawing: undefined,
        steps: steps(label),
      });
      return;
    }
    if (patch) {
      const work = requireDraft(await job.draft());
      const picture = await decodeCanvas(new Blob([receipt.bytes], { type: 'image/png' }));
      const layer = await applyHiddenPaint(
        work,
        patch.base,
        patch.covers,
        fitCanvas(picture, work.page.w, work.page.h),
      );
      const next = await revise(work, [layer]);
      await job.checkpoint(next, true, {
        undoable: true,
        painting: undefined,
        failedDrawing: undefined,
        steps: steps(label),
      });
      return next;
    }
    if (parts) {
      await readMap(source, receipt.bytes);
      await job.update({
        painting: undefined,
        partition: receipt.id,
        mapResult: { partition: receipt.id, digest: await sha256(receipt.bytes) },
        opening: undefined,
        failedDrawing: undefined,
        steps: steps(label),
      });
      return;
    }
    take = await assemble(receipt.bytes, source, job.current.name);
    // A simplified tracing must not displace an existing source cut.
    // Try local registration before returning to the original layers.
    if (!take.fitted && job.current.candidate?.fitted) {
      const placement = recommendPlacement(source, take.result.figure);
      if (placement)
        take = await assemble(positionGuide(receipt.bytes, source, placement), source, job.current.name);
      if (!take.fitted) {
        await job.update({
          painting: undefined,
          failedDrawing: 'svg',
          steps: steps('重绘稿没能对齐原画，保留已有分层。'),
        });
        return;
      }
    }
  } catch (error) {
    if (job.halted) throw new Error(job.halted);
    await job.update({
      painting: undefined,
      failedDrawing: edit ? 'patch' : parts ? 'png' : 'svg',
      steps: steps(
        edit
          ? '没有可合入的局部补画，保留上个候选。'
          : parts
            ? error instanceof MapIssue
              ? error.message
              : '分区图无法对应原画'
            : '分层稿无法导入',
      ),
    });
    return;
  }
  // The paid task and its result become visible in one CAS write.
  // Replay can only recover this request or use the committed take.
  await job.checkpoint(take.result, take.fitted, {
    painting: undefined,
    guide: receipt.id,
    partition: undefined,
    needsFace: false,
    failedDrawing: undefined,
    steps: steps(label),
  });
  return take.result;
}

export async function mapBytes(job: Production, id = job.current.partition) {
  if (!id) throw new Error('还没有可用的分区图。');
  const { mapResult, cut } = job.current;
  if (cut?.request === id) return drawing.savedDrawing(job.scope, 'png', id, cut.digest);
  if (mapResult?.partition !== id) throw new Error('分区图与当前制作不符。');
  return drawing.savedDrawing(job.scope, 'png', id, mapResult.digest);
}

// A new colour map has not replaced the fitted take until it is assigned.
export function savedLayers(job: Production) {
  const r = job.current;
  if (
    !r.partition ||
    r.mapResult?.partition !== r.partition ||
    r.partition === r.cut?.request ||
    !r.candidate?.fitted ||
    r.painting ||
    r.waiting ||
    r.opening ||
    r.editBase ||
    r.restoreOnly ||
    r.eyesOnly ||
    r.status !== 'working'
  )
    return;
  return { candidate: r.candidate, map: r.mapResult, source: r.source };
}

export async function layerChoice(job: Production) {
  const saved = savedLayers(job);
  if (!saved) return;
  const { candidate, map, source } = saved;
  // Bind the choice to both immutable results without exposing a paid request ID.
  const key = [source, map.partition, map.digest, candidate.digest].join('/');
  return { take: candidate.number, plate: (await sha256(new TextEncoder().encode(key))).slice(0, 16) };
}

export async function regionView(job: Production, source: HTMLCanvasElement) {
  const bytes = await mapBytes(job);
  const plate = await readMap(source, bytes);
  const { image, indices } = numberedMap(plate);
  const review = mapReview(plate);
  const { items, pixels, components } = plate.detached;
  const saved = job.current.maxCalls - job.current.calls >= 2 ? await layerChoice(job) : undefined;
  job.mapReview = review
    ? {
        id: job.current.partition!,
        digest: await sha256(bytes),
        crop: plate.crop,
        details: review.details,
        onlyDetached: !plate.crop && !review.options.length && !review.areas.length,
      }
    : undefined;
  return {
    reference: pngPreview(review?.board ?? image),
    details: {
      task: 'Compare to the source. Use actual printed numbers once, not positions in the plan. Exclude backdrop.' +
        (saved ? ' If this replacement misses essential ink, use_saved_layers with savedLayers to continue the fitted take.' : ''),
      savedLayers: saved,
      canvas: [source.width, source.height],
      comparison: review && {
        columns:
          'Top: numbered map and cut. Rows: original, cut, restore, optional restoreDetails. Look for lost eyebrows, pupils and linework. Choose the closest faithful option. Preserve real holes. For a smaller area, inspect_ink before assigning.',
        restore: review.options,
        restoreDetails: Array.from(review.details, ([region, p]) => ({
          region,
          extraPixels: p.pixels,
          xywh: p.bounds,
        })),
        possibleMissingInk: review.areas,
        detached: items.length
          ? {
              instructions:
                'Each D row shows original, actual cut, highlighted location. Every D number needs one explicit choice. Put its integer in detachedIds on the owner part, or create an independent part containing a single detachedIds entry and omit region. Use sceneIds only for incidental scenery outside the subject. Preserve ambiguous details on a separate layer. D numbers are separate from colour numbers. Do not request another drawing for these choices.',
              pixels,
              components,
              items,
            }
          : undefined,
        crop: plate.crop
          ? 'The automatic background cut disagrees with this outline. Check the FULL original for missing limbs, props and framing. Only set acceptCrop true if the cut preserves the complete subject with the selected recoveries.'
          : undefined,
      },
      foreground: indices,
    },
  };
}

export function positionGuide(bytes: Uint8Array, source: HTMLCanvasElement, box: Placement) {
  const { root, w, h } = parseSVG(new TextDecoder().decode(bytes));
  const bounds = root.getAttribute('viewBox')!.split(/[ ,]+/).map(Number);
  const size = dimensions(source);
  const group = root.ownerDocument.createElementNS(root.namespaceURI, 'g');
  group.setAttribute(
    'transform',
    `translate(${box.x} ${box.y}) scale(${box.width / w} ${box.height / h}) translate(${-bounds[0]} ${-bounds[1]})`,
  );
  for (const el of Array.from(root.children)) if (el.localName !== 'defs') group.append(el);
  root.append(group);
  root.setAttribute('viewBox', `0 0 ${size.w} ${size.h}`);
  return new TextEncoder().encode(new XMLSerializer().serializeToString(root));
}

export async function assemble(bytes: Uint8Array<ArrayBuffer>, source: HTMLCanvasElement, name: string) {
  const guide = await prepare(await start(bytes, name, 'svg', true));
  const { work, review } = await matchArtwork(guide, source);
  const result = work ?? guide;
  if (review.length) result.doc.referenceReview = review;
  return { result, fitted: !!work };
}

export async function refit(job: Production, source: HTMLCanvasElement, box: Placement) {
  const { guide, name } = job.current;
  if (!guide) throw new Error('请先制作分层。');
  const saved = await drawing.recover(job.scope, drawing.requestPath(guide));
  if (!saved.bytes) throw new Error('未从本机读取到该版分层稿。');
  return assemble(positionGuide(saved.bytes, source, box), source, name);
}

export function stepsRemaining(job: Production) {
  const { calls, maxCalls, drawings, maxDrawings } = job.current;
  return { decisionsRemaining: maxCalls - calls, drawingsRemaining: maxDrawings - drawings };
}

export function requireDraft(work: Active | undefined) {
  if (!work) throw new Error('还没有可编辑的候选。请先用原画生成图层。');
  return work;
}
