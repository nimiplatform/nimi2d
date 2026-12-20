import { z } from 'zod';
import { readPsd } from 'ag-psd';
import { planSchema } from './partition';
import { cutRecipe, type CutRecipe } from './repair-cut';
import type { referencePaint } from './reference-paint';
import { eyesSelection } from './portrait';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { Archive, encode } from '../../storage';
import { pack, playhead, unpack, withoutReview } from '../document';
import { savedDrawing, type Choice, type Format } from '../illustrate';
import { paintedEye, prepare, type Active } from '../project';
import { canHold } from '../grip-options';
import { hasBackdrop } from '../backdrop';
import { dialogue, operations, unbound, unseparatedFace } from '../rig';
import { authorIntent, changedLock, LockedCurve, lockedMotion, lockSnapshot, readyIssues } from './requirements';
import type { TakeChecks } from './assessment';
import type { Exposure } from './exposure';
import type { Cutout } from './openings';

const index = 'rig/production/index/';
const receiptPath = (id: string) => index + id + '.json';
const base = (id: string) => 'rig/production/' + id + '/';
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const mapResult = z.strictObject({ partition: z.uuid(), digest: z.hash('sha256') });
export type MapResult = z.infer<typeof mapResult>;
const eyePair = z.strictObject({ eyes: eyesSelection, target: digest });
const count = z.int().nonnegative();
const editBase = z.strictObject({
  project: z.uuid(),
  draftId: z.uuid().optional(),
  firstRequest: z.string().min(1).max(1600).optional(),
  firstResponse: z.string().min(1).max(1200).optional(),
  dialogue: dialogue.optional(),
  original: z.hash('sha256'),
  number: z.int().positive(),
  digest,
  stageReference: z.boolean(),
  ...playhead.shape,
});
const timing = z.strictObject({
  step: z.int().positive(),
  mode: z.enum(['stream', 'execute']),
  phase: z.enum(['completed', 'failed', 'aborted']),
  unavailableAction: z.literal(true).optional(),
  elapsedMs: count,
  firstMs: count.optional(),
  traceId: z.string().max(512).optional(),
});
export type ModelTime = z.infer<typeof timing>;
const receipt = z
  .strictObject({
    id: z.uuid(),
    name: z.string().min(1).max(240),
    intent: z.string().max(1600),
    editBase: editBase.optional(),
    dismissed: z.literal(true).optional(),
    keptCurrent: z.literal(true).optional(),
    lockBaseline: lockedMotion.optional(),
    created: count,
    source: digest,
    director: z.string(),
    illustrator: z.string().min(1).optional(),
    directorRevision: z.string(),
    illustrationRevision: z.string().min(1).optional(),
    calls: count,
    drawings: count,
    inputTokens: count,
    outputTokens: count,
    missingUsage: count.optional(),
    timings: z.array(timing).optional(),
    maxCalls: z.int().min(1),
    maxDrawings: count,
    restoreOnly: z.literal(true).optional(),
    eyesOnly: z.literal(true).optional(),
    originalEyes: z.enum(['open', 'closed', 'obscured']).optional(),
    status: z.enum(['working', 'paused', 'review', 'ready']),
    submission: count.optional(),
    waiting: z.boolean(),
    painting: z
      .strictObject({
        task: count,
        request: z.uuid(),
        map: planSchema.optional(),
        opening: eyePair.optional(),
        patch: z
          .strictObject({
            base: z.string().regex(/^p\d+$/),
            covers: z
              .array(z.string().regex(/^p\d+$/))
              .min(1)
              .max(128),
            target: digest,
          })
          .optional(),
      })
      .refine((r) => [r.patch, r.map, r.opening].filter(Boolean).length <= 1)
      .optional(),
    failedDrawing: z.enum(['png', 'svg', 'patch']).optional(),
    // Reduce the drawing reference only. The stored source and extraction stay full size.
    smallMap: z.literal(true).optional(),
    referenceScale: z.number().min(0.25).max(0.5).optional(),
    opening: eyePair.extend({ request: z.uuid(), digest: z.hash('sha256') }).optional(),
    // The active assignment ends when the layers are cut. Keep the
    // verified map for a new, separately approved attempt on this source.
    partition: z.uuid().optional(),
    mapResult: mapResult.optional(),
    cut: cutRecipe.optional(),
    needsFace: z.boolean().optional(),
    // A successfully imported SVG remains available for local alignment or
    // a new fit, without asking the drawing model to paint it again.
    guide: z.uuid().optional(),
    candidate: z
      .strictObject({
        number: count,
        digest,
        fitted: z.boolean(),
        motion: lockedMotion.optional(),
        paintedEyes: z.literal(true).optional(),
        movedOutline: z.literal(true).optional(),
        blinkHoldMs: count.optional(),
        // The reviewed crop belongs to this source and immutable PSD. An
        // imported project or a new separation cannot grant this approval.
        crop: z.strictObject({ source: digest, original: z.hash('sha256') }).optional(),
      })
      .optional(),
    undoable: z.literal(true).optional(),
    checked: count.optional(),
    steps: z.array(z.strictObject({ task: count, label: z.string().max(180), time: count })),
    result: z.string().max(1200),
    findings: z.array(z.string()).optional(),
  })
  .refine(
    (r) =>
      r.illustrator
        ? !!r.illustrationRevision
        : !r.illustrationRevision &&
          !r.maxDrawings &&
          !r.drawings &&
          !r.painting &&
          !r.eyesOnly &&
          !r.restoreOnly,
    { message: '绘图配置与本次制作额度不符。' },
  );
export type Receipt = z.infer<typeof receipt>;
// After the drawing decision, a new plate needs assignment and a face
// cut, an opening needs the cut, and all edits need inspection and finish.
export const afterDrawing = { png: 4, eyes: 3, svg: 2, patch: 2 };

export function canDrawLayers(r: Receipt, format: Format, choice?: Choice) {
  if (r.smallMap && format === 'png' && choice && choice.role !== 'reference') return false;
  if (r.smallMap && !r.candidate && format === 'svg' && choice?.role === 'reference' &&
      choice.formats.includes('png') && r.failedDrawing !== 'png') return false;
  return r.maxCalls - r.calls > afterDrawing[format] &&
    !r.painting && (!r.candidate?.fitted || r.needsFace || r.candidate.number === r.checked) &&
    r.drawings < r.maxDrawings && r.failedDrawing !== format &&
    (!choice || choice.formats.includes(format));
}

// Retrieving an outstanding job or using an existing partition needs no
// new drawing. An empty attempt cannot spend text calls editing nothing.
export function noLayerSource(r: Receipt, choice?: Choice) {
  return !r.candidate && !r.partition && !r.painting &&
    !canDrawLayers(r, 'png', choice) && !canDrawLayers(r, 'svg', choice);
}
export const noLayerMessage = '这次没有可继续制作的分层。可以找回已有的分区图，或用原画另做一版。';

export function canResume(r: Receipt) {
  if (r.status === 'ready' || r.waiting || noLayerSource(r)) return false;
  if (
    canRequestEyes(r) &&
    (r.maxCalls - r.calls < 4 || r.drawings >= r.maxDrawings || r.failedDrawing === 'patch')
  )
    return false;
  return !!(r.candidate || r.painting || r.partition) || r.calls < r.maxCalls;
}

export function canAnswerReview(r: Receipt) {
  return (
    r.status === 'review' &&
    canResume(r) &&
    !!r.candidate &&
    !!r.result &&
    !r.painting &&
    !r.editBase &&
    !r.opening &&
    !r.restoreOnly &&
    !r.eyesOnly
  );
}
// A follow-up belongs to the author's current commission. Only the author's
// own words enter its constraints; the preceding question is dialogue.
export function answerReview(r: Receipt, text: string) {
  const answer = text.trim();
  if (!answer) return;
  if (!canAnswerReview(r)) throw new Error('制作进度已改变，请重新打开这份记录。');
  const intent = [r.intent, answer].filter(Boolean).join('\n');
  if (intent.length > 1600) throw new Error('原要求和补充说明合计最多 1600 字，请缩短这次回复。');
  return { intent, question: r.result, answer };
}
type Feedback = Pick<z.infer<typeof editBase>, 'draftId' | 'dialogue' | 'stageReference' | 'at' | 'idleAt'>;
export type Limits = Pick<Receipt, 'maxCalls' | 'maxDrawings'>;
export const productionBudgets = [
  { maxCalls: 6, maxDrawings: 1 },
  { maxCalls: 10, maxDrawings: 2 },
  { maxCalls: 16, maxDrawings: 3 },
  { maxCalls: 24, maxDrawings: 3 },
] as const;
export type Change = (r: Receipt) => void;
export type ReviewSource = 'candidate' | 'occlusion' | 'eyes' | MapResult;
export const reviewLimit = (source: ReviewSource) => ({
  // A saved colour map still needs assignment, eye extraction and a
  // first playback. Leave room for a local repair without another drawing.
  maxCalls: typeof source === 'object' ? 10 : 6,
  maxDrawings: source === 'occlusion' || source === 'eyes' ? 1 : 0,
});

export function canRequestEyes(r: Receipt) {
  return (
    !!r.candidate?.fitted &&
    !!r.needsFace &&
    !r.guide &&
    !r.opening &&
    !r.partition &&
    !r.painting &&
    r.originalEyes === 'closed' &&
    (r.status === 'paused' || r.status === 'review') &&
    !r.restoreOnly
  );
}

// In a finished review the final check and delivery cannot make edits.
// A paused run can still use them without changing its original allowance.
export function correctionLimit(r: Receipt): Limits | undefined {
  if (r.status === 'working' || r.status === 'ready' || r.waiting || r.painting) return;
  const remaining = r.maxCalls - r.calls;
  const reserved = r.candidate?.fitted && !r.needsFace ? 2 : 1;
  if (remaining > 0 && !(r.status === 'review' && r.candidate && remaining <= reserved)) return;
  return { maxCalls: r.calls + 6, maxDrawings: r.drawings };
}

// The map is an already delivered asset. Starting a separate review never
// resolves or resubmits a text request with a missing receipt.
export function canReviewMap(r: Receipt) {
  return (
    !r.editBase && !r.restoreOnly && !r.eyesOnly && !r.painting &&
    (r.status === 'paused' || r.status === 'review' || r.waiting)
  );
}

export async function* listProductions(scope: NimiAppScope) {
  const list = await new Archive(scope.client.storage.assets).list(index);
  // The App Host limits simultaneous asset streams. Read one receipt
  // at a time and leave room for the active project and its cover.
  for (const a of list) {
    scope.signal.throwIfAborted();
    const id = z.uuid().safeParse(a.relativePath.slice(index.length, -5));
    if (!id.success || a.relativePath !== receiptPath(id.data)) continue;
    const record = await Production.read(scope, id.data, () => {}).catch(() => undefined);
    scope.signal.throwIfAborted();
    yield { id: id.data, record: record?.current };
  }
}

// One production has a private original, immutable draft revisions and a
// single compare-and-swap receipt. Only the editor can adopt a draft.
export class Production {
  halted = '';
  faceInView = false;
  closedAtRest = false;
  repairable = false;
  edgeReview?: 'available' | 'previewed';
  // A comparison can be accepted only in the turn immediately after viewing it.
  // Resuming a job reopens the saved candidate, never an unapproved texture.
  paintReview?: {
    task: number;
    layer: string;
    alsoChange?: string;
    affectedLayers?: string[];
    base: Active;
    proposed: Active;
    cut?: CutRecipe;
  };
  revealed?: { digest: string; areas: Exposure[]; masks: Map<number, Cutout> };
  mapReview?: {
    id: string;
    digest: string;
    crop: boolean;
    onlyDetached?: boolean;
    details?: Map<number, ReturnType<typeof referencePaint>>;
  };
  unbound: string[] = [];
  // An empty list still permits a profile with a visible face contour.
  eyeCovers?: { id: string; name: string }[];
  get canStudyCover() {
    return (
      !!this.current.needsFace &&
      this.current.originalEyes === 'obscured' &&
      this.faceInView &&
      !!this.eyeCovers &&
      !this.current.eyesOnly &&
      !this.current.restoreOnly
    );
  }
  matchesEyeCover(covered?: { layer?: string; profile?: boolean }) {
    if (this.current.originalEyes !== 'obscured') return !covered;
    if (!covered || !this.canStudyCover) return false;
    return covered.profile === true
      ? !covered.layer
      : covered.profile === undefined && !!this.eyeCovers?.some((l) => l.id === covered.layer);
  }
  canGrip = false;
  canExtractProp = false;
  canExtractAccessory = false;
  canRecoverInk = false;
  canReworkSmile = false;
  canRestoreBackdrop = false;
  hasMotionEdit = false;
  playableTake?: number;
  inspect(work: Active) {
    const { editBase, source, id } = this.current;
    this.canExtractAccessory = work.doc.kind === 'psd' && !editBase?.stageReference;
    this.canRecoverInk =
      this.canExtractAccessory &&
      work.sourceLink?.original === work.doc.original &&
      work.sourceLink.digest === source &&
      (editBase
        ? editBase.original === work.doc.original
        : work.doc.generated && work.sourceLink.production === id);
    this.canRestoreBackdrop = this.canRecoverInk && !hasBackdrop(work);
    this.canReworkSmile = this.canRecoverInk && !work.figure.structure.jaw.size &&
      work.figure.parts.some(p => p.joint.role === 'lips' &&
        work.figure.structure.redraws.get(p.layer.id)?.fromSelection);
    this.canExtractProp =
      this.canExtractAccessory &&
      work.doc.generated === true &&
      (!!this.reviewedCrop(work) || work.figure.parts.some((p) => p.joint.role === 'stationary'));
    this.closedAtRest = !!work.figure.structure.motion.closedAtRest;
    // These are choices for inspection only. A bounding box cannot prove
    // that the eye stays under opaque paint in the exported motion.
    this.eyeCovers = undefined;
    if (this.current.needsFace && this.current.originalEyes === 'obscured' && work.doc.kind === 'psd') {
      const { parts } = work.figure;
      const index = parts.findIndex((p) => p.joint.role === 'face');
      const face = parts[index]?.layer;
      if (face)
        this.eyeCovers = parts
          .slice(index + 1)
          .flatMap(({ layer: l }) =>
            l.x < face.x + face.w && l.x + l.w > face.x && l.y < face.y + face.h && l.y + l.h > face.y
              ? [{ id: l.id, name: l.name }]
              : [],
          );
    }
    this.edgeReview = undefined;
    this.paintReview = undefined;
    this.canGrip = work.figure.parts.some(
      ({ layer }) => work.figure.structure.bindings.get(layer.id)?.grip || canHold(work.figure, layer.id),
    );
    this.unbound = work.page.layers
      .filter((l) => {
        const b = work.figure.structure.bindings.get(l.id);
        return b && unbound(b);
      })
      .map((l) => l.id);
    this.hasMotionEdit = Array.from(operations(work.doc.past)).some(op => op.kind === 'motion');
    this.playableTake = this.unbound.length || work.figure.issues.length ? undefined : this.current.candidate?.number;
    return work;
  }
  readonly archive: Archive;
  readonly scope: NimiAppScope;
  private digest?: string;
  private change: Change;
  current: Receipt;
  get firstRequest() {
    const { editBase, intent } = this.current;
    return editBase ? editBase.firstRequest : intent.trim() || undefined;
  }
  get firstResponse() {
    const { editBase, status, result } = this.current;
    if (editBase) return editBase.firstResponse;
    return status === 'ready' || status === 'review' ? result.trim() || undefined : undefined;
  }
  constructor(scope: NimiAppScope, current: Receipt, onChange: Change, previous?: string) {
    this.scope = scope;
    this.archive = new Archive(scope.client.storage.assets);
    this.current = receipt.parse(current);
    this.change = onChange;
    this.digest = previous;
  }
  static async start(
    scope: NimiAppScope,
    png: File,
    intent: string,
    choice: {
      director: { revision: string; provider: string };
      illustrator?: { revision: string; provider: string };
    },
    limits: Limits,
    onChange: Change,
    seed?:
      | MapResult
      | {
          take: Active;
          review?: Production;
          guide?: string;
          needsFace?: boolean;
          restoreOnly?: true;
          eyesOnly?: true;
          feedback?: Feedback;
        },
  ) {
    if (
      !choice.illustrator &&
      (!seed || limits.maxDrawings !== 0 || ('take' in seed && (seed.eyesOnly || seed.restoreOnly)))
    )
      throw new Error('制作原画或补画需要选择绘图模型。');
    if (seed && 'partition' in seed) await savedDrawing(scope, 'png', seed.partition, seed.digest);
    const input = seed && 'take' in seed ? seed : undefined;
    const parent = input?.review?.current;
    const prior = parent?.editBase;
    if (parent?.opening) {
      const { request, target, digest } = parent.opening;
      if (!input?.needsFace || target !== parent.candidate?.digest || input.eyesOnly || input.restoreOnly)
        throw new Error('睁眼补画与当前分层不符。');
      await savedDrawing(scope, 'patch', request, digest);
    }
    const previous = prior && (await input?.review?.editSnapshot());
    if (
      previous &&
      (previous.doc.id !== input?.take.doc.id || previous.doc.original !== input.take.doc.original)
    )
      throw new Error('候选与开始修改时的工程不一致，请重新核对。');
    const id = crypto.randomUUID();
    const archive = new Archive(scope.client.storage.assets);
    const source = await archive.write(
      base(id) + 'source.png',
      new Uint8Array(await png.arrayBuffer()),
      undefined,
      undefined,
      'image/png',
    );
    // Only the supplied revision can establish an existing curve. Reopening
    // a review must not silently promote an unchecked draft to the baseline.
    const baseline = parent
      ? parent.lockBaseline
      : lockSnapshot(authorIntent(intent, input?.feedback?.dialogue), input?.take.figure.structure);
    const job = new Production(
      scope,
      {
        id,
        name:
          png.name
            .replace(/\.png$/i, '')
            .trim()
            .slice(0, 240) || '角色',
        intent,
        ...(baseline && { lockBaseline: baseline }),
        created: Date.now(),
        source,
        director: choice.director.provider,
        directorRevision: choice.director.revision,
        ...(choice.illustrator && {
          illustrator: choice.illustrator.provider,
          illustrationRevision: choice.illustrator.revision,
        }),
        ...limits,
        calls: 0,
        drawings: 0,
        inputTokens: 0,
        outputTokens: 0,
        waiting: false,
        status: 'working',
        steps: [],
        result: '',
      },
      onChange,
    );
    // Publish a review only after both its immutable seed and its limits
    // are stored. An interrupted copy must not look like a new drawing job.
    if (seed && 'take' in seed) {
      const { take, feedback, ...mode } = seed;
      const copyId = crypto.randomUUID();
      let editing = feedback && {
        ...feedback,
        project: take.doc.id,
        firstRequest: feedback.stageReference ? undefined : take.firstRequest,
        firstResponse: feedback.stageReference ? undefined : take.firstResponse,
      };
      let inherited: Receipt['editBase'];
      if (prior && previous) {
        if (parent.candidate?.digest === prior.digest) {
          editing = {
            project: prior.project,
            at: prior.at,
            idleAt: prior.idleAt,
            stageReference: prior.stageReference,
            draftId: prior.draftId,
            firstRequest: prior.firstRequest,
            firstResponse: prior.firstResponse,
            dialogue: prior.dialogue,
          };
        } else {
          // A new review owns both snapshots. Keep the author's project
          // identity separate from the private ID shared by these copies.
          const bytes = pack({ ...previous, doc: { ...previous.doc, id: copyId } });
          inherited = { ...prior, ...(await job.storeTake(bytes)) };
        }
      }
      if (mode.review?.current !== parent) throw new Error('候选已经改变，请重新打开。');
      await job.checkpoint({ ...take, doc: { ...take.doc, id: copyId } }, true, {
        ...mode,
        ...(editing && { editing }),
        ...(inherited && { editBase: inherited }),
      });
    } else await job.update(seed ? { partition: seed.partition, mapResult: seed } : {});
    return job;
  }
  static async read(scope: NimiAppScope, id: string, onChange: Change) {
    const path = receiptPath(z.uuid().parse(id));
    const { bytes, digest } = await new Archive(scope.client.storage.assets).read(path);
    const data = receipt.parse(JSON.parse(new TextDecoder().decode(bytes)));
    if (data.id !== id) throw new Error('制作任务与存档不匹配。');
    return new Production(scope, data, onChange, digest);
  }
  // A review starts from confirmed local materials. It never replays the
  // interrupted submission or writes to the author's previous project.
  async reviewFrom(source: ReviewSource, choice: Parameters<typeof Production.start>[3], onChange: Change) {
    const r = this.current;
    if (typeof source === 'object' && !canReviewMap(r)) throw new Error('这份工程不能从分区图重新开始。');
    if (source === 'eyes' && !canRequestEyes(r)) throw new Error('请先核对闭眼原稿及已有补画。');
    const [original, take] = await Promise.all([
      this.source(),
      typeof source === 'string' ? this.draft() : undefined,
    ]);
    if (r !== this.current) throw new Error('这份记录已改变，请重新检查。');
    if (typeof source === 'string' && (!r.candidate?.fitted || !take))
      throw new Error('没有已贴合原画的候选可供检查。');
    return Production.start(
      this.scope,
      new File([original], r.name + '.png', { type: 'image/png' }),
      r.intent,
      choice,
      reviewLimit(source),
      onChange,
      typeof source === 'string'
        ? {
            take: take!,
            review: this,
            guide: r.guide,
            needsFace: r.needsFace,
            ...(source === 'occlusion' ? { restoreOnly: true as const } : {}),
            ...(source === 'eyes' ? { eyesOnly: true as const } : {}),
          }
        : source,
    );
  }
  async previousMap() {
    const r = this.current;
    if (r.waiting || !noLayerSource(r) || !canReviewMap(r)) return;
    for await (const { record } of listProductions(this.scope)) {
      if (this.current !== r) return;
      if (
        record && record.id !== r.id && record.source === r.source &&
        record.status === 'ready' && !record.editBase && !record.waiting && !record.painting &&
        !record.guide && !record.partition && record.candidate?.fitted && record.mapResult
      ) return record.mapResult;
    }
  }
  async source() {
    const entry = await this.archive.read(base(this.current.id) + 'source.png');
    if (entry.digest !== this.current.source) throw new Error('原画已改变，请重新选择原件。');
    return new Blob([entry.bytes], { type: 'image/png' });
  }
  async checkDelivery(
    candidate: NonNullable<Receipt['candidate']>,
    measured?: { blinkHoldMs: number | null },
  ) {
    const current = this.current.candidate;
    if (current?.number !== candidate.number || current.digest !== candidate.digest)
      throw new Error('候选已改变，请重新检查当前动画。');
    await this.update({
      checked: measured ? current.number : undefined,
      candidate: { ...current, blinkHoldMs: measured?.blinkHoldMs ?? undefined },
    });
  }
  readyIssues() {
    const { intent, lockBaseline, candidate } = this.current;
    return readyIssues(authorIntent(intent, this.current.editBase?.dialogue), lockBaseline, candidate);
  }
  // @nimi-authority: rule.studio.artwork-judgment
  async finish(verdict: 'ready' | 'review', report: string, checks: TakeChecks) {
    const { candidate, checked, needsFace, waiting, painting } = this.current;
    const blockers = [...checks.blockers];
    if (!candidate?.fitted) blockers.push('分层稿尚未对齐原画，当前仅保留分层候选。');
    if (this.current.partition) blockers.push('新分区尚未采用，原有分层已保留。');
    if (needsFace) blockers.push(unseparatedFace);
    if (waiting || painting) throw new Error('仍有未确认的制作请求。');
    if (!candidate || checked !== candidate.number) blockers.push('本版还没有完成独立动画和眼口复核。');
    const pending = this.readyIssues();
    const status =
      verdict === 'ready' && !blockers.length && !pending.length && report.trim() ? 'ready' : 'review';
    const findings = [...blockers, ...pending, ...checks.observations];
    await this.update({
      status,
      result: report.trim(),
      findings: findings.length ? [...new Set(findings.map((x) => x.replace(/。$/, '')))] : undefined,
    });
    return status;
  }
  async reserveDecision(signal: AbortSignal, illustrator?: Choice) {
    signal.throwIfAborted();
    const { calls, waiting, painting, maxCalls } = this.current;
    if (this.halted) throw new Error(this.halted);
    if (waiting) throw new Error('上一次模型请求的回执不明。请核对用量后决定是否继续。');
    if (painting) throw new Error('绘图回执待核对，先找回原请求。');
    if (calls >= maxCalls) throw new Error('本次制作次数已用完。可打开已有候选。');
    if (noLayerSource(this.current, illustrator)) throw new Error(noLayerMessage);
    await this.update({ calls: calls + 1, waiting: true });
    // Only this pre-dispatch interval is certain to have made no request.
    if (signal.aborted) {
      await this.update({ calls, waiting: false });
      signal.throwIfAborted();
    }
  }
  async update(patch: Partial<Receipt>) {
    this.scope.signal.throwIfAborted();
    if (!this.current.illustrator && patch.illustrator)
      throw new Error('本次只调整已有工程。需要绘图时请另开补画。');
    const next = receipt.parse({ ...this.current, ...patch });
    try {
      this.digest = await this.archive.write(receiptPath(next.id), encode(next), this.digest);
    } catch {
      this.halted = '进度保存未确认，请重新打开这份制作记录核对。';
      throw new Error(this.halted);
    }
    this.current = next;
    this.change(next);
  }
  private reviewedCrop(work: Active) {
    const { candidate, source, partition, guide } = this.current;
    const crop = candidate?.crop;
    if (
      candidate?.fitted &&
      !partition &&
      !guide &&
      work.doc.kind === 'psd' &&
      crop?.source === source &&
      crop.original === work.doc.original
    )
      return crop;
  }

  // Only the original composite carries the reviewed silhouette before
  // overlap padding, redraws and articulation. All colour comes from the PNG.
  reference(work: Active, source: HTMLCanvasElement) {
    if (!this.reviewedCrop(work) || hasBackdrop(work)) return source;
    const { canvas } = readPsd(work.bytes, { skipLayerImageData: true, skipThumbnail: true });
    if (!canvas || canvas.width !== source.width || canvas.height !== source.height)
      throw new Error('已确认的裁切与原画尺寸不符，请重新检查分区。');
    const ctx = canvas.getContext('2d')!;
    ctx.globalCompositeOperation = 'source-in';
    ctx.drawImage(source, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    return canvas;
  }

  async checkpoint(
    work: Active,
    fitted: boolean,
    {
      acceptCrop,
      review,
      editing,
      ...patch
    }: Partial<Receipt> & {
      acceptCrop?: boolean;
      review?: Production;
      editing?: Feedback & { project: string };
    } = {},
  ) {
    const { source, partition, lockBaseline } = this.current;
    const intent = authorIntent(
      this.current.intent,
      editing?.dialogue ?? patch.editBase?.dialogue ?? this.current.editBase?.dialogue,
    );
    const motion = lockBaseline && lockSnapshot(intent, work.figure.structure);
    if (lockBaseline) {
      const conflict = changedLock(intent, lockBaseline, motion);
      if (conflict) throw new LockedCurve(conflict);
    }
    // A painting already present in the edit's starting point remains
    // visible in source review. An unrelated edit does not propose it anew.
    const editingExisting = editing || patch.editBase || this.current.editBase;
    const paintedEyes =
      (!editingExisting || this.current.opening || this.current.candidate?.paintedEyes) &&
      work.figure.parts.some((p) => p.joint.role === 'white' && paintedEye(work, p.layer.id));
    // Moving an original stroke between surfaces is proposed for review.
    // Edits of an accepted project already resolve this per change.
    const movedOutline = !editingExisting && work.doc.past.some(step =>
      step.kind === 'group' && !step.direction &&
      step.changes.some(op => op.kind === 'redraw' && op.outlineFrom));
    let crop = (review ?? this).reviewedCrop(work);
    if (!fitted || patch.guide || acceptCrop === false || crop?.source !== source) crop = undefined;
    if (acceptCrop) {
      const originalDecision = this.mapReview?.crop && this.mapReview.id === partition;
      const retained =
        patch.cut?.acceptCrop &&
        this.current.cut?.acceptCrop &&
        this.current.cut.request === patch.cut.request &&
        this.current.cut.digest === patch.cut.digest &&
        this.current.candidate?.crop?.source === source &&
        !partition;
      if (!fitted || work.doc.kind !== 'psd' || !(originalDecision || retained))
        throw new Error('请先查看并确认本次分区的裁切。');
      crop = { source, original: work.doc.original };
    }
    // Stamp the private source before hashing the take. A rendered stage
    // supplied for feedback is never an illustration for later repainting.
    const sourceLink =
      fitted && !editingExisting?.stageReference
        ? { original: work.doc.original, digest: source, production: this.current.id }
        : undefined;
    // Only a fresh review of the same source and immutable working copy
    // can carry the eye study over to its new take ID. The artist still
    // decides whether to use its shape and colour.
    const study = review?.current.opening;
    if (study && (review.current.source !== source || study.target !== review.current.candidate?.digest))
      throw new Error('睁眼补画与当前分层不符。');
    const stored = { ...work, doc: withoutReview(work.doc), sourceLink };
    const { number, digest } = await this.storeTake(pack(stored));
    // A seed, replacement map or imported draft can contain the author's
    // own history. Only an edit just made in this production is reversible.
    await this.update({
      undoable: undefined,
      ...patch,
      dismissed: undefined,
      keptCurrent: undefined,
      cut:
        patch.needsFace && !editing && !patch.editBase && !this.current.editBase && !patch.undoable
          ? (patch.cut ?? review?.current.cut)
          : undefined,
      ...(editing && { editBase: { ...editing, original: work.doc.original, number, digest } }),
      opening: study && { ...study, target: digest },
      originalEyes: patch.needsFace ? (patch.originalEyes ?? review?.current.originalEyes) : undefined,
      candidate: {
        number,
        digest,
        fitted,
        ...(crop ? { crop } : {}),
        ...(motion && { motion }),
        ...(paintedEyes && { paintedEyes: true }),
        ...(movedOutline && { movedOutline: true }),
      },
      checked: undefined,
    });
    // A new cut has its verified illustration link only after the write.
    // Offer the same tools here as after reopening that exact take.
    this.inspect(stored);
  }
  private async storeTake(bytes: Uint8Array<ArrayBuffer>) {
    let number = (this.current.candidate?.number ?? 0) + 1;
    try {
      // An interruption can leave a complete take just before the index
      // update. Never overwrite such an unconfirmed revision.
      // An asset lookup without a trailing slash matches one exact path.
      // Probe that path without paging through the production journal.
      const path = () => base(this.current.id) + 'take-' + number + '.nrig';
      while ((await this.archive.list(path())).length) number++;
      const digest = await this.archive.write(
        path(),
        bytes,
        undefined,
        undefined,
        'application/octet-stream',
      );
      return { number, digest };
    } catch {
      this.halted = '候选写入未确认，请重新打开制作记录核对。';
      throw new Error(this.halted);
    }
  }
  private async editSnapshot() {
    const seed = this.current.editBase;
    if (!seed) throw new Error('这份记录没有关联编辑中的作品。');
    const entry = await this.archive.read(base(this.current.id) + 'take-' + seed.number + '.nrig');
    if (entry.digest !== seed.digest) throw new Error('开始修改时的版本已改变。未覆盖当前作品。');
    const work = await unpack(entry.bytes);
    if (work.doc.original !== seed.original) throw new Error('原稿不匹配，未应用修改。');
    return work;
  }
  async editSource() {
    return prepare(await this.editSnapshot());
  }
  // Saving a first take must preserve its exact receipt. Re-encoding a
  // parsed project can reorder metadata even with identical geometry.
  async takeBytes() {
    const { id, candidate } = this.current;
    if (!candidate) throw new Error('请先完成分层工程。');
    const entry = await this.archive.read(base(id) + 'take-' + candidate.number + '.nrig');
    if (entry.digest !== candidate.digest) throw new Error('候选工程已改变，请保留当前作品并检查存档。');
    return entry.bytes;
  }
  // Watching a saved take must not reset the agent's selected repair.
  async preview() {
    return prepare(await unpack(await this.takeBytes()));
  }
  async draft() {
    if (!this.current.candidate) return;
    return this.inspect(await this.preview());
  }
}
