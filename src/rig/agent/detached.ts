import { CutIssue } from '../cut';

const limit = 16;
type Item = {
  id: number;
  xywh: [number, number, number, number];
  pixels: number;
  solid: number;
  components: number;
};
export type Detached = ReturnType<typeof measureDetached>;
export type DetachedChoice = { id: number; target: number | 'layer' | 'scene' };

function checkSize(width: number, labels: Uint8Array, ink: Uint8ClampedArray) {
  if (
    !Number.isSafeInteger(width) ||
    width < 1 ||
    !labels.length ||
    labels.length % width ||
    ink.length !== labels.length * 4
  )
    throw new CutIssue('原画与分区尺寸不一致。');
}

// Measure only the original cut that still lacks an owner. Do not let
// translucent paint connect two solid islands or claim another region.
export function measureDetached(width: number, labels: Uint8Array, ink: Uint8ClampedArray) {
  checkSize(width, labels, ink);
  const n = labels.length;
  const alpha = (p: number) => ink[4 * p + 3];
  const isSolid = (p: number) => alpha(p) >= 128;
  const mask = new Uint8Array(n),
    items: Item[] = [];
  let pixels = 0,
    components = 0;
  for (let p = 0; p < n; p++) if (!labels[p] && alpha(p)) pixels++;
  if (!pixels) return { width, mask, items, pixels, components };

  const owner = new Uint32Array(n);
  const queue = new Uint32Array(pixels);
  for (const solid of [true, false]) {
    for (let start = 0; start < n; start++) {
      if (labels[start] || owner[start] || !alpha(start) || isSolid(start) !== solid) continue;
      const id = components + 1;
      let end = 1,
        neighbour = 0;
      queue[0] = start;
      owner[start] = id;
      const visit = (q: number) => {
        if (!alpha(q)) return;
        if (labels[q]) {
          neighbour = -1;
          return;
        }
        if (isSolid(q) !== solid) {
          if (!solid) neighbour = neighbour && neighbour !== owner[q] ? -1 : owner[q];
          return;
        }
        if (owner[q]) return;
        owner[q] = id;
        queue[end++] = q;
      };
      for (let i = 0; i < end; i++) {
        const p = queue[i];
        if (p % width) visit(p - 1);
        if (p % width !== width - 1) visit(p + 1);
        if (p >= width) visit(p - width);
        if (p + width < n) visit(p + width);
      }
      if (neighbour > 0) {
        for (let i = 0; i < end; i++) owner[queue[i]] = neighbour;
      } else components++;
    }
  }

  // Only the largest components need individual rows. Keep every other
  // point in an explicitly numbered group with its full count and extent.
  // Reuse the flood queue so a noisy cut does not allocate one object per dot.
  const sizes = queue.fill(0);
  for (const id of owner) if (id) sizes[id - 1]++;
  const max = components > limit ? limit - 1 : components;
  const largest: { id: number; area: number }[] = [];
  for (const id of owner) {
    if (!id || !sizes[id - 1]) continue;
    const area = sizes[id - 1];
    sizes[id - 1] = 0;
    if (largest.length === max && area <= largest[max - 1].area) continue;
    let at = largest.length;
    while (at && largest[at - 1].area < area) at--;
    largest.splice(at, 0, { id, area });
    if (largest.length > max) largest.pop();
  }
  const rank = queue.fill(limit);
  largest.forEach(({ id }, i) => {
    rank[id - 1] = i + 1;
  });
  for (let id = 1; id <= Math.min(limit, components); id++)
    items.push({
      id,
      xywh: [width, n / width, 0, 0],
      pixels: 0,
      solid: 0,
      components: id === limit ? components - limit + 1 : 1,
    });
  for (let p = 0; p < n; p++) {
    if (!owner[p]) continue;
    const id = rank[owner[p] - 1];
    mask[p] = id;
    const item = items[id - 1],
      box = item.xywh;
    const x = p % width,
      y = Math.floor(p / width);
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x + 1);
    box[3] = Math.max(box[3], y + 1);
    item.pixels++;
    if (isSolid(p)) item.solid++;
  }
  for (const { xywh: box } of items) {
    box[2] -= box[0];
    box[3] -= box[1];
  }
  return { width, mask, items, pixels, components };
}

// Decisions identify a measured item, never a user-supplied pixel mask.
// The zero entry is reserved for background in both lookup tables.
export function applyDetached(
  width: number,
  labels: Uint8Array,
  ink: Uint8ClampedArray,
  measured: Detached,
  choices: readonly DetachedChoice[],
  regionCount: number,
  owners?: readonly number[],
) {
  checkSize(width, labels, ink);
  const { mask, items } = measured;
  const stale = '待分配的笔触已改变，请重新对照分区。';
  if (width !== measured.width || mask.length !== labels.length) throw new CutIssue(stale);
  if (!Number.isInteger(regionCount) || regionCount < 1 || regionCount > 16)
    throw new CutIssue('请先核对分区数量。');
  const selected = new Map<number, DetachedChoice['target']>();
  for (const { id, target } of choices) {
    if (!Number.isInteger(id) || id < 1 || id > items.length || selected.has(id))
      throw new CutIssue('请只选择一次对照中显示的独立部件。');
    selected.set(id, target);
  }
  const targets = [0];
  let count = regionCount;
  for (const { id } of items) {
    const target = selected.get(id);
    if (target === undefined) throw new CutIssue('请逐项确认未分配的独立部件。');
    if (target === 'layer') targets[id] = ++count;
    else if (target === 'scene') targets[id] = 0;
    else if (Number.isInteger(target) && target > 0 && target <= regionCount) targets[id] = target;
    else throw new CutIssue('请选择已有色块、独立图层或布景。');
  }

  const next = labels.slice(),
    matte = ink.slice();
  const existing = new Set<number>();
  const boxes = Array.from({ length: count }, () => ({
    left: width,
    top: labels.length / width,
    right: 0,
    bottom: 0,
    visible: 0,
  }));
  // Check coverage on the raw swatches but measure each approved part once.
  if (owners) for (let i = 1; i <= regionCount; i++) boxes[i - 1] = boxes[owners[i] - 1];
  for (let p = 0; p < labels.length; p++) {
    const id = mask[p],
      a = ink[p * 4 + 3];
    if (id > items.length || labels[p] > regionCount || !!id !== (!labels[p] && !!a))
      throw new CutIssue(stale);
    if (labels[p] && a) existing.add(labels[p]);
    if (owners) next[p] = owners[labels[p]];
    if (id) {
      next[p] = targets[id];
      if (!next[p]) matte.fill(0, p * 4, p * 4 + 4);
    }
    if (!next[p] || !a) continue;
    const box = boxes[next[p] - 1];
    const x = p % width,
      y = Math.floor(p / width);
    box.left = Math.min(box.left, x);
    box.top = Math.min(box.top, y);
    box.right = Math.max(box.right, x + 1);
    box.bottom = Math.max(box.bottom, y + 1);
    if (a >= 128) box.visible++;
  }
  if (existing.size !== regionCount || boxes.some((b) => !b.right))
    throw new CutIssue('分区中没有可保留的笔触。');
  return { labels: next, ink: matte, boxes, targets };
}
