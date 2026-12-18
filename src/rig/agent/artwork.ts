import { canvas, parseSVG } from '../artwork';
import { start } from '../document';
import * as drawing from '../illustrate';
import { matchArtwork, prepare, type Active } from '../project';
import type { Production } from './record';
import { maskBrief, readMap, numberedMap, type Plan } from './partition';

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

export function dimensions(source: Pick<HTMLCanvasElement, 'width' | 'height'>) {
  const scale = Math.min(1, 1536 / Math.max(source.width, source.height));
  return { w: Math.round(source.width * scale), h: Math.round(source.height * scale) };
}

export function pngPreview(source: HTMLCanvasElement) {
  const scale = Math.min(1, 896 / Math.max(source.width, source.height));
  const preview = canvas(Math.round(source.width * scale), Math.round(source.height * scale));
  const ctx = preview.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, preview.width, preview.height);
  return {
    type: 'image' as const,
    mimeType: 'image/png',
    data: preview.toDataURL('image/png').split(',')[1],
  };
}

// Direct submission, a recovered job and an explicit stop must all close
// only their own request. Keep the last draft and the charged attempt count.
export async function settleDrawingFailure(job: Production, requestId: string, error: unknown) {
  const pending = job.current.painting;
  if (!pending || pending.request !== requestId || !(error instanceof drawing.ArtworkIssue) || !error.terminal)
    return false;
  const format = pending.map ? 'png' : 'svg';
  const label = error.invalidOutput
    ? (pending.map ? '绘图服务未返回有效分区图' : '绘图服务未返回有效分层稿')
    : error.message;
  await job.update({
    painting: undefined,
    ...(error.invalidOutput ? { failedDrawing: format } : { status: 'paused', result: label }),
    steps: [...job.current.steps, { task: pending.task, label, time: Date.now() }],
  });
  job.halted = '';
  return true;
}

export async function draw(
  job: Production,
  task: number,
  source: HTMLCanvasElement,
  choice: drawing.Choice,
  plan: string | Plan,
  signal: AbortSignal,
  progress: (status: string) => void,
) {
  const { scope, current } = job;
  const { w, h } = dimensions(source);
  const pending = current.painting;
  if (pending && task !== pending.task) throw new Error('上一份分层仍待核对。请先找回原请求。');
  const map = pending ? pending.map : typeof plan === 'string' ? undefined : plan;
  const format = map ? 'png' : 'svg';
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
      const result = await drawing.submit(
        scope,
        choice,
        await job.source(),
        typeof plan === 'string' ? drawingBrief(w, h, plan, current.intent) : maskBrief(plan),
        signal,
        (r) =>
          job.update({
            painting: { task, request: r.id, ...(map ? { map } : {}) },
            drawings: current.drawings + 1,
          }),
        format,
        { w, h },
      );
      id = result.request.id;
      bytes = await drawing.result(scope, result.job, signal, progress, format);
    }
  } catch (err) {
    if (id) await settleDrawingFailure(job, id, err);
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
  let take;
  try {
    if (parts) {
      await readMap(source, receipt.bytes);
      await job.update({
        painting: undefined,
        partition: receipt.id,
        failedDrawing: undefined,
        steps: steps(label),
      });
      return;
    }
    take = await assemble(receipt.bytes, source, job.current.name);
  } catch {
    if (job.halted) throw new Error(job.halted);
    await job.update({
      painting: undefined,
      failedDrawing: parts ? 'png' : 'svg',
      steps: steps(parts ? '分区图无法对应原画' : '分层稿无法导入'),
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

export async function mapBytes(job: Production) {
  const id = job.current.partition;
  if (!id) throw new Error('还没有可用的分区图。');
  const saved = await drawing.recover(job.scope, drawing.requestPath(id, 'png'), 'png');
  if (!saved.bytes) throw new Error('分区图未保存在本机。');
  return saved.bytes;
}

export async function regionView(job: Production, source: HTMLCanvasElement) {
  const { image, indices } = numberedMap(await readMap(source, await mapBytes(job)));
  return {
    reference: pngPreview(image),
    details: {
      task: 'Look at the last image. Use assign_regions once with EVERY numbered region. Use its actual number, not its position in the original plan. The background is already excluded. Identify the face and torso by comparing to the source.',
      foreground: indices,
    },
  };
}

export type Placement = { x: number; y: number; width: number; height: number };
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
