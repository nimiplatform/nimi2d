import { checkExtent, decodeCanvas, pixels } from './artwork';
import { sha256 } from '../glb';
import {
  structure,
  operations,
  supportsSide,
  type Binding,
  type Box,
  type Edit,
  type Layer,
  type Page,
  type Redraw,
  type Structure,
} from './rig';

// A brush changes the paint, not the layer's attachment frame. Only
// expand where new ink needs room, moving existing texels by whole steps.
export function strokeFrame(layer: Layer, ink?: Box) {
  const { x, y, w, h, texture } = layer;
  const sx = texture.width / w,
    sy = texture.height / h;
  const pad = (n: number) => Math.max(0, Math.ceil(n));
  const left = ink ? pad((x - ink.x) * sx) : 0,
    top = ink ? pad((y - ink.y) * sy) : 0;
  const right = ink ? pad((ink.x + ink.w - x - w) * sx) : 0,
    bottom = ink ? pad((ink.y + ink.h - y - h) * sy) : 0;
  const width = texture.width + left + right,
    height = texture.height + top + bottom;
  checkExtent(width, height);
  return {
    left,
    top,
    width,
    height,
    sx,
    sy,
    box: { x: x - left / sx, y: y - top / sy, w: w + (left + right) / sx, h: h + (top + bottom) / sy },
  };
}

export function sameOutline(a: Layer, b: Layer) {
  if (
    a.x !== b.x ||
    a.y !== b.y ||
    a.w !== b.w ||
    a.h !== b.h ||
    a.texture.width !== b.texture.width ||
    a.texture.height !== b.texture.height
  )
    return false;
  if (a.texture === b.texture) return true;
  const left = pixels(a.texture).data,
    right = pixels(b.texture).data;
  for (let i = 3; i < left.length; i += 4) if (left[i] !== right[i]) return false;
  return true;
}

// A label is only a suggestion. Match at the use site, never by array position.
export function suggestedLayer(page: Page, donor: Page, target: Layer) {
  const unique = (source: Page) => source.layers.filter((l) => l.name === target.name);
  const matches = unique(donor);
  if (!matches.length) return { message: '新稿没有同名层，请手动核对对应部位。' };
  if (matches.length !== 1 || unique(page).length !== 1) return { message: '同名层不唯一，请手动指定。' };
  return { layer: matches[0], message: '已找到同名候选，请核对部位和轮廓。' };
}

export function compareLayers(page: Page, donor: Page, target: Layer, source: Layer) {
  const scaleX = page.w / donor.w,
    scaleY = page.h / donor.h;
  const replace: Layer = {
    ...target,
    x: source.x * scaleX,
    y: source.y * scaleY,
    w: source.w * scaleX,
    h: source.h * scaleY,
    texture: source.texture,
  };
  const targetOrder = page.layers.indexOf(target);
  const sourceOrder = donor.layers.indexOf(source);
  const names = new Map(donor.layers.map((l, i) => [l.name, i]));
  const reversed = page.layers.some((l, i) => {
    const other = names.get(l.name);
    return other !== undefined && (targetOrder - i) * (sourceOrder - other) < 0;
  });
  return {
    replace,
    reversed,
    sameOutline: sameOutline(target, replace),
    rescaled: scaleX !== 1 || scaleY !== 1,
  };
}

export async function makeRedraw(
  target: Layer,
  source: Layer,
  settings: Binding,
  generated: boolean,
  keepShade: boolean,
  insert?: Redraw['insert'],
): Promise<Redraw> {
  const url = target.texture.toDataURL('image/png');
  const png = url.slice(url.indexOf(',') + 1);
  if (!png || png.length > 12 * 1024 * 1024) throw new Error('此层太大，无法写入工程，请精简后重试。');
  const digest = await sha256(Uint8Array.from(atob(png), (c) => c.charCodeAt(0)));
  return {
    kind: 'redraw',
    layer: target.id,
    sourceName: source.name,
    generated,
    bounds: [target.x, target.y, target.w, target.h],
    png,
    digest,
    settings,
    keepShade,
    insert,
  };
}

// A local touch-up keeps the same part, including its motion before
// the first extension. Replacing a whole layer still rebinds the new art.
export async function paintEdit(target: Layer, source: Layer, settings: Binding) {
  const edit = await makeRedraw(target, source, settings, true, true);
  if (supportsSide(settings.role) && (source.paintBase || target.w !== source.w || target.h !== source.h))
    edit.keepGrid = true;
  return edit;
}

export type Textures = Map<string, HTMLCanvasElement>;

// A portable project carries just the chosen pixels from each redraw. Validate
// history too, so undo and redo never depend on a donor file or live job.
export async function readRedraws(page: Page, edits: Edit[]): Promise<Textures> {
  const textures: Textures = new Map();
  // Validate references in replay order, including pending redo operations.
  // An earlier accepted addition is a legitimate target for later edits.
  structure(page, edits);
  let total = 0;
  for (const patch of operations(edits)) {
    if (patch.kind !== 'redraw') continue;
    const [x, y, w, h] = patch.bounds;
    if (x >= page.w || y >= page.h || x + w <= 0 || y + h <= 0 || w > 8192 || h > 8192)
      throw new Error('重绘图层与画布不匹配');
    const bytes = Uint8Array.from(atob(patch.png), (c) => c.charCodeAt(0));
    if (bytes.length < 33 || (await sha256(bytes)) !== patch.digest) throw new Error('重绘图层内容已损坏');
    if (textures.has(patch.digest)) continue;
    const header = new DataView(bytes.buffer);
    const width = header.getUint32(16),
      height = header.getUint32(20);
    total += width * height;
    if (
      header.getUint32(0) !== 0x89504e47 ||
      header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(12) !== 0x49484452 ||
      !width ||
      !height ||
      width > 8192 ||
      height > 8192 ||
      width * height > 16e6 ||
      total > 36e6
    )
      throw new Error('重绘图层无效或总像素过多');
    textures.set(patch.digest, await decodeCanvas(new Blob([bytes], { type: 'image/png' })));
  }
  return textures;
}

function material(patch: Redraw, textures: Textures) {
  const texture = textures.get(patch.digest);
  if (!texture) throw new Error('缺少已确认的重绘材料');
  const [x, y, w, h] = patch.bounds;
  return { x, y, w, h, texture };
}

export function redrawPage(original: Page, controls: Structure, textures: Textures) {
  if (!controls.redraws.size) return original;
  // Keep authored order separate from source index order: existing meshes
  // still refer to the immutable original. Added layers carry their own ink.
  const layers = original.layers.slice();
  for (const [id, entry] of controls.additions) {
    layers.push({ id, name: entry.sourceName, ...material(entry, textures) });
  }
  return {
    ...original,
    layers: layers.map((layer) => {
      const patch = controls.redraws.get(layer.id);
      if (!patch || patch.insert) return layer;
      const use = (edit: Redraw) => {
        const next = { ...layer, ...material(edit, textures) };
        return sameOutline(layer, next) ? next : { ...next, sourceBounds: layer };
      };
      const redrawn: Layer = use(patch);
      if (patch.keepGrid && supportsSide(controls.bindings.get(layer.id)!.role)) {
        const { source, edges } = controls.paintBases.get(layer.id)!;
        redrawn.paintBase = source ? use(source) : layer;
        redrawn.paintEdges = edges;
      }
      return redrawn;
    }),
  };
}
