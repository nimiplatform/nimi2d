import { withExpression, type Motion, type Blink, type Expression } from './project';

export type Clip = Blink | Expression;

export function insertClip(m: Motion, clip: Clip): Motion {
  return 'preset' in clip
    ? withExpression(m, clip)
    : { ...m, blinks: [...m.blinks, clip].sort((a, b) => a.start - b.start) };
}

// Resolve against the frame at execution time. Capture the intended object
// at the click, never the mutable selection or a snapshot of other fields.
export function blinkChange(id: string, patch: Partial<Omit<Blink, 'id'>> | null) {
  return (m: Motion): Motion => {
    if (!m.blinks.some((b) => b.id === id)) throw new Error('这次眨眼已被移除。');
    const blinks = patch
      ? m.blinks.map((b) => (b.id === id ? { ...b, ...patch } : b)).sort((a, b) => a.start - b.start)
      : m.blinks.filter((b) => b.id !== id);
    if (!blinks.length) throw new Error('请至少保留一次眨眼。');
    return { ...m, blinks };
  };
}

export function expressionChange(
  id: string,
  patch: Partial<Omit<Expression, 'id' | 'preset'>> | { protect: boolean },
) {
  return (m: Motion) => {
    const latest = m.expressions?.find((c) => c.id === id);
    if (!latest) throw new Error('表情片段已移除。');
    return withExpression(m, { ...latest, ...patch });
  };
}
