import { z } from 'zod';

const ms = z.int().min(0).max(60_000);
const hold = ms.min(1).max(3000);
const id = z.uuid();
const blink = z.strictObject({
  id,
  start: ms.min(1),
  close: hold,
  hold,
  open: hold,
  weight: z.number().min(0.01).max(1),
});
const envelope = z.strictObject({
  id,
  start: ms,
  enter: ms.min(1),
  hold: ms.min(1),
  leave: ms.min(1),
  weight: blink.shape.weight,
});
const expression = z.discriminatedUnion('preset', [
  envelope.extend({ preset: z.literal('happy'), protect: z.boolean() }),
  envelope.extend({ preset: z.literal('aa') }),
]);
export type Expression = z.infer<typeof expression>;
export type Preset = Expression['preset'];
export const expressionEnd = (e: Expression) => e.start + e.enter + e.hold + e.leave;

const angles = z.strictObject({
  lean: z.number().min(0).max(25),
  nod: z.number().min(-15).max(15),
  targetCm: z.number().min(-20).max(20),
  enter: ms.min(100),
  leave: ms.min(100),
});
const motion = angles
  .extend({
    duration: ms.min(500),
    locked: angles.nullable(),
    blinks: z.array(blink).min(1).max(80),
    expressions: z.array(expression).max(160).optional(),
  })
  .superRefine((m, ctx) => {
    if (m.enter + m.leave >= m.duration || (m.locked && m.locked.enter + m.locked.leave >= m.duration))
      ctx.addIssue({ code: 'custom', message: '动作过渡超过片段长度。' });
    let previousEnd = 0;
    const ids = new Set<string>();
    for (const b of m.blinks) {
      if (ids.has(b.id) || b.start <= previousEnd || endOf(b) >= m.duration)
        ctx.addIssue({ code: 'custom', message: '眨眼发生重叠、重复或超出片段。请调整时间。' });
      previousEnd = endOf(b);
      ids.add(b.id);
    }
    const ends = { happy: 0, aa: 0 };
    for (const e of m.expressions ?? []) {
      if (ids.has(e.id) || e.start < ends[e.preset] || expressionEnd(e) > m.duration)
        ctx.addIssue({ code: 'custom', message: '相同表情不可重叠、重复或超出动作长度。请调整时间。' });
      ids.add(e.id);
      ends[e.preset] = expressionEnd(e);
    }
  });
export type Blink = z.infer<typeof blink>;
export type Motion = z.infer<typeof motion>;
export type Pose = z.infer<typeof angles>;
export function endOf(b: Blink) {
  return b.start + b.close + b.hold + b.open;
}
export function pose({ lean, nod, targetCm, enter, leave }: Motion): Pose {
  return { lean, nod, targetCm, enter, leave };
}
const version = z.strictObject({ id, motion, reason: z.string().min(1).max(300), time: z.int().nonnegative() });
const patch = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('lean'), value: angles.shape.lean }),
  z.strictObject({ kind: z.literal('nod'), value: angles.shape.nod }),
  z.strictObject({ kind: z.literal('hold'), id, value: hold }),
  z.strictObject({ kind: z.literal('insert'), blink }),
]);
export const advice = z.strictObject({ changes: z.array(patch).min(1).max(12) });
export type Patch = z.infer<typeof patch>;
const suggestion = z.strictObject({
  id,
  source: z.string().min(1).max(200),
  base: version,
  request: z.string().max(2000),
  changes: advice.shape.changes,
  time: z.int().nonnegative(),
  receipt: z.strictObject({ operation: z.hash('sha256'), savedRevision: z.int().positive() }).optional(),
});
export type Suggestion = z.infer<typeof suggestion>;
// This receipt belongs to the local archive, never a portable project copy.
export const partnerReceipt = z.strictObject({
  projectId: id,
  bodySha256: z.hash('sha256'),
  workId: id,
  executionId: z.string().min(1).max(256),
  ownerDigest: z.hash('sha256'),
  // Only a matching, unconfirmed initial write can be returned to review.
  initialDigest: z.hash('sha256').optional(),
  base: version,
  request: z.string().min(1).max(1600),
});
export type PartnerReceipt = z.infer<typeof partnerReceipt>;
export const projectSchema = z.strictObject({
  format: z.literal('studio-motion-1'),
  id,
  bodySha256: z.hash('sha256'),
  name: z.string().min(1).max(200),
  revision: z.int().positive(),
  original: version,
  current: version,
  past: z.array(version),
  future: z.array(version),
  candidates: z.array(suggestion),
  decisions: z.array(z.strictObject({ candidate: suggestion, accepted: z.array(patch), time: z.int() })),
});
export type Project = z.infer<typeof projectSchema>;
const uuid = () => crypto.randomUUID();
export function makeBlink(start: number): Blink {
  return { id: uuid(), start, close: 90, hold: 60, open: 125, weight: 1 };
}
export function makeExpression(preset: Preset, start: number, available = 600): Expression {
  const length = Math.min(600, available),
    ramp = Math.max(1, Math.round(length / 4));
  const timing = { id: uuid(), start, enter: ramp, hold: length - 2 * ramp, leave: ramp, weight: 0.5 };
  return preset === 'happy' ? { ...timing, preset, protect: false } : { ...timing, preset };
}

export function withExpression(m: Motion, clip: Expression) {
  return {
    ...m,
    expressions: [...(m.expressions ?? []).filter((e) => e.id !== clip.id), clip].sort(
      (a, b) => a.start - b.start,
    ),
  };
}

export function removeExpression(m: Motion, clipId: string): Motion {
  const { expressions, ...rest } = m;
  if (!expressions?.some((e) => e.id === clipId)) throw new Error('表情片段已移除。');
  const remaining = expressions.filter((e) => e.id !== clipId);
  return remaining.length ? { ...rest, expressions: remaining } : rest;
}
export function initialMotion(): Motion {
  return {
    lean: 10,
    nod: 0,
    enter: 650,
    leave: 600,
    targetCm: 0,
    locked: null,
    duration: 3600,
    blinks: [makeBlink(440), makeBlink(2150)],
  };
}
function frame(m: Motion, reason: string) {
  return { id: uuid(), motion: motion.parse(m), reason, time: Date.now() };
}
export function createProject(name: string, bodySha256: string, m = initialMotion()): Project {
  const original = frame(m, '初始动作');
  return projectSchema.parse({
    format: 'studio-motion-1',
    id: uuid(),
    bodySha256,
    name,
    revision: 1,
    original,
    current: original,
    past: [],
    future: [],
    candidates: [],
    decisions: [],
  });
}

export function edit(p: Project, m: Motion, reason: string): Project {
  return { ...p, revision: p.revision + 1, current: frame(m, reason), past: [...p.past, p.current], future: [] };
}
export function travel(p: Project, direction: 'past' | 'future'): Project {
  const other = direction === 'past' ? 'future' : 'past';
  const current = p[direction].at(-1);
  if (!current) throw new Error('没有可恢复的版本。');
  return {
    ...p,
    revision: p.revision + 1,
    current,
    [direction]: p[direction].slice(0, -1),
    [other]: [...p[other], p.current],
  };
}
function apply(m: Motion, op: Patch): Motion {
  switch (op.kind) {
    case 'lean':
    case 'nod':
      return { ...m, [op.kind]: op.value };
    case 'hold':
      if (!m.blinks.some((b) => b.id === op.id)) throw new Error('所选眨眼已被移除。');
      return { ...m, blinks: m.blinks.map((b) => (b.id === op.id ? { ...b, hold: op.value } : b)) };
    case 'insert':
      return { ...m, blinks: [...m.blinks, op.blink].sort((a, b) => a.start - b.start) };
  }
}
export function makeSuggestion(
  base: Pick<Project, 'current'>,
  source: string,
  request: string,
  changes: Patch[],
  operation: string = uuid(),
): Suggestion {
  const candidate = suggestion.parse({
    id: operation,
    source,
    request,
    changes,
    base: base.current,
    time: Date.now(),
  });
  const targets = new Set<string>();
  for (const op of changes) {
    const field = op.kind === 'hold' ? op.id : op.kind === 'insert' ? op.blink.id : op.kind;
    if (targets.has(field)) throw new Error('候选重复修改了同一项。');
    targets.add(field);
  }
  motion.parse(changes.reduce(apply, base.current.motion));
  return candidate;
}
export function conflict(m: Motion, c: Suggestion, op: Patch): string | null {
  const before = c.base.motion;
  if (op.kind === 'lean' || op.kind === 'nod') {
    if (m[op.kind] !== before[op.kind] && m[op.kind] !== op.value) return '你已更改这个角度。';
    if (m.locked && m[op.kind] !== op.value) return '已锁定局部眼球曲线，继续会改变注视位置。';
  }
  if (op.kind === 'hold') {
    const target = m.blinks.find((b) => b.id === op.id);
    if (!target) return '该眨眼已不存在。';
    if (target.hold !== before.blinks.find((b) => b.id === op.id)?.hold && target.hold !== op.value)
      return '你已手动调整这次闭合时长。';
  }
  return motion.safeParse(apply(m, op)).success ? null : '与现在的动作重叠或超出片段。';
}

export function preview(p: Project, c: Suggestion, selected: number[]): Motion {
  return motion.parse(c.changes.filter((_, i) => selected.includes(i)).reduce(apply, p.current.motion));
}
export function hasSuggestion(p: Project, id: string) {
  return p.candidates.some((c) => c.id === id) || p.decisions.some((d) => d.candidate.id === id);
}
export function offer(
  p: Project,
  c: Suggestion,
  auto?: { initialRevision: number; untouched: boolean; validated: boolean },
): Project {
  if (hasSuggestion(p, c.id)) return p;
  const next = { ...p, revision: p.revision + 1, candidates: [...p.candidates, c] };
  if (
    auto?.initialRevision === 1 &&
    p.revision === 1 &&
    p.current.id === c.base.id &&
    auto.untouched &&
    auto.validated &&
    !c.changes.some((op) => conflict(p.current.motion, c, op))
  )
    return decide(
      next,
      c.id,
      c.changes.map((_, i) => i),
      false,
    );
  return next;
}
export function decide(p: Project, candidateId: string, selected: number[], allowConflict: boolean): Project {
  const c = p.candidates.find((c) => c.id === candidateId);
  if (!c) throw new Error('找不到待审的候选。');
  const accepted = c.changes.filter((_, i) => selected.includes(i));
  if (!allowConflict && accepted.some((op) => conflict(p.current.motion, c, op)))
    throw new Error('请确认冲突项。');
  const next = accepted.length
    ? edit(p, preview(p, c, selected), '采用建议 · ' + c.source)
    : { ...p, revision: p.revision + 1 };
  return {
    ...next,
    candidates: p.candidates.filter((v) => v.id !== c.id),
    decisions: [...p.decisions, { candidate: c, accepted, time: Date.now() }],
  };
}
