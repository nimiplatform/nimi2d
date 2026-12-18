import {
  createRegistry,
  defineExtension,
  defineTool,
  type ToolExecutionResult,
} from '@earendil-works/pi-durable';
import { arr, bool, int, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { canvas, pixels, svgLayerBounds } from '../artwork';
import { edit, pack, unpack } from '../document';
import { type Active, buildRevision, prepare } from '../project';
import { makeRedraw, readRedraws } from '../redraw';
import { type Edit, type Layer, roles, type Role } from '../rig';
import { exportGLB } from '../stage';
import { completeUnderlap, inspectUnderlap } from './underlap';
import { compareReference, reviewFigure, type ExposedArea } from '../visibility';
import type { Choice } from '../illustrate';
import { completeDrawing, dimensions, draw, refit, requireDraft, stepsRemaining } from './artwork';
import { filmstrip, inspectLayers } from './frames';
import { recommendPlacement } from './registration';
import type { Production } from './record';

const id = str({ pattern: '^p[0-9]+$', description: 'Stable part ID in the current take.' });
const partRole = oneOf(Object.keys(roles) as Role[]);
const unit = num({ minimum: 0, maximum: 1 });
const signed = num({ minimum: -1, maximum: 1 });
const focus = oneOf(['all', 'face', 'chest']);
const reason = str({
  minLength: 1,
  maxLength: 160,
  description: 'Short concrete change or inspection in the author’s language.',
});
const playback = [0, 807, 890, 1460, 2220, 3200];

// Check the actual transition, hold, return and neutral frame. Sampling
// the same closed pose repeatedly cannot satisfy this observation.
export function faceTimes(hold: number) {
  return [0, 807, 890, 860 + hold + 45, 1460, 3200];
}

export function available(job: Production, name: string) {
  const r = job.current;
  if (r.candidate && r.maxCalls - r.calls === 1) return name === 'finish_take';
  if (name === 'draw_layers') return r.drawings < r.maxDrawings;
  if (name === 'fit_source') return !!r.guide && !r.candidate?.fitted;
  if (!r.candidate) return false;
  if (!r.candidate.fitted && r.guide) return name === 'view_motion' || name === 'finish_take';
  if (job.unbound.length) return name === 'adjust_parts' || name === 'view_motion' || name === 'finish_take';
  if (name === 'check_face') return r.checked !== r.candidate.number;
  return true;
}

class ToolProblem extends Error {}

export function plots(figure: Active['figure']) {
  const parts = inspectLayers(figure);
  const unbound = parts.filter((p) => p.role === 'fixed').map((p) => [p.id, p.name]);
  return {
    canvas: [figure.page.w, figure.page.h],
    unbound,
    order: 'back to front: id, name, binding, x,y,width,height',
    parts: parts.map((p) => [p.id, p.name, p.role, ...p.bounds]),
    motion: figure.structure.motion,
  };
}

export function issues(work: Active, source: HTMLCanvasElement, fitted: boolean, exposed?: ExposedArea[]) {
  const findings = [
    ...work.figure.issues,
    ...(work.doc.referenceReview ?? []),
    ...reviewFigure(work.figure, exposed),
    ...compareReference(work.figure, source),
  ];
  if (!fitted) findings.push('分层稿尚未对齐原画，当前仅保留分层候选。');
  if (work.figure.missedMasks.size) findings.push('调色没有命中目标，请检查材质。');
  return [...new Set(findings)];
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

export async function revise(work: Active, edits: Edit[]) {
  let doc = work.doc;
  for (const action of edits) doc = edit(doc, action);
  const textures = edits.some((a) => a.kind === 'redraw')
    ? await readRedraws(work.original.page, doc.past)
    : work.textures;
  const figure = buildRevision(work.original, doc.past, textures);
  return { ...work, doc, figure, textures, page: figure.page };
}

// Edits land on the candidate's own texture. The local artwork and shared
// gradient definitions stay intact. Reuse the editor's normal rebind path.
async function patch(
  work: Active,
  target: Layer,
  path: string,
  fill: string,
  mode: 'erase' | 'over' | 'behind',
) {
  const { w, h } = work.page;
  const surface = canvas(w, h);
  const context = surface.getContext('2d')!;
  context.drawImage(target.texture, target.x, target.y, target.w, target.h);
  const stroke = new Path2D(path);
  context.globalCompositeOperation =
    mode === 'erase' ? 'destination-out' : mode === 'behind' ? 'destination-over' : 'source-over';
  context.fillStyle = fill;
  context.fill(stroke);
  const box = svgLayerBounds(pixels(surface), 1);
  if (!box) throw new ToolProblem('这次修补会清空该图层。');
  const texture = canvas(box.w, box.h);
  texture.getContext('2d')!.drawImage(surface, -box.x, -box.y);
  const settings = work.figure.structure.bindings.get(target.id)!;
  const painted = await makeRedraw({ ...target, ...box, texture }, target, settings, true, true);
  return revise(work, [painted]);
}

export function productionTools(
  job: Production,
  source: HTMLCanvasElement,
  illustrator: Choice,
  signal: AbortSignal,
  progress: (s: string) => void,
  pause: () => boolean,
  show?: (bytes: Uint8Array<ArrayBuffer>) => void,
) {
  let take: Active | undefined;
  const current = async () => requireDraft((take ??= await job.draft()));
  const summary = async (view: 'all' | 'face' | 'chest', times = playback, layers?: string[]) => {
    const work = await current();
    const { candidate } = job.current;
    const sample = await filmstrip(work.figure, view, times, layers);
    show?.(sample);
    const placement = !candidate?.fitted ? recommendPlacement(source, work.figure) : undefined;
    const exposed: ExposedArea[] = [];
    const checks = issues(work, source, !!candidate?.fitted, exposed);
    const gaps = inspectUnderlap(work.figure);
    return {
      text: {
        take: candidate!.number,
        fitted: candidate!.fitted,
        ...plots(work.figure),
        checks,
        exposed,
        repairableGaps: gaps,
        suggestedPlacement: placement,
        focus: view,
        times,
        layers,
      },
      sample,
    };
  };
  const save = async (work: Active, fitted = job.current.candidate!.fitted) => {
    await job.checkpoint(work, fitted);
    take = work;
    return summary('all');
  };
  type Result = { text: object; sample?: Uint8Array; done?: boolean };
  async function act(task: number, label: string, fn: () => Promise<Result>): Promise<ToolExecutionResult> {
    signal.throwIfAborted();
    progress(label);
    let result: Result;
    try {
      result = await fn();
    } catch (error) {
      signal.throwIfAborted();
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
        error instanceof ToolProblem
          ? error.message
          : 'This edit could not be applied. Inspect the latest saved take. Try a different operation or return review.';
      if (!job.current.steps.some((s) => s.task === task))
        await job.update({
          steps: [
            ...job.current.steps,
            { task, label: ('未完成 · ' + label).slice(0, 180), time: Date.now() },
          ],
        });
      return {
        isError: true,
        output: [{ type: 'text', text: JSON.stringify({ message, ...stepsRemaining(job) }) }],
        control: { terminate: pause() },
      };
    }
    if (!job.current.steps.some((s) => s.task === task))
      await job.update({ steps: [...job.current.steps, { task, label, time: Date.now() }] });
    const r = job.current,
      faceReviewed = r.checked !== undefined && r.checked === r.candidate?.number;
    const status = {
      ...stepsRemaining(job),
      faceReviewed,
      next:
        r.maxCalls - r.calls === 1
          ? 'finish_take now.'
          : !r.candidate?.fitted
            ? 'The visible ink has not been extracted. Correct the guide or request review.'
            : job.unbound.length
              ? 'Assign real roles using adjust_parts for these unbound IDs first: ' + job.unbound.join(',')
              : !faceReviewed
                ? 'Check the author request, make necessary edits then call check_face.'
                : 'You have inspected this face. Finish if sound. Never repeat an unchanged inspection.',
    };
    return {
      output: [
        { type: 'text', text: JSON.stringify({ ...result.text, ...status }) },
        ...(result.sample ? [image(result.sample)] : []),
      ],
      control: { terminate: !!result.done || pause() },
    };
  }

  const create = defineTool({
    name: 'draw_layers',
    replay: 'safe',
    description:
      'Ask the approved drawing model to trace the original and complete occluded parts. Costs one drawing. Returns an editable candidate, rendered motion sheet and checks. Replaces the draft with a new take. Use again only if local corrections cannot fix it.',
    parameters: obj({
      plan: str({
        minLength: 16,
        maxLength: 3200,
        description:
          'Picture-specific crop, proportions, landmarks and occlusion plan, requested independent parts, source colours and corrections to the last drawing. Use actual source coordinates.',
      }),
      reason,
    }),
    execute: ({ plan, reason }, api) =>
      act(api.taskId, reason, async () => {
        if (job.current.steps.some((s) => s.task === api.taskId)) return summary('all');
        const drawing = await draw(job, api.taskId, source, illustrator, plan, signal, progress);
        take = await completeDrawing(job, source, drawing, reason);
        if (!take)
          throw new ToolProblem(
            'The drawing could not be imported as layered artwork. Request a simpler valid static SVG or stop for review.',
          );
        return summary('all');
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
        return save(restored, fitted);
      }),
  });
  const inspect = defineTool({
    name: 'view_motion',
    replay: 'safe',
    description:
      'Inspect actual animated pixels at 3 to 6 times in ms. Use face for eyelids, mouth and gaze, chest for cuffs or seams, all for body motion. Omit layers for the whole composite, or isolate IDs without changing their full-rig motion.',
    parameters: obj({
      focus,
      times: arr(int({ minimum: 0, maximum: 3200 }), { minItems: 3, maxItems: 6 }),
      layers: opt(arr(id, { minItems: 1, maxItems: 64 })),
      reason,
    }),
    execute: ({ focus, times, layers, reason }, api) =>
      act(api.taskId, reason, async () => {
        const result = await summary(focus, times, layers);
        return result;
      }),
  });
  const checkFace = defineTool({
    name: 'check_face',
    replay: 'safe',
    description:
      'Review the complete latest facial performance: open, half closed, fully closed and talking, reopening, head turn and exact return. Required before approving a take. Use once after the last edit.',
    parameters: obj({ reason }),
    execute: ({ reason }, api) =>
      act(api.taskId, reason, async () => {
        const work = await current();
        const result = await summary('face', faceTimes(work.figure.structure.motion.blinkMs));
        await job.update({ checked: job.current.candidate!.number });
        return result;
      }),
  });
  const pose = defineTool({
    name: 'direct_motion',
    description:
      'Change only the listed animation controls. Preserve the original intent and unrequested timing. The result shows the complete new clip.',
    parameters: obj({
      turn: opt(signed),
      gaze: opt(signed),
      blink: opt(unit),
      mouth: opt(unit),
      blinkMs: opt(int({ minimum: 40, maximum: 420 })),
      arm: opt(unit),
      leftInward: opt(unit),
      rightInward: opt(unit),
      drag: opt(unit),
      reduceLipOverlap: opt(bool()),
      leftCorrection: opt(signed),
      reason,
    }),
    execute: ({ reason, ...patch }, api) =>
      act(api.taskId, reason, async () => {
        if (!Object.keys(patch).length) throw new ToolProblem('未指定要调整的动作。');
        const w = await current();
        const motion = { ...w.figure.structure.motion, ...patch };
        if (JSON.stringify(motion) === JSON.stringify(w.figure.structure.motion))
          throw new ToolProblem('These controls already have these values. Use check_face or finish_take.');
        return save(await revise(w, [{ kind: 'motion', motion }]));
      }),
  });
  const adjust = defineTool({
    name: 'adjust_parts',
    description:
      'Edit named layer uses. Move or resize artwork, change binding or movement gain, repair draw order or darken one layer. x,y are offsets in pixels. widthScale is the local sleeve rebind control. Use only the necessary fields.',
    parameters: obj({
      changes: arr(
        obj({
          id,
          role: opt(partRole),
          x: opt(num()),
          y: opt(num()),
          scaleX: opt(num({ minimum: 0.25, maximum: 3 })),
          scaleY: opt(num({ minimum: 0.25, maximum: 3 })),
          gain: opt(num({ minimum: 0, maximum: 1.5 })),
          widthScale: opt(num({ minimum: 0.7, maximum: 1.5 })),
          inFrontOf: opt(id),
          shade: opt(num({ minimum: 0.15, maximum: 1.5 })),
        }),
        { minItems: 1, maxItems: 12 },
      ),
      reason,
    }),
    execute: ({ changes, reason }, api) =>
      act(api.taskId, reason, async () => {
        const w = await current(),
          edits: Edit[] = [];
        const ids = new Set<string>();
        for (const c of changes) {
          const layer = part(w, c.id);
          if (ids.has(c.id)) throw new ToolProblem('请合并同一部件的改动。');
          ids.add(c.id);
          const settings = { ...w.figure.structure.bindings.get(c.id)! };
          if (c.role) settings.role = c.role;
          if (c.gain !== undefined) settings.gain = c.gain;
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
          } else if (c.role || c.gain !== undefined || c.widthScale !== undefined)
            edits.push({ kind: 'bind', layer: c.id, settings });
          if (c.inFrontOf) edits.push({ kind: 'stack', layer: c.id, inFrontOf: c.inFrontOf });
          if (c.shade) edits.push({ kind: 'shade', stain: { layers: [c.id], shade: c.shade } });
        }
        if (!edits.length) throw new ToolProblem('没有指定部件改动。');
        return save(await revise(w, edits));
      }),
  });
  const paint = defineTool({
    name: 'patch_layer',
    description:
      'Locally fill a closed SVG path in document pixels on one layer. Use behind to complete missing skin or fabric, over to cover stray ink and erase to trim a contour. Recomputes just that part’s mesh.',
    parameters: obj({
      id,
      path: str({ pattern: '^[Mm][0-9EeMmLlHhVvCcSsQqTtAaZz., +\\-]+$', maxLength: 3000 }),
      color: str({ pattern: '^#[a-fA-F0-9]{6}$' }),
      mode: oneOf(['behind', 'over', 'erase']),
      reason,
    }),
    execute: ({ id, path, color, mode, reason }, api) =>
      act(api.taskId, reason, async () =>
        save(await patch(await current(), part(await current(), id), path, color, mode)),
      ),
  });
  const fill = defineTool({
    name: 'complete_underlap',
    description:
      'Repaint an actual interior gap from the repairableGaps report. Supply one base and exactly the reported cover IDs. Extends adjacent paint from the same layer under moving parts without changing existing ink. For a gap open to the outer edge use patch_layer behind, not this tool.',
    parameters: obj({ base: id, covers: arr(id, { minItems: 1, maxItems: 64 }), reason }),
    execute: ({ base, covers, reason }, api) =>
      act(api.taskId, reason, async () => {
        const work = await current();
        const change = await completeUnderlap(work.figure, base, covers);
        return save(await revise(work, [change]));
      }),
  });
  const finish = defineTool({
    name: 'finish_take',
    description:
      'End this attempt. Report visible results and remaining problems in the artist’s language. Use ready only after examining the complete take and the matching face frames including rest and 890 ms. Otherwise use review. Only the author can adopt a work.',
    parameters: obj({ verdict: oneOf(['ready', 'review']), summary: str({ minLength: 1, maxLength: 480 }) }),
    execute: ({ verdict, summary: report }, api) =>
      act(api.taskId, '检查可编辑工程和独立动画', async () => {
        const w = await current();
        const { candidate, checked } = job.current;
        if (verdict === 'ready' && job.current.calls < job.current.maxCalls) {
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
        const reopened = await prepare(await unpack(pack(w)));
        const findings = issues(reopened, source, !!candidate?.fitted);
        if (checked !== candidate!.number) findings.push('本版尚未完整检查睁眼、闭眼和回正。');
        if (!reopened.figure.issues.length) await exportGLB(reopened.figure);
        const status = verdict === 'ready' && !findings.length ? 'ready' : 'review';
        const result = findings.length
          ? '需要检查 · ' + findings.join('。')
          : status === 'review'
            ? '需要检查 · ' + report
            : report;
        await job.update({ status, result: result.slice(0, 1200) });
        return { text: { status }, done: true };
      }),
  });
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: 'artwork',
      tools: [create, align, inspect, checkFace, pose, adjust, paint, fill, finish],
    }),
  );
  return registry;
}
