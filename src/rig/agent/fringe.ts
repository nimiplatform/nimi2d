import { canvas, pixels } from '../artwork';
import { extractSubject } from '../foreground';
import { fit, spillMarks, type Spill } from './spill';
import { revise, type Active } from '../project';
import { paintEdit } from '../redraw';
import { restPose, poseMesh, hasSurface, type Box, type Layer, type Redraw } from '../rig';
import { rasterize, sleeveSeamRows } from '../seam';
import { Stage, type Figure } from '../stage';

export type FringeLayer = {
  id: string;
  name: string;
  pixels: number;
  bounds: [number, number, number, number];
};

type Subject = NonNullable<ReturnType<typeof extractSubject>>;
type Mark = { pixel: number; texel: number; alpha: number; donor: number };
type Selection = { part: Figure['parts'][number]; marks: Mark[]; info: FringeLayer };

// Only the outside of the figure participates. A transparent opening in
// a prop, a reflection in glass or the inside of a sleeve is not an edge.
function exterior(ink: Uint8ClampedArray, w: number) {
  const n = ink.length / 4;
  const depth = new Uint8Array(n).fill(3),
    queue = new Uint32Array(n);
  let end = 0;
  function visit(p: number) {
    if (depth[p] !== 3) return;
    if (ink[4 * p + 3]) depth[p] = 1;
    else {
      depth[p] = 0;
      queue[end++] = p;
    }
  }
  const around = (i: number, fn: (p: number) => void) => {
    if (i % w) fn(i - 1);
    if ((i + 1) % w) fn(i + 1);
    if (i >= w) fn(i - w);
    if (i < n - w) fn(i + w);
  };
  for (let i = 0; i < n; i++)
    if ((i < w || i >= n - w || !(i % w) || !((i + 1) % w)) && !ink[4 * i + 3]) visit(i);
  for (let j = 0; j < end; j++) around(queue[j], visit);
  const second = (i: number) => {
    if (depth[i] === 3 && ink[4 * i + 3]) depth[i] = 2;
  };
  for (let i = 0; i < n; i++) if (depth[i] === 1) around(i, second);
  return depth;
}

function fringe(source: ImageData, subject: Subject, owner: Uint8Array) {
  const { width: w, height: h, data } = source;
  const { ink } = subject;
  const { background, contrast, tolerance } = subject.paper!;
  const depth = exterior(ink, w);
  const candidates = new Map<number, { alpha: number; donor: number }>();
  const tone = (p: number) => [background(p, 0), background(p, 1), background(p, 2)];
  const local = (i: number, visit: (q: number, dx: number, dy: number) => void) => {
    const x = i % w,
      y = Math.floor(i / w);
    for (let dy = Math.max(-2, -y); dy <= Math.min(2, h - 1 - y); dy++)
      for (let dx = Math.max(-2, -x); dx <= Math.min(2, w - 1 - x); dx++)
        if (dx || dy) visit(i + dx + dy * w, dx, dy);
  };
  let perimeter = 0;
  for (let i = 0; i < depth.length; i++) {
    if (depth[i] === 1) perimeter++;
    if (!owner[i] || !depth[i] || depth[i] > 2 || ink[4 * i + 3] < 128) continue;
    const paper = tone(i),
      d = contrast(4 * i);
    if (d <= tolerance || (data[4 * i] === data[4 * i + 1] && data[4 * i] === data[4 * i + 2])) continue;
    let count = 0,
      best = Infinity,
      alpha = 1,
      donor = 0;
    local(i, (q, dx, dy) => {
      if (owner[q] !== owner[i] || depth[q] <= depth[i] || ink[4 * q + 3] < 224) return;
      if (!ink[4 * (i + Math.round(dx / 2) + Math.round(dy / 2) * w) + 3]) return;
      if (contrast(4 * q) < Math.max(tolerance * 4, d * 2)) return;
      const trial = fit(data, i, q, paper);
      if (trial.alpha > 0.5 || (trial.alpha < 0 && d > tolerance * 4) || trial.error > 2 * tolerance) return;
      count++;
      const score = trial.error + Math.hypot(dx, dy);
      if (score < best) {
        best = score;
        alpha = trial.alpha;
        donor = q;
      }
    });
    if (count >= 2) candidates.set(i, { alpha, donor });
  }

  // A uniform bright rim may be deliberate. Look for repeated, varying
  // overshoots and a real intermediate mixture on the same local stroke.
  let repeated = 0;
  const result = new Map<number, { alpha: number; donor: number }>();
  for (const [i, candidate] of candidates) {
    const paper = tone(i),
      { alpha, donor } = candidate;
    let varied = false,
      transition = false,
      identical = 0;
    local(i, (q) => {
      if (owner[q] !== owner[i]) return;
      if (alpha < 0 && depth[q] && ink[4 * q + 3] && contrast(4 * q) > tolerance) {
        const mix = fit(data, q, donor, paper);
        if (
          mix.alpha > 0 &&
          mix.alpha < 1 &&
          mix.error <= tolerance &&
          paper.some((_, c) => Math.abs(data[4 * q + c] - data[4 * donor + c]) > tolerance)
        )
          transition = true;
      }
      if ((candidates.get(q)?.alpha ?? 1) >= 0) return;
      const difference = Math.max(...paper.map((_, c) => Math.abs(data[4 * i + c] - data[4 * q + c])));
      if (difference === 0) identical++;
      if (difference > 1) varied = true;
    });
    if (alpha < 0 && varied) repeated++;
    if (alpha < 0 ? !transition || (identical > 1 && !varied) : !varied) continue;
    result.set(i, candidate);
  }
  if (repeated * repeated < perimeter) result.clear();
  for (const i of result.keys()) {
    if (
      depth[i] === 2 &&
      ![i - 1, i + 1, i - w, i + w].some(
        (j) => Math.abs((j % w) - (i % w)) <= 1 && depth[j] === 1 && (result.has(j) || ink[4 * j + 3] < 128),
      )
    )
      result.delete(i);
  }
  return result;
}

function select(work: Active, source: HTMLCanvasElement, layers?: string[], spill?: Spill) {
  const {
    parts,
    page: { w, h },
    structure,
  } = work.figure;
  if (layers && (new Set(layers).size !== layers.length || layers.some((id) => !structure.bindings.has(id))))
    throw new Error('请选择本版工程中的图层，每层只选一次。');
  if (
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    !source.width ||
    !source.height ||
    Math.abs((source.width * h) / (w * source.height) - 1) > 0.02
  )
    return { reason: '原画与当前画布尺寸不匹配，请先核对原画。', selections: [] };
  const reference = source.width === w && source.height === h ? source : canvas(w, h);
  if (reference !== source) reference.getContext('2d')!.drawImage(source, 0, 0, w, h);
  const original = pixels(reference);
  const owner = new Uint8Array(w * h),
    blocked = new Uint8Array(w * h);
  const originals = new Map(work.original.page.layers.map((layer) => [layer.id, layer]));
  const area = { x: 0, y: 0, w, h };
  const local = (l: Layer, p: number) => (Math.floor(p / w) - l.y) * l.w + (p % w) - l.x;
  for (const [index, { mesh, joint, layer, map }] of parts.entries()) {
    const xy = poseMesh(mesh, layer, joint, restPose(structure.motion), structure.motion.leftCorrection);
    rasterize(
      { mesh, xy, image: pixels(map) },
      area,
      w,
      h,
      (p, texel) => {
        // A previously covered surface could show through after the change.
        if ((owner[p] && owner[p] !== index + 1) || texel !== local(layer, p)) blocked[p] = 1;
        owner[p] = index + 1;
      },
      1,
    );
  }
  const subject = spill ? undefined : extractSubject(original, { regions: owner });
  const sampled =
    spill && spillMarks(original, owner, parts.findIndex((p) => p.layer.id === layers?.[0]) + 1, spill);
  const paper = sampled?.paper ?? subject?.paper;
  if (!paper) return { reason: '没有可确认的原画底色，已保留现有透明度。', selections: [] };
  const { background, tolerance } = paper;
  const marks = sampled?.marks ?? fringe(original, subject!, owner);
  const selections: Selection[] = [];
  for (const [index, part] of parts.entries()) {
    const { layer, map, joint } = part,
      { id, name } = layer;
    if ((layers && !layers.includes(id)) || part.lens || !hasSurface(joint.role)) continue;
    const basis = originals.get(id);
    if (
      !basis ||
      layer.w !== map.width ||
      layer.h !== map.height ||
      basis.w !== basis.texture.width ||
      basis.h !== basis.texture.height ||
      ![layer.x, layer.y, basis.x, basis.y].every(Number.isInteger)
    )
      continue;
    // A one-pixel change in the sleeve's outside width can alter the
    // shoulder weights even when the edited texel never touches the torso.
    const pinned = joint.seam && new Set(sleeveSeamRows.map((v) => Math.floor(v * layer.h)));
    const list: Mark[] = [];
    let current: Uint8ClampedArray | undefined,
      raw: Uint8ClampedArray | undefined,
      saved: Uint8ClampedArray | undefined;
    let left = w,
      top = h,
      right = 0,
      bottom = 0;
    // Keep the artist's raw texture and any later tint. Reusing an old
    // donor colour beside a hand-painted contour would introduce a seam.
    const unchanged = (p: number, sample = false) => {
      const x = p % w,
        y = Math.floor(p / w);
      if (x < basis.x || y < basis.y || x >= basis.x + basis.w || y >= basis.y + basis.h) return false;
      current ??= pixels(map).data;
      raw ??= map === layer.texture ? current : pixels(layer.texture).data;
      saved ??= layer.texture === basis.texture ? raw : pixels(basis.texture).data;
      const i = local(layer, p) * 4,
        j = local(basis, p) * 4;
      const alpha = current[i + 3] / 255;
      if (alpha < 0.5 || current[i + 3] !== saved[j + 3] || (sample && alpha !== 1)) return false;
      for (let c = 0; c < 3; c++) {
        const composed = current[i + c] * alpha + background(p, c) * (1 - alpha);
        if (
          current[i + c] !== saved[j + c] ||
          raw[i + c] !== saved[j + c] ||
          Math.abs(composed - original.data[4 * p + c]) > tolerance
        )
          return false;
      }
      return true;
    };
    for (const [p, mark] of marks) {
      if (owner[p] !== index + 1 || blocked[p] || blocked[mark.donor]) continue;
      const x = p % w,
        y = Math.floor(p / w);
      if (pinned?.has(y - layer.y) || !unchanged(p) || !unchanged(mark.donor, !!spill)) continue;
      list.push({ pixel: p, texel: local(layer, p), ...mark });
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
    if (list.length)
      selections.push({
        part,
        marks: list,
        info: { id, name, pixels: list.length, bounds: [left, top, right - left, bottom - top] },
      });
  }
  return { selections, original };
}

export function inspectFringe(work: Active, source: HTMLCanvasElement, layers?: string[]): FringeLayer[] {
  return select(work, source, layers)
    .selections.map((s) => s.info)
    .sort((a, b) => b.pixels - a.pixels);
}

function sameGeometry(before: Figure, after: Figure) {
  const same = (a?: ArrayLike<number>, b?: ArrayLike<number>) => {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  return before.parts.every(({ layer, mesh, joint }, i) => {
    const next = after.parts[i];
    return (
      next?.layer.id === layer.id &&
      same(mesh.rest, next.mesh.rest) &&
      same(mesh.uv, next.mesh.uv) &&
      same(mesh.triangles, next.mesh.triangles) &&
      same(joint.seam, next.joint.seam) &&
      same(joint.pivot, next.joint.pivot)
    );
  });
}

function detail(marks: Mark[], w: number) {
  const tiles = new Map<string, { x: number; y: number; n: number }>();
  for (const { pixel } of marks) {
    const x = pixel % w,
      y = Math.floor(pixel / w);
    const key = Math.floor(x / 96) + ',' + Math.floor(y / 80);
    const tile = tiles.get(key) ?? { x: 0, y: 0, n: 0 };
    tile.x += x;
    tile.y += y;
    tile.n++;
    tiles.set(key, tile);
  }
  const best = [...tiles.values()].reduce((a, b) => (a.n > b.n ? a : b));
  return [best.x / best.n, best.y / best.n];
}

async function compare(before: Figure, after: Figure, selections: Selection[], area?: Box) {
  const sheet = canvas(1152, 40 + 254 * selections.length),
    g = sheet.getContext('2d')!;
  // Reuse exactly these samples in the author's resizable comparison.
  const panels = selections.map(() => [] as [number, number, number, number][]);
  g.fillStyle = '#1c2027';
  g.fillRect(0, 0, sheet.width, sheet.height);
  g.fillStyle = '#f5f5f7';
  g.font = '17px sans-serif';
  g.textAlign = 'center';
  for (const [i, title] of ['深底 · 当前', '深底 · 候选', '浅底 · 当前', '浅底 · 候选'].entries())
    g.fillText(title, 144 + i * 288, 27);
  const surface = canvas(1, 1),
    stage = new Stage(surface);
  try {
    for (const [index, figure] of [before, after].entries()) {
      stage.load(figure);
      stage.draw(restPose(figure.structure.motion));
      const { w, h } = figure.page;
      for (const [row, { marks, info }] of selections.entries()) {
        const [x, y] = area ? [area.x + area.w / 2, area.y + area.h / 2] : detail(marks, w);
        const scale = area ? Math.min(286 / area.w, 218 / area.h) : 2;
        const dx = 143 / scale,
          dy = 109 / scale;
        const top = 40 + row * 254;
        for (const [k, color] of ['#18212a', '#f3ece4'].entries()) {
          const left = 288 * (2 * k + index);
          const destination: [number, number, number, number] = [left, top, 286, 218];
          panels[row][2 * k + index] = destination;
          g.fillStyle = color;
          g.fillRect(...destination);
          g.drawImage(
            surface,
            ((x - dx) * surface.width) / w,
            ((y - dy) * surface.height) / h,
            (2 * dx * surface.width) / w,
            (2 * dy * surface.height) / h,
            ...destination,
          );
        }
        if (!index) {
          g.fillStyle = '#f5f5f7';
          g.fillText(
            info.name + (area ? ' · 框选内调整 ' : '（局部） · 全层候选 ') + info.pixels + ' 像素',
            576,
            top + 242,
            1110,
          );
        }
      }
    }
  } finally {
    stage.dispose();
  }
  const blob = await new Promise<Blob | null>((resolve) => sheet.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('无法生成亮边对照图。');
  return { sample: new Uint8Array(await blob.arrayBuffer()), panels };
}

export async function previewSpill(work: Active, source: HTMLCanvasElement, id: string, request: Spill) {
  const result = await previewFringe(work, source, [id], request);
  return { ...result, count: result.layers[0].pixels };
}

export async function previewFringe(
  work: Active,
  source: HTMLCanvasElement,
  layers: string[],
  spill?: Spill,
) {
  if (spill && layers.length !== 1) throw new Error('去底色时请只选择一个图层。');
  if (!layers.length || layers.length > 4) throw new Error('一次请选择 1 至 4 个图层查看亮边对照。');
  const { selections, original, reason } = select(work, source, layers, spill);
  if (!original) throw new Error(reason);
  const edits: Redraw[] = [],
    ordered: Selection[] = [];
  for (const id of layers) {
    const selected = selections.find((s) => s.info.id === id);
    if (!selected)
      throw new Error(
        spill
          ? '没找到连着背景的混色。请确认前景是未改动的实色，或换一处背景取样。'
          : id + ' 没有可确认且未改动的外缘亮晕，请检查选择或保留原样。',
      );
    const {
      part: { layer },
      marks,
    } = selected;
    const image = pixels(layer.texture);
    for (const { texel, donor, alpha } of marks) {
      image.data.set(original.data.subarray(4 * donor, 4 * donor + 3), 4 * texel);
      // Keep texel occupancy for the editable topology and its UVs.
      image.data[4 * texel + 3] = Math.max(1, Math.round(255 * alpha));
    }
    const texture = canvas(image.width, image.height);
    texture.getContext('2d')!.putImageData(image, 0, 0);
    const binding = work.figure.structure.bindings.get(id)!;
    edits.push(await paintEdit({ ...layer, texture }, layer, binding));
    ordered.push(selected);
  }
  const next = await revise(work, edits);
  if (!sameGeometry(work.figure, next.figure)) throw new Error('这些亮边会影响网格或接缝，请改选其他图层。');
  if (spill) {
    const issue = next.figure.issues.find((note) => !work.figure.issues.includes(note));
    if (issue) throw new Error(issue);
  }
  const { sample, panels } = await compare(work.figure, next.figure, ordered, spill?.area);
  return { sample, layers: ordered.map((s) => s.info), edits, panels, next };
}
