import type { Figure } from './stage';
import { gripCount, type Layer } from './rig';

function overlap(a: Layer, b: Layer) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// The picker checks possible overlap. The solver checks actual opaque
// paint at every contact before proposing a change.
function options(figure: Figure, item: string, count: number) {
  const bindings = figure.structure.bindings;
  const prop = figure.parts.find((p) => p.layer.id === item)?.layer;
  if (!prop || bindings.get(item)?.flex) return [];
  const used = new Set<string>();
  for (const [key, b] of bindings)
    if (b.grip) {
      used.add(key);
      for (const { hand, cuff } of b.grip) {
        used.add(hand);
        used.add(cuff);
      }
    }
  if (used.has(item)) return [];
  const free = figure.parts.map((p) => p.layer).filter((l) => l.id !== item && !used.has(l.id));
  const cuffs = free.filter((l) => {
    const b = bindings.get(l.id)!;
    return !b.follow && (b.role === 'arm' || b.role === 'sleeve');
  });
  if (cuffs.length < count || free.length < 2 * count) return [];
  return free.flatMap((hand) => {
    const b = bindings.get(hand.id)!;
    if (b.cut || !(b.role === 'arm' || (b.role === 'fixed' && b.follow)) || !overlap(hand, prop)) return [];
    return cuffs
      .filter((cuff) => cuff !== hand && (!b.follow || b.follow === cuff.id) && overlap(cuff, hand))
      .map((cuff) => [hand, cuff]);
  });
}

export function candidates(figure: Figure, prop: string, chosen: string[]) {
  const binding = figure.structure.bindings.get(prop);
  const count = binding ? gripCount(binding.role) : 0;
  if (chosen.length >= 2 * count) return [];
  const pairs = options(figure, prop, count);
  const choices = new Set<Layer>();
  for (const first of pairs) {
    if ((chosen[0] && chosen[0] !== first[0].id) || (chosen[1] && chosen[1] !== first[1].id)) continue;
    if (count === 1) {
      choices.add(first[chosen.length]);
      continue;
    }
    for (const second of pairs) {
      if ((chosen[2] && chosen[2] !== second[0].id) || first.includes(second[0]) || first.includes(second[1]))
        continue;
      choices.add(chosen.length < 2 ? first[chosen.length] : second[chosen.length - 2]);
      if (chosen.length < 2) break;
    }
  }
  return [...choices];
}

export function canHold(figure: Figure, prop: string) {
  return candidates(figure, prop, []).length > 0;
}
