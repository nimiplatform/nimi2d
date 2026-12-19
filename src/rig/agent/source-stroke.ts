import { canvas, pixels, svgLayerBounds } from '../artwork';
import { addedBackdrop } from '../backdrop';
import { canCut, CutIssue } from '../cut';
import { spread } from '../flexible';
import { extendInk, regionTexture } from '../occlusion';
import { revise, type Active } from '../project';
import { paintEdit, strokeFrame } from '../redraw';
import { poseMesh, restPose, type Layer } from '../rig';
import { rasterize } from '../seam';

// 1 may take original ink. 2 can only receive an extension of that ink
// behind an explicitly chosen cover. Zero is protected even if another
// layer farther up the stack is a selected cover.
export function strokeOwners(
  work: Active,
  target: Layer,
  source: ImageData,
  brush: ImageData,
  covers: string[],
) {
  const {
    parts,
    structure: { motion },
    page: { w, h },
  } = work.figure;
  const index = parts.findIndex((p) => p.layer === target);
  const base = work.original.page.layers.find((l) => l.id === target.id);
  const pixelGrid = (l: Layer) =>
    Number.isInteger(l.x) && Number.isInteger(l.y) && l.texture.width === l.w && l.texture.height === l.h;
  if (
    work.doc.kind !== 'psd' ||
    !work.doc.generated ||
    index < 0 ||
    !canCut(parts[index].joint.role) ||
    (parts[index].joint.width ?? 1) !== 1 ||
    !base ||
    !pixelGrid(base) ||
    !pixelGrid(target) ||
    [source, brush].some((c) => c.width !== w || c.height !== h)
  )
    throw new CutIssue('只能在与原画对齐的分区图层上补回原画笔触。');
  const allowed = new Set(covers);
  if (
    allowed.size !== covers.length ||
    covers.some((id) => !parts.slice(index + 1).some((p) => p.layer.id === id))
  )
    throw new CutIssue('请选择要延伸到其下方的前景图层。');
  const owners = new Uint8Array(w * h);
  const before = new Uint32Array(pixels(base.texture).data.buffer);
  const current = pixels(target.texture);
  const now = new Uint32Array(current.data.buffer);
  const offset = (l: Layer, x: number, y: number) =>
    x < l.x || y < l.y || x >= l.x + l.w || y >= l.y + l.h ? -1 : (y - l.y) * l.w + x - l.x;
  for (let i = 0; i < owners.length; i++) {
    if (brush.data[4 * i + 3] !== 255 || source.data[4 * i + 3] !== 255) continue;
    const x = i % w,
      y = Math.floor(i / w),
      prev = offset(base, x, y),
      cur = offset(target, x, y);
    // Do not refill an erased part or change a retouched translucent edge.
    if (current.data[4 * cur + 3] === 255 || (before[prev] ?? 0) !== (now[cur] ?? 0)) continue;
    owners[i] = 1;
  }
  const pose = restPose(motion);
  for (const { layer, joint, map, mesh } of parts) {
    if (layer === target) continue;
    const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    const cover = allowed.has(layer.id);
    rasterize(
      { mesh, xy, image: pixels(map) },
      { x: 0, y: 0, w, h },
      w,
      h,
      (i) => {
        if (owners[i]) owners[i] = cover ? 2 : 0;
      },
      1,
    );
  }
  return owners;
}

// A source stroke that was missed in the cut still lives on the full
// backdrop. Transfer only its opaque, unchanged samples. Reconstruction
// uses this sheet alone and never opens a hole in the visible scene.
async function liftContour(work: Active, target: Layer, source: ImageData, owners: Uint8Array) {
  const { width: w, height: h } = source;
  const { layer, joint, map } = work.figure.parts[0];
  const added = work.figure.structure.additions.get(layer.id)!;
  const initial = work.textures.get(added.digest)!;
  if (
    !added.generated || added.scenePiece || joint.role !== 'stationary' || (joint.width ?? 1) !== 1 ||
    layer.x !== 0 || layer.y !== 0 || layer.w !== w || layer.h !== h ||
    [initial, layer.texture].some((t) => t.width !== w || t.height !== h)
  )
    throw new CutIssue('请检查原画背景是否仍与工程对齐。');
  if (map !== layer.texture || work.figure.parts.find((p) => p.layer === target)!.map !== target.texture)
    throw new CutIssue('背景或目标图层已有调色，请保留当前配色并检查轮廓。');
  const saved = new Uint32Array(pixels(initial).data.buffer);
  const image = pixels(layer.texture);
  const current = new Uint32Array(image.data.buffer);
  const raw = new Uint32Array(source.data.buffer);
  const front = pixels(target.texture).data;
  const distance = new Int16Array(owners.length);
  const queue = new Uint32Array(owners.length);
  let donors = 0, missing = 0;
  for (let p = 0; p < owners.length; p++) {
    if (image.data[4 * p + 3] !== 255) throw new CutIssue('请先检查原画背景的透明区域。');
    if (owners[p] === 1) {
      const x = p % w - target.x, y = Math.floor(p / w) - target.y;
      const edge = x >= 0 && y >= 0 && x < target.w && y < target.h && front[4 * (y * target.w + x) + 3];
      if (edge || saved[p] !== raw[p]) owners[p] = 0;
    }
    if (owners[p] === 1) {
      if (current[p] !== saved[p]) throw new CutIssue('选区与已修改的背景笔触重叠，请缩小选区。');
      distance[p] = -1;
      missing++;
    } else if (current[p] === saved[p] && saved[p] === raw[p]) queue[donors++] = p;
    else distance[p] = -2; // Do not borrow a retouch or earlier underpainting.
  }
  if (!missing) throw new CutIssue('选区内没有可从背景移回的原画笔触。');
  const end = spread(w, queue, donors, (i, from) => {
    if (distance[i] !== -1) return false;
    distance[i] = distance[from] + 1;
    return true;
  });
  if (end - donors !== missing) throw new CutIssue('附近缺少未修改的背景，无法补齐轮廓后方。');
  extendInk(image, distance, queue.subarray(donors, end));
  const texture = canvas(w, h);
  texture.getContext('2d')!.putImageData(image, 0, 0);
  return paintEdit({ ...layer, texture }, layer, work.figure.structure.bindings.get(layer.id)!);
}

// The selection is in the registered drawing's coordinates. A stroke can
// cross a cut edge. Pigment under an occluder is continued from this stroke
// alone, so a moving hand can never leave a second hand in the garment.
export async function sourceStroke(
  work: Active,
  target: Layer,
  source: HTMLCanvasElement,
  path: string,
  covers: string[],
) {
  const { w, h } = work.page;
  const brush = canvas(w, h);
  brush.getContext('2d')!.fill(new Path2D(path));
  const mask = pixels(brush);
  const area = svgLayerBounds(mask, 1);
  if (!area) throw new CutIssue('请在原画范围内圈选要补回的笔触。');
  const raw = pixels(source);
  const { figure } = work;
  const back = figure.parts[0];
  const transfer = back && addedBackdrop(work, back.layer.id);
  const foreground = transfer ? { ...work, figure: { ...figure, parts: figure.parts.slice(1) } } : work;
  const owners = strokeOwners(foreground, target, raw, mask, covers);
  if (!owners.includes(1)) throw new CutIssue('选区没有触及漏掉的原画笔触，请避开已有图层和原画的透明处。');
  const backing = transfer && await liftContour(work, target, raw, owners);
  const patch = regionTexture(w, raw.data, owners, 1, [0, 1, 2], area, area.w + area.h);
  const bounds = svgLayerBounds(pixels(patch), 1)!;
  bounds.x += area.x;
  bounds.y += area.y;
  const { box, width, height, left, top } = strokeFrame(target, bounds);
  const texture = canvas(width, height),
    ctx = texture.getContext('2d')!;
  ctx.drawImage(target.texture, left, top);
  ctx.globalCompositeOperation = 'destination-over';
  ctx.drawImage(patch, area.x - box.x, area.y - box.y);
  const edit = await paintEdit(
    { ...target, ...box, texture },
    target,
    work.figure.structure.bindings.get(target.id)!,
  );
  if (!backing) return revise(work, [edit]);
  edit.outlineFrom = backing.layer;
  return revise(work, [edit, backing]);
}
