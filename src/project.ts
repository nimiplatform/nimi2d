import { z } from 'zod';

const ms = z.int().min(0).max(60_000);
const hold = ms.min(1).max(3000);
const id = z.uuid();
const blinkLimit = 80;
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
export const faceLabel = { happy: '笑容', aa: '张口' };
const motion = angles
  .extend({
    duration: ms.min(500),
    locked: angles.nullable(),
    blinks: z.array(blink).min(1).max(blinkLimit),
    expressions: z.array(expression).max(160).optional(),
  })
  .superRefine((m, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    for (const transition of [m, m.locked]) {
      if (!transition) continue;
      const total = transition.enter + transition.leave;
      if (total >= m.duration)
        issue(
          `${transition === m ? '动作' : '锁定曲线'}进入和回正合计 ${total} ms，须短于片段长度 ${m.duration} ms。`,
        );
    }
    let previous: Blink | undefined;
    const ids = new Set<string>();
    for (const b of m.blinks) {
      if (ids.has(b.id)) issue(`${b.start} ms 的眨眼身份重复。`);
      if (previous && b.start <= endOf(previous))
        issue(
          `${previous.start} ms 与 ${b.start} ms 的眨眼重叠或相接。前一次在 ${endOf(previous)} ms 结束，需至少间隔 1 ms。`,
        );
      if (endOf(b) >= m.duration)
        issue(`${b.start} ms 的眨眼在 ${endOf(b)} ms 结束，须早于片段末尾 ${m.duration} ms。`);
      previous = b;
      ids.add(b.id);
    }
    const ends = { happy: 0, aa: 0 };
    for (const e of m.expressions ?? []) {
      const name = faceLabel[e.preset];
      if (ids.has(e.id)) issue(`${e.start} ms 的${name}片段身份重复。`);
      if (e.start < ends[e.preset])
        issue(`${e.start} ms 的${name}与前一段重叠。前一段在 ${ends[e.preset]} ms 结束。`);
      if (expressionEnd(e) > m.duration)
        issue(`${e.start} ms 的${name}在 ${expressionEnd(e)} ms 结束，超出片段长度 ${m.duration} ms。`);
      ids.add(e.id);
      ends[e.preset] = expressionEnd(e);
    }
  });
export const numericFields = { angles: motion.shape, blink: blink.shape, expression: envelope.shape };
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
const target = (op: Patch) => (op.kind === 'hold' ? op.id : op.kind === 'insert' ? op.blink.id : op.kind);
const suggestion = z.strictObject({
  id,
  source: z.string().min(1).max(200),
  base: version,
  request: z.string().max(2000),
  changes: advice.shape.changes.refine((changes) => {
    const targets = changes.map(target);
    return new Set(targets).size === targets.length;
  }, '候选重复修改了同一项。'),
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
export const projectSchema = z
  .strictObject({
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
  })
  .refine(({ candidates, decisions }) => {
    const ids = [...candidates.map((c) => c.id), ...decisions.map((d) => d.candidate.id)];
    return new Set(ids).size === ids.length;
  }, '工程中的建议身份重复，请核对原文件。');
export type Project = z.infer<typeof projectSchema>;
export type Decision = Project['decisions'][number];

// Keep original indices for both review and the author's local checkboxes.
export function remaining({ candidate, accepted }: Decision) {
  const used = new Set(accepted.map(target));
  return candidate.changes.flatMap((op, i) => (used.has(target(op)) ? [] : [i]));
}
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
  // The locked curve's return is anchored to the end of the clip.
  const before = p.current.motion;
  if (before.locked && m.locked && m.duration !== before.duration)
    throw new Error('未保存 · 请先解锁眼球曲线，再调整片段长度。');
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
      return m[op.kind] === op.value ? m : { ...m, [op.kind]: op.value };
    case 'hold': {
      const blink = m.blinks.find((b) => b.id === op.id);
      if (!blink) throw new Error('所选眨眼已被移除。');
      if (blink.hold === op.value) return m;
      return { ...m, blinks: m.blinks.map((b) => (b.id === op.id ? { ...b, hold: op.value } : b)) };
    }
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
  motion.parse(changes.reduce(apply, base.current.motion));
  return candidate;
}
export function proposedBlink(m: Motion, op: Patch) {
  if (op.kind === 'insert') return op.blink;
  if (op.kind === 'hold') {
    const current = m.blinks.find((b) => b.id === op.id);
    if (current) return { ...current, hold: op.value };
  }
}

const touches = (a: Blink, b: Blink) => a.start <= endOf(b) && b.start <= endOf(a);

// A late insert and a retimed blink can fit separately but overlap together.
// Conversely, shortening a hold can make room for an otherwise invalid insert.
export function blinkIssue(m: Motion, op: Patch, selected: Patch[]): string | null {
  if (op.kind !== 'hold' && op.kind !== 'insert') return null;
  const blink = proposedBlink(m, op);
  if (!blink) return '该眨眼已不存在。';
  let total = m.blinks.length + 1;
  for (const change of selected) {
    const other = proposedBlink(m, change);
    if (!other || other.id === blink.id) continue;
    if (op.kind === 'insert' && change.kind === 'insert' && ++total > blinkLimit)
      return `每段最多 ${blinkLimit} 次眨眼，请减少勾选的新增项。`;
    // If one change is already invalid on its own, leave its neighbour usable.
    if (
      touches(blink, other) &&
      !m.blinks.some(
        (b) => (b.id === blink.id && touches(b, other)) || (b.id === other.id && touches(b, blink)),
      )
    )
      return `与 ${other.start} ms 的眨眼重叠或相接，请二选一。`;
    if (
      op.kind === 'insert' &&
      change.kind === 'hold' &&
      m.blinks.some((b) => b.id === change.id && b.hold > change.value)
    )
      m = apply(m, change);
  }
  const result = motion.safeParse(apply(m, op));
  if (result.success) return null;
  const issue = result.error.issues.find((issue) => issue.code === 'custom');
  return issue?.message ?? '这次修改超出了当前片段的限制。';
}

export function conflict(m: Motion, c: Suggestion, op: Patch, selected: Patch[] = []): string | null {
  const before = c.base.motion;
  if (op.kind === 'lean' || op.kind === 'nod') {
    if (m[op.kind] === op.value) return null;
    const edited = m[op.kind] !== before[op.kind] ? '你已更改这个角度。' : '';
    if (m.locked) return edited + '眼球曲线已锁定，改变角度会影响注视位置。';
    if (edited) return edited;
  }
  if (op.kind === 'hold') {
    const target = m.blinks.find((b) => b.id === op.id);
    if (!target) return '该眨眼已不存在。';
    if (target.hold !== before.blinks.find((b) => b.id === op.id)?.hold && target.hold !== op.value)
      return '你已手动调整这次闭合时长。';
  }
  return blinkIssue(m, op, selected);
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
    !c.changes.some((op) => conflict(p.current.motion, c, op, c.changes))
  )
    return decide(
      next,
      c.id,
      c.changes.map((_, i) => i),
      false,
    );
  return next;
}
export function decide(
  p: Project,
  choice: string | Decision,
  selected: number[],
  allowConflict: boolean,
): Project {
  const prior = typeof choice === 'string' ? undefined : choice;
  const c = prior?.candidate ?? p.candidates.find((c) => c.id === choice);
  if (!c) throw new Error('找不到待审的候选。');
  if (prior) {
    const available = remaining(prior);
    if (!p.decisions.includes(prior) || !selected.length || selected.some((i) => !available.includes(i)))
      throw new Error('建议已处理，请重新检查。');
  }
  const accepted = c.changes.filter((_, i) => selected.includes(i));
  if (!allowConflict && accepted.some((op) => conflict(p.current.motion, c, op, accepted)))
    throw new Error('请确认冲突项。');
  // A late proposal may match a manual edit. Record the choice without
  // creating an identical motion frame or clearing the author's redo stack.
  const m = accepted.reduce(apply, p.current.motion);
  const next =
    m === p.current.motion ? { ...p, revision: p.revision + 1 } : edit(p, m, '采用建议 · ' + c.source);
  return {
    ...next,
    candidates: p.candidates.filter((v) => v.id !== c.id),
    decisions: [
      ...p.decisions.filter((d) => d !== prior),
      { candidate: c, accepted: [...(prior?.accepted ?? []), ...accepted], time: Date.now() },
    ],
  };
}
