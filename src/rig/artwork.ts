import { readPsd, type Layer as PsdLayer } from 'ag-psd';
import Delaunator from 'delaunator';
import type { Basis } from './document';
import { classify, gridStep, restU, triangulate, type Layer, type Page, type Stain } from './rig';
import { paintedTriangles, rasterize } from './seam';

export function canvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export function pixels(c: HTMLCanvasElement) {
  return c.getContext('2d')!.getImageData(0, 0, c.width, c.height);
}

export function encodePNG(bitmap: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) =>
    bitmap.toBlob((b) => (b ? resolve(b) : reject(new Error('无法在本机生成 PNG。'))), 'image/png'),
  );
}

export function checkExtent(w: number, h: number) {
  if (
    !Number.isSafeInteger(w) ||
    !Number.isSafeInteger(h) ||
    w < 1 ||
    h < 1 ||
    w > 8192 ||
    h > 8192 ||
    w * h > 16e6
  ) {
    throw new Error('请使用有效画布，最长边 8192、总计不超过 1600 万像素');
  }
}

const variants = (name: string) => ['blink', 'mouth'].includes(classify(name));
const allowed = new Set(
  'svg defs linearGradient radialGradient stop clipPath g path rect circle ellipse line polygon polyline title desc'.split(
    ' ',
  ),
);
const attributes = new Set(
  'id xmlns x y x1 x2 y1 y2 r rx ry cx cy fx fy width height viewBox d points offset transform opacity clip-path clip-rule fill-rule stroke-linejoin stroke-linecap stroke-miterlimit stroke-dasharray stroke-dashoffset stroke-width fill fill-opacity stroke stroke-opacity stop-color stop-opacity gradientUnits gradientTransform spreadMethod'.split(
    ' ',
  ),
);

export function parseSVG(source: string) {
  if (source.length > 4e6 || /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(source))
    throw new Error('请选择静态 SVG，移除外部资源和文档类型声明');
  const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
  const root = doc.documentElement;
  const all = Array.from(doc.getElementsByTagName('*'));
  if (root.localName !== 'svg' || all.length > 8000 || doc.querySelector('parsererror'))
    throw new Error('SVG 无效或元素过多');
  const ids = new Set<string>();
  const refs = new Set<string>();
  for (const el of all) {
    if (
      !allowed.has(el.localName) ||
      el.namespaceURI !== 'http://www.w3.org/2000/svg' ||
      (el !== root && el.localName === 'svg')
    ) {
      throw new Error('不支持 SVG 元素 ' + el.localName);
    }
    if (el.id) {
      if (ids.has(el.id)) throw new Error('重复 SVG 标识 ' + el.id);
      ids.add(el.id);
    }
    for (const { name, value } of Array.from(el.attributes)) {
      if (!attributes.has(name)) throw new Error('不支持 SVG 属性 ' + name);
      if (['fill', 'stroke', 'clip-path', 'stop-color'].includes(name)) {
        const local = /^url\(#([\w.-]+)\)$/.exec(value);
        if (local) refs.add(local[1]);
        else if (!/^(#[\da-f]{3,8}|[a-z]+|rgba?\([\d\s.,%]+\))$/i.test(value))
          throw new Error('仅支持本地填色、渐变及裁剪');
      }
    }
  }
  for (const id of refs) if (!ids.has(id)) throw new Error('缺少 SVG 依赖 #' + id);
  const vb = root.getAttribute('viewBox')?.trim().split(/[ ,]+/).map(Number);
  if (vb && vb.length !== 4) throw new Error('SVG viewBox 无效');
  const w = vb ? vb[2] : Number(root.getAttribute('width'));
  const h = vb ? vb[3] : Number(root.getAttribute('height'));
  const scale = Math.max(w, h) <= 2048 ? 2 : 1;
  checkExtent(w * scale, h * scale);
  if (!vb) root.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
  root.setAttribute('width', String(scale * w));
  root.setAttribute('height', String(scale * h));
  return { root, w, h, scale };
}

function fragments(root: Element) {
  const groups: { owner: Element; leaves: Element[] }[] = [];
  function walk(el: Element, owner: Element, depth: number) {
    if (depth > 48) throw new Error('图层嵌套太深');
    if (['defs', 'title', 'desc', 'clipPath', 'linearGradient', 'radialGradient'].includes(el.localName))
      return;
    if (el.localName === 'svg' || el.localName === 'g') {
      if (el.id && (owner === root || classify(el.id) !== 'fixed')) owner = el;
      for (const child of Array.from(el.children)) walk(child, owner, depth + 1);
      return;
    }
    if (el.id && classify(el.id) !== 'fixed') owner = el;
    if (groups.at(-1)?.owner !== owner) groups.push({ owner, leaves: [] });
    groups.at(-1)!.leaves.push(el);
  }
  walk(root, root, 0);
  if (groups.length < 2 || groups.length > 128)
    throw new Error('需要 2–128 个有名称的图层。单幅原画请使用 AI 分层');
  function hidden(el: Element) {
    const value = el.getAttribute('opacity')?.trim();
    return !!value && Number(value) === 0;
  }
  return groups.map(({ owner, leaves }, index) => {
    const keep = new Set<Element>();
    for (const leaf of leaves) {
      for (let node: Element | null = leaf; node; node = node.parentElement) keep.add(node);
    }
    const clone = (el: Element): Element => {
      const copy = el.cloneNode(false) as Element;
      if (hidden(el) && variants(owner.id)) copy.removeAttribute('opacity');
      for (const child of Array.from(el.children)) {
        if (child.localName === 'defs') copy.append(child.cloneNode(true));
        else if (keep.has(child)) copy.append(clone(child));
      }
      return copy;
    };
    const sliced = clone(root);
    const name = owner.id || 'Fragment ' + (index + 1);
    const visibleAlternate =
      variants(name) &&
      leaves.some((leaf) => {
        for (let n: Element | null = leaf; n; n = n.parentElement) if (hidden(n)) return false;
        return true;
      });
    return { name, visibleAlternate, svg: new XMLSerializer().serializeToString(sliced) };
  });
}

export async function decodeCanvas(blob: Blob) {
  const src = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    checkExtent(img.naturalWidth, img.naturalHeight);
    const c = canvas(img.naturalWidth, img.naturalHeight);
    // Use the same CPU raster path for SVG imports and reopens. Hardware
    // multisampling can drop an entire thin tip from a translucent curve.
    const ctx =
      blob.type === 'image/svg+xml' ? c.getContext('2d', { willReadFrequently: true }) : c.getContext('2d');
    ctx!.drawImage(img, 0, 0);
    return c;
  } finally {
    URL.revokeObjectURL(src);
  }
}

const solidAlpha = 100;
type SavedLayer = Basis['layers'][number];
type Raster = Pick<ImageData, 'width' | 'height' | 'data'>;

// Every rest vertex must still point to its authored position in the crop.
function aligned({ mesh: { rest, uv }, bounds: [x, y, w, h], binding }: SavedLayer) {
  for (let i = 0; i < uv.length; i += 2) {
    const u = restU(uv[i], uv[i + 1], binding.width ?? 1);
    if (rest[i] !== x + w * u || rest[i + 1] !== y + h * uv[i + 1]) return false;
  }
  return true;
}

function includesFaces(all: ArrayLike<number>, required: number[]) {
  let next = 0;
  for (let i = 0; i < all.length && next < required.length; i += 3)
    if (all[i] === required[next] && all[i + 1] === required[next + 1] && all[i + 2] === required[next + 2])
      next += 3;
  return next === required.length;
}

// The saved points define the triangulation. Rebuilding them from a new
// rasterization would move thin contours and invalidate seam weights.
export function savedGrid(saved: SavedLayer, { width, height, data }: Raster) {
  const { mesh } = saved;
  const bad = () => new Error('存档网格与原稿笔触不匹配 · ' + saved.name);
  if (!aligned(saved)) throw bad();
  const step = gridStep(width, height, saved.binding.width ?? 1);
  function hasInk(x: number, y: number, right: number, bottom: number, minimum: number) {
    let alpha = 0;
    for (let row = y; row < bottom; row++)
      for (let col = x; col < right; col++) {
        alpha += data[(row * width + col) * 4 + 3];
        if (alpha >= minimum) return true;
      }
    return false;
  }
  if (!hasInk(0, 0, width, height, 1)) throw new Error('网格未覆盖可见图层 · ' + saved.name);
  // A vertex comes from an adjacent painted cell. Allow one texel of
  // antialiasing around those cells, including a shorter last cell.
  const prior = (end: number) => Math.max(0, Math.floor((end - 1) / step) * step - 1);
  const xy = new Float32Array(mesh.uv.length);
  const seen = new Set<number>();
  for (let i = 0; i < xy.length; i++) {
    const extent = i % 2 ? height : width;
    const value = Math.round(mesh.uv[i] * extent);
    if (value / extent !== mesh.uv[i] || (value !== extent && value % step)) throw bad();
    xy[i] = value;
    if (i % 2 === 0) continue;
    const x = xy[i - 1], y = value;
    const key = y * (width + 1) + x;
    if (seen.has(key)) throw bad();
    seen.add(key);
    if (!hasInk(prior(x), prior(y), Math.min(width, x + step + 1), Math.min(height, y + step + 1), 1))
      throw bad();
  }
  // A coarse replacement hull can still cover the entire resting pose.
  // Motion needs all four controls of every filled cell. A newly visible
  // subpixel tip can occupy a previously empty cell along the boundary.
  for (let y = 0; y < height; y += step) {
    const bottom = Math.min(y + step, height);
    for (let x = 0; x < width; x += step) {
      const right = Math.min(x + step, width);
      const a = y * (width + 1);
      const b = bottom * (width + 1);
      if (seen.has(a + x) && seen.has(a + right) && seen.has(b + x) && seen.has(b + right)) continue;
      if (hasInk(x, y, right, bottom, 255)) throw bad();
    }
  }
  const faces = new Delaunator(mesh.uv).triangles;
  if (!includesFaces(faces, mesh.triangles)) throw bad();
  return { xy, full: faces.length === mesh.triangles.length };
}

// Rounding an antialiased silhouette can move a fraction of one pixel.
// Each uncovered fragment must touch both retained ink and transparency.
export function coversInk({ width, height, data }: Raster, covered: Uint8Array) {
  for (let i = 0; i < covered.length; i++) {
    if (covered[i] || !data[4 * i + 3]) continue;
    const pending = [i];
    covered[i] = 2;
    let alpha = 0, ink = false, edge = false;
    while (pending.length) {
      const p = pending.pop()!;
      alpha += data[p * 4 + 3];
      if (alpha >= 255) return false;
      const x = p % width, y = Math.floor(p / width);
      for (let v = Math.max(0, y - 1); v <= Math.min(height - 1, y + 1); v++) {
        for (let u = Math.max(0, x - 1); u <= Math.min(width - 1, x + 1); u++) {
          const q = v * width + u;
          if (!data[q * 4 + 3]) edge = true;
          else if (covered[q] === 1) ink = true;
          else if (!covered[q]) {
            covered[q] = 2;
            pending.push(q);
          }
        }
      }
    }
    if (!ink || !edge) return false;
  }
  return true;
}

// A subpixel tip can extend along a diagonal by several texels. Require
// a path back to the retained ink within the source pixel neighbourhood.
// This runs only when the entire fringe is below one solid sample.
function supportedTip(image: Raster, scale: number, saved: SavedLayer, fringe: Set<number>) {
  const { data, width, height } = image;
  while (fringe.size) {
    const before = fringe.size;
    for (const p of fringe) {
      const x = p % width,
        y = Math.floor(p / width);
      for (let v = Math.max(0, y - scale); v <= Math.min(height - 1, y + scale); v++) {
        for (let u = Math.max(0, x - scale); u <= Math.min(width - 1, x + scale); u++) {
          const q = v * width + u;
          if (data[q * 4 + 3] && !fringe.has(q)) fringe.delete(p);
        }
      }
    }
    if (before === fringe.size) return false;
  }
  // Reconstruct the grid from the independently rendered original.
  // Reject any saved triangle with no paint support.
  const [x, y, w, h] = saved.bounds;
  const tw = w * scale,
    th = h * scale;
  const crop = { width: tw, height: th, data: new Uint8ClampedArray(tw * th * 4) };
  for (let row = 0; row < th; row++) {
    const start = 4 * ((row + y * scale) * width + x * scale);
    crop.data.set(data.subarray(start, start + tw * 4), row * tw * 4);
  }
  const grid = triangulate({ x, y, w, h }, crop.data, tw, th, saved.binding.width);
  const { mesh } = saved;
  if (grid.uv.length !== mesh.uv.length || grid.uv.some((u, i) => u !== mesh.uv[i])) return false;
  if (!includesFaces(paintedTriangles(grid, crop), mesh.triangles)) return false;
  // Two adjacent faces can both touch the same edge pixel. Check the
  // actual coverage of the saved faces, including every soft sample.
  const xy = Float32Array.from(mesh.uv, (v, i) => v * (i % 2 ? th : tw));
  rasterize(
    { mesh, xy, image: crop },
    { x: 0, y: 0, w: tw, h: th },
    tw,
    th,
    (_, p) => {
      crop.data[p * 4 + 3] = 0;
    },
    1,
  );
  for (let i = 3; i < crop.data.length; i += 4) if (crop.data[i]) return false;
  return true;
}

// The immutable SVG and stored mesh share a crop. Rasterizers can disagree on
// subpixel antialiasing at its edges. Preserve the original pixel origin and UVs,
// but never crop out solid artwork or accept a shifted or invalid rectangle.
export function svgLayerBounds(image: Raster, scale: number, saved?: SavedLayer) {
  const { width, height, data } = image;
  const crop = saved?.bounds.map((value) => value * scale);
  if (
    crop &&
    (!crop.every(Number.isSafeInteger) ||
      crop[0] < 0 ||
      crop[1] < 0 ||
      crop[2] < 1 ||
      crop[3] < 1 ||
      crop[0] + crop[2] > width ||
      crop[1] + crop[3] > height)
  )
    throw new Error('存档图层边界无效 · ' + saved!.name);
  let x = width,
    y = height,
    right = -1,
    bottom = -1;
  let clipped = false;
  let outsideAlpha = 0;
  const fringe = new Set<number>();
  for (let i = 3; i < data.length; i += 4) {
    if (!data[i]) continue;
    const col = (i >> 2) % width,
      row = Math.floor((i >> 2) / width);
    x = Math.min(x, col);
    right = Math.max(col, right);
    y = Math.min(row, y);
    bottom = row;
    if (crop && (col < crop[0] || col >= crop[0] + crop[2] || row < crop[1] || row >= crop[1] + crop[3])) {
      if (data[i] >= solidAlpha) clipped = true;
      outsideAlpha += data[i];
      if (outsideAlpha < solidAlpha) fringe.add(i >> 2);
    }
  }
  if (right < 0) return null;
  if (!crop || !saved) return { x, y, w: right - x + 1, h: bottom - y + 1 };
  const [cx, cy, w, h] = crop;
  const inward = Math.max(x - cx, y - cy, cx + w - right - 1, cy + h - bottom - 1);
  const outward = Math.max(cx - x, cy - y, right + 1 - cx - w, bottom + 1 - cy - h);
  if (
    clipped ||
    inward > scale ||
    !aligned(saved) ||
    (outward > scale && (outsideAlpha >= solidAlpha || !supportedTip(image, scale, saved, fringe)))
  )
    throw new Error('原稿与已保存的绑定错位，请核对 ' + saved.name);
  return { x: cx, y: cy, w, h };
}

async function readSvgLayers(source: string, basis?: Basis): Promise<Page> {
  const { root, w, h, scale } = parseSVG(source);
  const layers: Layer[] = [];
  const warnings: string[] = [];
  let area = 0;
  const review: string[] = [];
  for (const { name, svg, visibleAlternate } of fragments(root)) {
    if (visibleAlternate) review.push(name + ' 在原稿中没有隐藏，请对照中性眼口和替换帧');
    const image = await decodeCanvas(new Blob([svg], { type: 'image/svg+xml' }));
    const bounds = svgLayerBounds(pixels(image), scale, basis?.layers[layers.length]);
    if (!bounds) {
      warnings.push(name + ' 为空，未参与绑定');
      image.width = 0;
      continue;
    }
    const { x, y, w: tw, h: th } = bounds;
    area += tw * th;
    if (area > 36e6) throw new Error('图层总像素过多，请分组精简');
    const texture = canvas(tw, th);
    texture.getContext('2d', { willReadFrequently: true })!.drawImage(image, -x, -y);
    image.width = 0;
    layers.push({
      id: 'p' + layers.length,
      name,
      texture,
      x: x / scale,
      y: y / scale,
      w: tw / scale,
      h: th / scale,
    });
  }
  return { w, h, layers, warnings, review };
}

function readPsdLayers(bytes: Uint8Array): Page {
  const options = { skipCompositeImageData: true, skipThumbnail: true };
  const psd = readPsd(bytes, { ...options, skipLayerImageData: true });
  const { width: w, height: h } = psd;
  checkExtent(w, h);
  if (psd.colorMode !== 3 || psd.bitsPerChannel !== 8) throw new Error('请使用 RGB 8 位 PSD');
  let area = 0,
    count = 0;
  const layers: Layer[] = [];
  function walk(list: PsdLayer[], decoding: boolean, parent = '') {
    for (const l of list) {
      const name = l.name || parent || 'Layer ' + (layers.length + 1);
      if (!decoding && ++count > 128) throw new Error('PSD 请精简至 128 层以内');
      if (
        l.mask ||
        l.vectorMask ||
        l.adjustment ||
        l.effects ||
        l.clipping ||
        (l.blendMode !== 'normal' && !(l.children && l.blendMode === 'pass through'))
      ) {
        throw new Error('请先栅格化蒙版、混合与效果图层 · ' + name);
      }
      if (l.children) {
        if (l.opacity !== 1 || (l.hidden && !variants(name))) throw new Error('请先展开图层组 · ' + name);
        walk(l.children, decoding, name);
        continue;
      }
      const x = l.left ?? 0,
        y = l.top ?? 0;
      const width = (l.right ?? 0) - x,
        height = (l.bottom ?? 0) - y;
      if (!decoding) {
        checkExtent(width, height);
        area += width * height;
        if (area > 36e6) throw new Error('PSD 总像素过多，请分组精简');
        continue;
      }
      if (l.hidden && !variants(name)) continue;
      if (!l.canvas) throw new Error('无法读取像素 · ' + name);
      const texture = canvas(width, height),
        ctx = texture.getContext('2d')!;
      ctx.globalAlpha = variants(name) && l.opacity === 0 ? 1 : (l.opacity ?? 1);
      ctx.drawImage(l.canvas, 0, 0);
      layers.push({ id: 'p' + layers.length, name, x, y, w: width, h: height, texture });
    }
  }
  walk(psd.children ?? [], false);
  walk(readPsd(bytes, options).children ?? [], true);
  return { w, h, layers, warnings: [] };
}

export async function importArtwork(bytes: Uint8Array, type: 'svg' | 'psd', basis?: Basis) {
  if (bytes.length > 64 * 1024 * 1024) throw new Error('源文件超过 64 MiB');
  const page =
    type === 'svg' ? await readSvgLayers(new TextDecoder().decode(bytes), basis) : readPsdLayers(bytes);
  if (page.layers.length < 2) throw new Error('需要分层原稿');
  return page;
}

// Store a material edit at its layer use sites, in unposed document space.
// The original alpha and all unselected samples remain untouched.
export function tint(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  bounds: Pick<Layer, 'x' | 'y' | 'w' | 'h'>,
  page: Pick<Page, 'w' | 'h'>,
  s: Stain,
) {
  let changes = 0;
  const [x0, y0, x1, y1] = s.rect || [0, 0, 1, 1];
  for (let y = 0; y < height; y++) {
    const v = (bounds.y + (bounds.h * (y + 0.5)) / height) / page.h;
    if (v < y0 || v > y1) continue;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (!data[i + 3]) continue;
      const u = (bounds.x + (bounds.w * (x + 0.5)) / width) / page.w;
      if (u < x0 || u > x1) continue;
      if (s.sample && s.sample.rgb.some((c, j) => Math.abs(data[i + j] / 255 - c) > s.sample!.tolerance))
        continue;
      let changed = false;
      for (let c = i; c < i + 3; c++) {
        const old = data[c];
        data[c] *= s.shade;
        changed ||= old !== data[c];
      }
      if (changed) changes++;
    }
  }
  return changes;
}
