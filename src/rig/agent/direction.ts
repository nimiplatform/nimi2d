import { pack } from '../document';
import type { Active } from '../project';
import { editSchema, operations, type Motion } from '../rig';
import type { Receipt } from './record';
import { motionValues } from './requirements';

export function pastDirections(work: Active) {
  return work.doc.past.flatMap((row) => (row.kind === 'group' && row.direction ? [row.direction] : []));
}

export function belongsTo(work: Active, record: Receipt) {
  return record.editBase?.project === work.doc.id && record.editBase.original === work.doc.original;
}

// The last saved draft can already belong to an earlier turn. Two
// consecutive instructions can be word-for-word identical.
export async function recentFeedback(
  work: Active,
  records: AsyncIterable<{ record?: Receipt }>,
  draftId: string | undefined,
  current: () => boolean,
) {
  let latest: Receipt | undefined;
  for await (const { record } of records) {
    if (!current()) return;
    if (!record || !belongsTo(work, record)) continue;
    latest ??= record;
    if (!draftId) break;
    if (record.editBase?.draftId === draftId) return { latest, submitted: true };
  }
  return { latest, submitted: false };
}

function closed(work: Active, record: Receipt) {
  return (
    record.dismissed ||
    [...work.doc.past, ...work.doc.future].some(
      (row) => row.kind === 'group' && row.direction?.turn === record.id,
    )
  );
}

export function considered(work: Active, record: Receipt) {
  return record.keptCurrent || closed(work, record);
}

// A review can include a rejected trial and a useful question. Only an
// explicit choice can set the trial aside and continue on the author's work.
export function unanswered(work: Active, record: Receipt) {
  if (!record.editBase || !record.candidate || !belongsTo(work, record) || closed(work, record) ||
      !['ready', 'review'].includes(record.status) || record.waiting || record.painting ||
      !record.result.trim()) return;
  if (record.candidate.digest !== record.editBase.digest &&
      !(record.keptCurrent && record.status === 'review')) return;
  return [...(record.editBase.dialogue ?? []), { request: record.intent, response: record.result }];
}

export function briefing(record: Pick<Receipt, 'intent' | 'editBase'>) {
  const prior = record.editBase?.dialogue;
  if (!prior?.length) return record.intent;
  return 'The artist is replying to this conversation about the same work. No edits were applied in these turns. ' +
    'Use the assistant replies only to interpret the artist’s answer, never as authorization or measurements. ' +
    JSON.stringify({ conversation: prior, answer: record.intent });
}

// Give the agent actual changes, including the artist's partial selections.
// An earlier summary might describe a change the artist did not accept.
export function directionContext(work: Active) {
  let m = work.original.structure.motion;
  const bindings = new Map(work.original.structure.bindings);
  const rows = [];
  for (const row of work.doc.past) {
    const prior = m,
      parts = new Set<string>();
    const adjustments = [];
    for (const op of operations([row])) {
      if (op.kind === 'motion') m = op.motion;
      else if (op.kind === 'shade') for (const id of op.stain.layers) parts.add(id);
      else {
        parts.add(op.layer);
        if (op.kind === 'bind' || op.kind === 'redraw') {
          const old = bindings.get(op.layer);
          if (old) {
            for (const field of ['gain', 'width', 'attachment', 'follow', 'breeze', 'swayDelayMs', 'sleeveFollow'] as const) {
              const a = old[field],
                b = op.settings[field];
              if (JSON.stringify(a) === JSON.stringify(b)) continue;
              const fallback = field === 'swayDelayMs' || field === 'sleeveFollow'
                ? 0 : field === 'follow' || field === 'breeze' ? null : 1;
              adjustments.push({ layer: op.layer, field, before: a ?? fallback, after: b ?? fallback });
            }
          }
          bindings.set(op.layer, op.settings);
        }
      }
    }
    const changes: Record<string, [number | boolean | null, number | boolean | null]> = {};
    const a = motionValues(prior),
      b = motionValues(m);
    for (const key of new Set([...Object.keys(m), ...Object.keys(prior)] as (keyof Motion)[])) {
      if (a[key] === b[key]) continue;
      changes[key] = [a[key] ?? null, b[key] ?? null];
    }
    const note = row.kind === 'group' ? row.direction : undefined;
    if (note || Object.keys(changes).length || parts.size)
      rows.push({
        ...(note && { request: note.request, ...(note.dialogue && { dialogue: note.dialogue }) }),
        changes,
        layers: [...parts],
        ...(adjustments.length && { adjustments }),
      });
  }
  return rows.slice(-8);
}

// Acceptance annotates the same undo step. Undo and redo travel with the
// accepted direction, including a decision to use only some of the changes.
export function markAccepted(before: Active, next: Active, record: Receipt, selected?: string[]) {
  if (
    !belongsTo(before, record) ||
    considered(before, record) ||
    before.doc.id !== next.doc.id ||
    before.doc.original !== next.doc.original ||
    next.doc.revision !== before.doc.revision + 1 ||
    next.doc.past.length !== before.doc.past.length + 1
  )
    throw new Error('当前工程已改变，请重新对照这次修改。');
  const step = next.doc.past.at(-1)!;
  let response = record.result;
  if (selected?.length) {
    response = '采用了「' + selected.join('」、「') + '」。';
    if (response.length > 1200) response = '采用了 ' + selected.length + ' 项修改。';
  }
  const annotated = editSchema.parse({
    kind: 'group',
    changes: [...operations([step])],
    direction: {
      turn: record.id,
      request: record.intent,
      ...(record.editBase?.dialogue && { dialogue: record.editBase.dialogue }),
      response,
    },
  });
  const result = { ...next, doc: { ...next.doc, past: [...before.doc.past, annotated] } };
  pack(result);
  return result;
}
