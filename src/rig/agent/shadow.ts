import { canvas, encodePNG, pixels } from '../artwork';
import { hasBackdrop } from '../backdrop';
import { extractSubject, tolerance } from '../foreground';
import { revise, type Active } from '../project';
import { makeRedraw, paintEdit } from '../redraw';
import { poseMesh, restPose, supportsSide, type Box, type Point, type Redraw } from '../rig';
import { rasterize } from '../seam';
import { Stage, type Figure } from '../stage';

export type ShadowChoice = {
  mode: 'lift' | 'remove';
  layers: string[];
  area: Box;
  paper: Point;
  shadow: Point;
  keep: Point[];
};

const rgb = [0, 1, 2];
const locked = 4;
const uncertain = '投影和需要保留的笔触连在一起。请避开鞋面、薄纱和底座重新框选。';

// Occupancy is a bit per selected layer. Padding underneath another cut
// participates in the same edit, never in a second application of the shade.
function selection(work: Active, layers: string[]) {
  const { parts, page: { w, h }, structure } = work.figure;
  const owners = new Uint8Array(w * h);
  const selected = layers.map((id) => {
    const part = parts.find((p) => p.layer.id === id);
    const original = work.original.page.layers.find((l) => l.id === id);
    if (!part || !original || !supportsSide(part.joint.role))
      throw new Error('请选原稿里带有投影的腿部、手臂或衣袖。');
    const { layer, map } = part;
    if (
      layer.w !== map.width || layer.h !== map.height ||
      !Number.isInteger(layer.x) || !Number.isInteger(layer.y) ||
      layer.x !== original.x || layer.y !== original.y ||
      layer.w !== original.texture.width || layer.h !== original.texture.height
    ) throw new Error('图层已调色、缩放或移动，请保留当前笔触。');
    const image = pixels(layer.texture);
    return {
      layer, image, displayed: map === layer.texture ? image.data : pixels(map).data,
      before: original.texture === layer.texture ? image.data : pixels(original.texture).data,
      local: (p: number) => (Math.floor(p / w) - layer.y) * layer.w + p % w - layer.x,
    };
  });
  const pose = restPose(structure.motion);
  const frame = { x: 0, y: 0, w, h };
  for (const { layer, joint, mesh, map } of parts) {
    const i = layers.indexOf(layer.id);
    const item = selected[i];
    const xy = poseMesh(mesh, layer, joint, pose, structure.motion.leftCorrection);
    const image = item?.image ?? pixels(map);
    rasterize({ mesh, image, xy }, frame, w, h, (p, t) => {
      if (!item || t !== item.local(p)) owners[p] |= locked;
      else owners[p] |= 1 << i;
    }, 1);
  }
  return { selected, owners };
}

// The requested box and all points are in artwork pixels. Estimate a
// tint only where the clear paper and the sample agree on a darkening.
export function shadowMask(
  source: ImageData, owners: Uint8Array, choice: ShadowChoice,
) {
  const { width: w, height: h, data } = source;
  const { area: { x, y, w: width, h: height }, keep, shadow, paper, layers } = choice;
  const right = x + width, bottom = y + height;
  if (
    keep.length !== layers.length ||
    ![x, y, width, height].every(Number.isInteger) ||
    x < 0 || y < 0 || right > w || bottom > h || width < 3 || height < 3 ||
    [paper, shadow, ...keep].some(([u, v]) =>
      !Number.isInteger(u) || !Number.isInteger(v) || u < x || u >= right || v < y || v >= bottom)
  ) throw new Error('请框住完整投影和空白背景，并按顺序为一到两个图层各选一处保留笔触。');
  const sheet = extractSubject(source, { regions: owners })?.paper;
  if (!sheet) throw new Error('无法确认原画底色。请保留透明原稿或已有场景。');
  const { background, tolerance, contrast } = sheet;
  const idx = ([u, v]: Point) => v * w + u;
  const seed = idx(shadow);
  const shade = (p: number, c: number) => background(p, c) - data[4 * p + c];
  const strength = (p: number) => Math.max(...rgb.map(c => shade(p, c)));
  const clear = (p: number) => !owners[p] && contrast(4 * p) <= tolerance;
  const active = (p: number) => owners[p] !== 0 && !(owners[p] & locked);
  if (!clear(idx(paper))) throw new Error('请在图层外的空白原纸上取底色。');
  if (!active(seed) || strength(seed) <= 2 * tolerance)
    throw new Error('请在所选图层的投影中取较深的一点，避开鞋和轮廓。');
  if (keep.some((p, i) => owners[idx(p)] !== (1 << i)))
    throw new Error('请按图层顺序，在每层独立可见的实物上各选一个保留点。');
  const neighbors = [-1, 1, -w, w, -w - 1, -w + 1, w - 1, w + 1];
  const around = (p: number, visit: (q: number) => void) => {
    const u = p % w, v = Math.floor(p / w);
    if (u > x) visit(p - 1);
    if (u + 1 < right) visit(p + 1);
    if (v > y) visit(p - w);
    if (v + 1 < bottom) visit(p + w);
  };
  const smooth = (p: number, q: number) =>
    rgb.every(c => Math.abs(data[4 * p + c] - data[4 * q + c]) <= 2 * tolerance);
  const state = new Uint8Array(w * h);
  const queue = new Uint32Array(width * height);
  let end = 0;
  function expose(p: number) {
    if (state[p] || !clear(p)) return;
    state[p] = 1;
    queue[end++] = p;
  }
  expose(idx(paper));
  for (let i = 0; i < end; i++) around(queue[i], expose);

  const axis = rgb.map(c => shade(seed, c));
  const norm = axis.reduce((sum, v) => sum + v * v, 0);
  const mask = new Uint8Array(w * h);
  end = 0;
  let contact = false, nearSeed = 0;
  const tones = new Set<number>();
  function include(p: number) {
    if (state[p] || !owners[p]) return;
    state[p] = 2;
    const scale = rgb.reduce((s, c) => s + shade(p, c) * axis[c], 0) / norm;
    if (scale <= 0 || rgb.some(c => shade(p, c) < -tolerance ||
      Math.abs(shade(p, c) - scale * axis[c]) > tolerance)) return;
    // The least opacity that can reproduce the original on this paper
    // without requiring negative pigment. The source opacity is unknown.
    const alpha = Math.max(...rgb.map(c => shade(p, c) / Math.max(1, background(p, c))));
    if (alpha <= 0 || alpha > 0.5) return;
    if (!active(p)) throw new Error('投影还连着其他图层，请同时选择承载这片投影的两个原层。');
    mask[p] = Math.ceil(alpha * 255);
    tones.add(Math.floor(strength(p) / tolerance));
    if (Math.abs(strength(p) - strength(seed)) <= tolerance) nearSeed++;
    queue[end++] = p;
  }
  include(seed);
  for (let i = 0; i < end; i++) {
    const p = queue[i], u = p % w, v = Math.floor(p / w);
    if (u === x || u === right - 1 || v === y || v === bottom - 1)
      throw new Error('和投影相连的颜色延伸到了框外，请留一圈背景并避开薄纱。');
    around(p, (q) => {
      if (!smooth(p, q)) return;
      if (state[q] === 1) contact = true;
      else include(q);
    });
  }
  if (!contact || tones.size < 3 || nearSeed >= 0.9 * end)
    throw new Error('选区内没有从原纸逐渐变深的软影。请检查是否选中了实物或底座。');
  const covered = queue.slice(0, end);

  // Preserve weak material entering the selection. Averaging the local
  // residual distinguishes a sustained tint from isolated paper noise.
  state.fill(0);
  end = 0;
  function tinted(p: number) {
    if (owners[p]) return true;
    const u = p % w, v = Math.floor(p / w), sum = [0, 0, 0];
    let count = 0;
    for (let j = Math.max(0, v - 2); j <= Math.min(h - 1, v + 2); j++)
      for (let i = Math.max(0, u - 2); i <= Math.min(w - 1, u + 2); i++) {
        const q = j * w + i;
        if (owners[q]) continue;
        for (let c = 0; c < 3; c++) sum[c] += shade(q, c);
        count++;
      }
    return sum.some(s => Math.abs(s) > tolerance * Math.sqrt(count));
  }
  function protect(p: number, border = false) {
    if (state[p] || !tinted(p)) return;
    if (mask[p]) throw new Error(uncertain);
    // Small chroma fringes along a clear boundary do not establish the
    // presence of another garment. A sustained weak strip away from
    // that boundary can be translucent fabric and must stay untouched.
    if (border && contrast(4 * p) <= 2 * tolerance) {
      const u = p % w, v = Math.floor(p / w);
      for (let j = Math.max(0, v - 2); j <= Math.min(h - 1, v + 2); j++)
        for (let i = Math.max(0, u - 2); i <= Math.min(w - 1, u + 2); i++)
          if (contrast(4 * (j * w + i)) > 2 * tolerance) return;
      const step = p % w === x || p % w === right - 1 ? w : 1;
      const entering = (q: number) => q >= 0 && q < owners.length && (owners[q] || contrast(4 * q) > tolerance / 2);
      if (entering(p) && entering(p - step) && entering(p + step))
        throw new Error('框边有难以区分的浅色笔触，请避开薄纱或浅色衣物再圈选。');
    }
    state[p] = 1;
    queue[end++] = p;
  }
  for (const point of keep) protect(idx(point));
  for (let u = x; u < right; u++) {
    protect(y * w + u, true);
    protect((bottom - 1) * w + u, true);
  }
  for (let v = y; v < bottom; v++) {
    protect(v * w + x, true);
    protect(v * w + right - 1, true);
  }
  for (let i = 0; i < end; i++) {
    const p = queue[i];
    around(p, q => { if (smooth(p, q)) protect(q); });
  }

  // Keep one filtering footprint around ink. Take the boundary from
  // one snapshot so the protection does not spread through the shade.
  const boundary = covered.filter(p => neighbors.some(d => owners[p + d] && !mask[p + d]));
  for (const p of boundary) mask[p] = 0;
  if (!mask[seed]) throw new Error('取样点太靠近轮廓，请在投影内侧选点。');
  return { mask, points: covered.filter(p => mask[p] !== 0), background };
}

function preview(before: Figure, after: Figure, source: HTMLCanvasElement, choice: ShadowChoice, overlay: HTMLCanvasElement) {
  const { x, y, w, h } = choice.area;
  const width = 560, height = 232;
  const sheet = canvas(width * 2, 3 * (height + 36)), g = sheet.getContext('2d')!;
  const scale = Math.min(width / w, height / h);
  const frame = (row: number, col: number, label: string, color: string, image: HTMLCanvasElement) => {
    const left = col * width, top = row * (height + 36);
    g.fillStyle = '#202731';
    g.fillRect(left, top, width, height + 36);
    g.fillStyle = 'white';
    g.font = '600 16px sans-serif';
    g.fillText(label, left + 12, top + 23, width - 20);
    g.fillStyle = color;
    g.fillRect(left, top + 36, width, height);
    const sx = image.width / before.page.w, sy = image.height / before.page.h;
    g.drawImage(image, x * sx, y * sy, w * sx, h * sy, left + (width - w * scale) / 2,
      top + 36 + (height - h * scale) / 2, w * scale, h * scale);
  };
  frame(0, 0, '原画 · 左上 (' + x + ', ' + y + ')   ' + w + ' × ' + h + ' px', '#202731', source);
  frame(0, 1, '粉色为调整范围 · 数字为各层保留点', '#202731', overlay);
  const pins = [choice.paper, choice.shadow, ...choice.keep];
  g.save();
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  pins.forEach(([u, v], i) => {
    const a = width + (width - w * scale) / 2 + (u + 0.5 - x) * scale;
    const b = 36 + (height - h * scale) / 2 + (v + 0.5 - y) * scale;
    g.fillStyle = '#10232f';
    g.beginPath();
    g.arc(a, b, 12, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = 'white';
    g.stroke();
    g.fillStyle = 'white';
    g.fillText(i === 0 ? '纸' : i === 1 ? '影' : String(i - 1), a, b + 1);
  });
  g.restore();
  const surface = canvas(1, 1), stage = new Stage(surface);
  try {
    for (const [col, figure] of [before, after].entries()) {
      stage.load(figure);
      stage.focus('page');
      stage.draw(restPose(figure.structure.motion));
      const label = !col ? '当前' : choice.mode === 'lift' ? '保留半透明投影' : '移除投影';
      frame(1, col, '深底 · ' + label, '#171e29', surface);
      frame(2, col, '浅底 · ' + label, '#f8f4f1', surface);
    }
    if (surface.getContext('webgl2')?.isContextLost()) throw new Error('投影预览中断，请重新检查。');
  } finally {
    stage.dispose();
  }
  return sheet;
}

export async function previewShadow(work: Active, source: HTMLCanvasElement, choice: ShadowChoice) {
  const { layers, mode } = choice;
  const f = work.figure, { w, h } = f.page;
  if (mode !== 'lift' && mode !== 'remove') throw new Error('请选择移除或保留半透明投影。');
  if (work.doc.kind !== 'psd' || !work.doc.generated || hasBackdrop(work) || w !== source.width || h !== source.height)
    throw new Error('需要和原画像素对齐的分区稿，请先确认图层和背景。');
  if (!layers.length || layers.length > 2 || new Set(layers).size !== layers.length)
    throw new Error('请选择一到两个原稿图层。');
  const { selected, owners } = selection(work, layers);
  const original = pixels(source);
  const { mask, points, background } = shadowMask(original, owners, choice);
  const front = selected.map(s => f.structure.order.indexOf(s.layer.id));
  for (const [i, { image, local }] of selected.entries())
    if (image.data[4 * local(choice.keep[i][1] * w + choice.keep[i][0]) + 3] !== 255)
      throw new Error('请在实物上选择不透明的保留点。');
  const edits: Redraw[] = [];
  const affected = [];
  for (const [i, { layer, before, displayed, image, local }] of selected.entries()) {
    let count = 0;
    for (const p of points) {
      if (!(owners[p] & (1 << i))) continue;
      const t = local(p) * 4;
      for (let c = 0; c < 4; c++)
        if (image.data[t + c] !== before[t + c] || displayed[t + c] !== before[t + c])
          throw new Error('投影范围内有后来的修改，请保留已改过的笔触。');
      if (owners[p] !== 3 || front[i] > front[1 - i]) {
        const alpha = image.data[t + 3] / 255;
        for (const c of rgb) {
          const value = image.data[t + c] * alpha + background(p, c) * (1 - alpha);
          if (Math.abs(value - original.data[4 * p + c]) > tolerance)
            throw new Error('投影范围与原画不符，请检查图层和取样位置。');
        }
      }
      image.data.fill(0, t, t + 4);
      count++;
    }
    if (!count) throw new Error('没有触及「' + layer.name + '」，请只选择含同一片投影的图层。');
    const texture = canvas(image.width, image.height);
    texture.getContext('2d')!.putImageData(image, 0, 0);
    const edit = await paintEdit({ ...layer, texture }, layer, f.structure.bindings.get(layer.id)!);
    edit.keepGrid = true;
    edits.push(edit);
    affected.push({ id: layer.id, pixels: count });
  }

  let x = w, y = h, right = 0, bottom = 0, overlapPixels = 0, opacity = 0;
  for (const p of points) {
    const u = p % w, v = Math.floor(p / w);
    x = Math.min(x, u);
    right = Math.max(right, u + 1);
    y = Math.min(y, v);
    bottom = Math.max(bottom, v + 1);
    if (owners[p] === 3) overlapPixels++;
    opacity += mask[p] / 255;
  }
  const width = right - x, height = bottom - y;
  const bounds: [number, number, number, number] = [x, y, width, height];
  let shadowLayer: string | undefined;
  let paperError = 0;
  if (mode === 'lift') {
    const texture = canvas(width, height);
    const g = texture.getContext('2d')!, paint = g.createImageData(width, height);
    const at = (p: number) => 4 * ((Math.floor(p / w) - y) * width + p % w - x);
    for (const p of points) {
      const i = at(p);
      paint.data[i + 3] = mask[p];
      for (let c = 0; c < 3; c++) {
        const tone = background(p, c);
        paint.data[i + c] = tone + (original.data[4 * p + c] - tone) * 255 / mask[p];
      }
    }
    g.putImageData(paint, 0, 0);
    const rendered = pixels(texture).data;
    for (const p of points) {
      for (let c = 0; c < 3; c++) {
        const tone = background(p, c);
        const v = tone + (rendered[at(p) + c] - tone) * mask[p] / 255;
        paperError = Math.max(paperError, Math.abs(v - original.data[4 * p + c]));
      }
    }
    if (paperError > tolerance) throw new Error('投影颜色无法还原，请保留原画。');
    shadowLayer = 'p' + (1 + Math.max(...f.page.layers.map(l => Number(l.id.slice(1)))));
    const layer = { id: shadowLayer, name: '投影', x, y, w: width, h: height, texture };
    const addition = await makeRedraw(layer, layer, { role: 'stationary' }, true, true, {
      anchor: f.structure.order[0],
      position: 'back',
    });
    addition.scenePiece = true;
    edits.push(addition);
  }
  const next = await revise(work, edits);
  // Only triangles that carried the removed shadow may disappear. The
  // retained surfaces keep their authored coordinates and their bindings.
  for (const { layer, mesh } of f.parts) {
    const after = next.figure.parts.find(p => p.layer.id === layer.id)?.mesh;
    if (!after || mesh.rest.length !== after.rest.length ||
      mesh.rest.some((v, i) => v !== after.rest[i] || mesh.uv[i] !== after.uv[i]))
      throw new Error('处理会影响已有的绑定，请保留当前动作。');
  }
  const issue = next.figure.issues.find(i => !f.issues.includes(i));
  if (issue) throw new Error(issue);
  const overlay = canvas(w, h);
  for (const p of points) original.data.set([250, 65, 103, 255], 4 * p);
  overlay.getContext('2d')!.putImageData(original, 0, 0);
  const sample = await encodePNG(preview(f, next.figure, source, choice, overlay));
  return {
    next, sample: new Uint8Array(await sample.arrayBuffer()), layers: affected,
    bounds, pixels: points.length, overlapPixels,
    ...(shadowLayer && { shadowLayer, meanOpacity: opacity / points.length, paperError }),
  };
}
