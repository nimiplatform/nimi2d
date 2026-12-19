import { canvas, pixels, svgLayerBounds } from './artwork';
import { pack } from './document';
import { extendInk } from './occlusion';
import { revise, type Active } from './project';
import { makeRedraw } from './redraw';
import { canFollow, poseMesh, restPose, sample, type Operation, type Role } from './rig';
import { rasterize } from './seam';
import type { Figure } from './stage';

function opaque(data: Uint8ClampedArray) {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
  return true;
}

// A later touch-up or rebind does not erase an accepted background.
export function addedBackdrop({ page, figure, textures }: Active, id: string) {
  const added = figure.structure.additions.get(id);
  if (added?.settings.role !== 'stationary' || added.insert?.position !== 'back') return false;
  const [x, y, w, h] = added.bounds;
  return !x && !y && w === page.w && h === page.h && opaque(pixels(textures.get(added.digest)!).data);
}

export function hasBackdrop(work: Active) {
  const { page, figure } = work;
  const { w, h } = page;
  for (const id of figure.structure.additions.keys()) if (addedBackdrop(work, id)) return true;
  return figure.parts.some(
    ({ layer, joint }) =>
      joint.role === 'stationary' &&
      !layer.x &&
      !layer.y &&
      layer.w === w &&
      layer.h === h &&
      opaque(pixels(layer.texture).data),
  );
}

function atRest(
  figure: Figure,
  paint: (p: number, data: Uint8ClampedArray, offset: number, role: Role, id: string) => void,
) {
  const {
    page: { w, h },
    structure: { motion },
  } = figure;
  const pose = restPose(motion);
  for (const { mesh, layer, joint, map } of figure.parts) {
    const image = pixels(map);
    const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    rasterize(
      { mesh, xy, image },
      { x: 0, y: 0, w, h },
      w,
      h,
      (p, texel) => paint(p, image.data, 4 * texel, joint.role, layer.id),
      1,
    );
  }
}

// Use the cut that was extracted from the painting. An arm shortened
// later must not leave its old outline on the stationary image.
function subject(figure: Figure) {
  const ink = new Uint8ClampedArray(figure.page.w * figure.page.h * 4);
  atRest(figure, (p, data, j) => {
    const i = 4 * p,
      a = data[j + 3],
      b = ink[i + 3] * (1 - a / 255);
    for (let c = 0; c < 3; c++) ink[i + c] = (data[j + c] * a + ink[i + c] * b) / (a + b);
    ink[i + 3] = a + b;
  });
  return ink;
}

// Each connected piece must reach the original subject and have real
// visible material of its own. Existing scenery can hide it but cannot
// establish contact with the character.
function checkPieces(
  scene: ImageData,
  ink: Uint8ClampedArray,
  figure: Figure,
  queue: Uint32Array,
  follow?: string,
  inFrontOf?: string,
) {
  const { data, width: w, height: h } = scene;
  const front = new Uint8Array(w * h);
  const depth = figure.structure.order.indexOf(inFrontOf ?? '');
  if (inFrontOf !== undefined && depth < 0) throw new Error('请指定静物要挡住的现有图层。');
  const lower = new Set(figure.structure.order.slice(0, depth + 1));
  const protect = inFrontOf ? new Uint8Array(w * h) : undefined;
  const occluded = 1,
    actor = 2,
    visited = 3;
  atRest(figure, (p, rgba, j, role, id) => {
    const parent = follow ? follow === id : role !== 'stationary' && role !== 'fixed';
    front[p] = parent && rgba[j + 3] >= 128 && ink[4 * p + 3] >= 128 ? actor : occluded;
    // The soft edge of an upper hand still needs the same backing as
    // the palm. Only a fully opaque upper stroke can hide lower artwork.
    if (protect && (lower.has(id) || rgba[j + 3] === 255)) protect[p] = lower.has(id) ? 1 : 0;
  });
  for (let i = 0; i < front.length; i++) {
    if (front[i] === visited) continue;
    if (!data[4 * i + 3]) {
      if (follow) data.fill(0, 4 * i, 4 * i + 4);
      continue;
    }
    let count = 0,
      touch = false,
      visible = false;
    const visit = (p: number) => {
      if (front[p] === actor) touch = true;
      if (front[p] === visited || !data[4 * p + 3]) return;
      // Moving ink must never carry a copy of an eye, a prior touch-up
      // or a stroke that the artist removed from the original.
      if (front[p] || ink[4 * p + 3]) {
        // A foreground piece may extend behind an opaque hand above it.
        // Never cover visible lower paint at rest or borrow a character pixel.
        if (follow) data.fill(0, 4 * p, 4 * p + 4);
        else if (protect) {
          if (!front[p]) protect[p] = 1;
          // Exclude the original character as a colour source. Wait
          // until after completion to cut the protected silhouette.
          ink[4 * p + 3] = 255;
        }
      } else if (data[4 * p + 3] >= 128) visible = true;
      front[p] = visited;
      queue[count++] = p;
    };
    visit(i);
    for (let k = 0; k < count; k++) {
      const p = queue[k];
      if (p % w) visit(p - 1);
      if (p % w < w - 1) visit(p + 1);
      if (p >= w) visit(p - w);
      if (p + w < front.length) visit(p + w);
    }
    if (!visible) throw new Error('选区中有完全被挡住的部分，请圈出原画中可见的物件。');
    if (!touch)
      throw new Error(
        follow
          ? '选区中有未接触跟随部位的笔触，请检查位置和轮廓。'
          : '选区中有未接触角色的部分，请检查物件位置和轮廓。',
      );
  }
  return protect;
}

// A fitted cut copies most opaque colours exactly. Synthetic details and
// blended edges may differ. The production record owns source identity.
function matchesSubject({ data }: ImageData, ink: Uint8ClampedArray) {
  let match = 0,
    solid = 0;
  for (let p = 0; p < ink.length; p += 4) {
    if (ink[p + 3] !== 255) continue;
    solid++;
    if (data[p] === ink[p] && data[p + 1] === ink[p + 1] && data[p + 2] === ink[p + 2]) match++;
  }
  return match * 2 > solid;
}

// A missing stroke can have been restored from the source since the
// original cut. Keep the old silhouette, and exclude the recovered ink
// from the backdrop only where an opaque moving layer now carries it.
function recoveredInk(work: Active, scene: ImageData, ink: Uint8ClampedArray) {
  const { figure } = work;
  const { redraws, additions } = figure.structure;
  const parts = figure.parts.filter(
    ({ layer, joint, map }) =>
      canFollow(joint.role) &&
      redraws.has(layer.id) &&
      !additions.has(layer.id) &&
      map === layer.texture &&
      map.width === layer.w &&
      map.height === layer.h &&
      Number.isInteger(layer.x) &&
      Number.isInteger(layer.y) &&
      (joint.width ?? 1) === 1,
  );
  const restored = new Set<string>();
  atRest({ ...figure, parts }, (p, rgba, j, _role, id) => {
    const i = 4 * p;
    if (ink[i + 3] || rgba[j + 3] !== 255) return;
    for (let c = 0; c < 3; c++) if (rgba[j + c] !== scene.data[i + c]) return;
    ink[i + 3] = 255;
    restored.add(id);
  });
  return [...restored];
}

function completeScene(scene: ImageData, work: Active, piece = false, inFrontOf?: string) {
  const ink = subject(work.original);
  const { width: w, height: h, data } = scene;
  const distance = new Int16Array(w * h).fill(-1),
    queue = new Uint32Array(w * h);
  const alpha = (i: number) => ink[4 * i + 3];
  const aligned = matchesSubject(scene, ink);
  const protect = piece ? checkPieces(scene, ink, work.figure, queue, undefined, inFrontOf) : undefined;
  const restored = !piece && work.doc.generated && work.doc.kind === 'psd'
    ? recoveredInk(work, scene, ink) : undefined;
  let end = 0;
  for (let i = 0; i < distance.length; i++) {
    if (!data[4 * i + 3]) {
      // Block propagation through the outside and through intentional holes.
      distance[i] = -2;
      data.fill(0, 4 * i, 4 * i + 3);
      continue;
    }
    // Leave a one-pixel margin to exclude traces along the original edge.
    if (
      !alpha(i) &&
      !(i % w && alpha(i - 1)) &&
      !(i % w < w - 1 && alpha(i + 1)) &&
      !alpha(i - w) &&
      !alpha(i + w)
    ) {
      distance[i] = 0;
      queue[end++] = i;
    }
  }
  if (!end) throw new Error(piece ? '选区内没有足够的可见笔触供补画。' : '没有足够的可见背景供补画。');
  if (!aligned) throw new Error('原画与分层主体不符，请核对制作记录。');
  const donors = end;
  const visit = (i: number, from: number) => {
    if (distance[i] !== -1) return;
    distance[i] = distance[from] + 1;
    if (distance[i] < 0) throw new Error('遮挡区域过长，请分开圈选物件。');
    queue[end++] = i;
  };
  for (let k = 0; k < end; k++) {
    const i = queue[k];
    if (i % w) visit(i - 1, i);
    if (i % w < w - 1) visit(i + 1, i);
    visit(i - w, i);
    visit(i + w, i);
  }
  if (piece && distance.includes(-1)) throw new Error('选区中有缺少可见笔触的部分，无法补全遮挡。');
  const original = data.slice();
  const hidden = queue.subarray(donors, end);
  extendInk(scene, distance, hidden);
  for (const i of hidden) {
    if (protect?.[i]) {
      // Clipping first can disconnect a visible support from the paint
      // under a hand. Authored holes were excluded from the fill itself.
      data.fill(0, 4 * i, 4 * i + 4);
      continue;
    }
    const a = alpha(i) / 255;
    if (a === 1) continue;
    // Remove only the character's contribution at an antialiased edge.
    for (let j = 4 * i; j < 4 * i + 3; j++) {
      const residual = Math.max(0, Math.min(1 - a, (original[j] - a * ink[j]) / 255));
      data[j] = 255 * residual + a * data[j];
    }
  }
  return restored;
}

export async function addBackdrop(work: Active, source: HTMLCanvasElement): Promise<Active> {
  const { w, h } = work.page;
  if (source.width !== w || source.height !== h) throw new Error('原画与工程的画幅不一致。');
  if (hasBackdrop(work)) throw new Error('工程里已有背景图层。');
  const scene = pixels(source);
  if (!opaque(scene.data)) throw new Error('原画含有透明区域，无法还原完整背景。');
  const backdropUnder = completeScene(scene, work);
  return insertScene(work, scene, { backdropUnder });
}

export async function addScenePiece(
  work: Active,
  source: HTMLCanvasElement,
  name: string,
  path: string,
  inFrontOf?: string,
): Promise<Active> {
  const scene = cutSource(work, source, name, path);
  completeScene(scene, work, true, inFrontOf);
  return insertScene(work, scene, { name: name.trim(), inFrontOf });
}

// Sample only the support and its one-pixel contact line, in artwork pixels.
// A hand passing over a rail can be intentional. Report the actual crossing
// and the earlier contact that went empty, so the artist can see the difference.
export function propContact(figure: Figure, id: string, times: number[]) {
  const { parts, page, structure } = figure;
  const { motion } = structure;
  const rank = parts.findIndex((p) => p.layer.id === id);
  const layer = parts[rank].layer;
  const x = Math.max(0, layer.x - 1),
    y = Math.max(0, layer.y - 1);
  const w = Math.min(page.w, layer.x + layer.w + 1) - x;
  const h = Math.min(page.h, layer.y + layer.h + 1) - y;
  const images = parts.map((p) => pixels(p.map));
  const actor = [false, ...parts.map((p) => p.joint.role !== 'stationary')];
  const prop = new Uint8Array(w * h);
  function frame(ms: number) {
    const pose = ms ? sample(motion, ms) : restPose(motion);
    const owner = new Uint8Array(prop.length);
    for (const [k, { layer, joint, mesh }] of parts.entries()) {
      if (k === rank && ms) continue;
      const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
      rasterize(
        { mesh, xy, image: images[k] },
        { x, y, w, h },
        w,
        h,
        (p) => {
          if (k === rank) prop[p] = 1;
          else owner[p] = k + 1;
        },
        128,
      );
    }
    return owner;
  }
  const rest = frame(0);
  const visible = (p: number) => prop[p] && rest[p] <= rank;
  const contact: number[] = [];
  for (let p = 0; p < rest.length; p++) {
    if (!actor[rest[p]] || visible(p)) continue;
    const side = (p % w && visible(p - 1)) || (p % w < w - 1 && visible(p + 1));
    if (side || visible(p - w) || visible(p + w)) contact.push(p);
  }
  const frames = times.map((ms) => {
    const now = frame(ms);
    const vacated = new Set<string>();
    let retreatPx = 0,
      gapPx = 0,
      overPx = 0,
      behindPx = 0,
      revealedPx = 0;
    let gap, over, reveal, behind;
    for (const p of contact) {
      if (!actor[now[p]] || (prop[p] && now[p] <= rank)) retreatPx++;
      if (!prop[p] && !now[p]) {
        gapPx++;
        vacated.add(parts[rest[p] - 1].layer.id);
        gap ??= p;
      }
    }
    for (let p = 0; p < prop.length; p++) {
      if (!prop[p]) continue;
      if (visible(p) && actor[now[p]]) {
        if (now[p] > rank) {
          overPx++;
          over ??= p;
        } else {
          behindPx++;
          behind ??= p;
        }
      } else if (rest[p] > rank && now[p] <= rank) {
        revealedPx++;
        reveal ??= p;
      }
    }
    const spot = gap ?? over ?? reveal ?? behind;
    const xy = spot === undefined ? undefined : ([x + (spot % w), y + Math.floor(spot / w)] as const);
    return { ms, retreatPx, gapPx, overPx, behindPx, revealedPx, xy, vacatedBy: [...vacated] };
  });
  const [peak] = frames.sort(
    (a, b) =>
      b.gapPx - a.gapPx ||
      b.overPx - a.overPx ||
      b.revealedPx - a.revealedPx ||
      b.behindPx - a.behindPx ||
      b.retreatPx - a.retreatPx,
  );
  return { contactPx: contact.length, sampledMs: times, ...peak };
}

export async function addAccessory(
  work: Active,
  source: HTMLCanvasElement,
  name: string,
  path: string,
  follow: string,
): Promise<Active> {
  const parent = work.figure.structure.bindings.get(follow);
  if (!parent || !canFollow(parent.role)) throw new Error('请选择配饰实际接触的角色部位。');
  const scene = cutSource(work, source, name, path);
  const ink = subject(work.original);
  if (!matchesSubject(scene, ink)) throw new Error('原画与分层主体不符，请核对制作记录。');
  checkPieces(scene, ink, work.figure, new Uint32Array(ink.length / 4), follow);
  return insertScene(work, scene, { name: name.trim(), follow });
}

function cutSource(work: Active, source: HTMLCanvasElement, name: string, path: string) {
  const { w, h } = work.page;
  if (source.width !== w || source.height !== h) throw new Error('原画与工程的画幅不一致。');
  if (hasBackdrop(work)) throw new Error('工程里已有完整背景，无法在它后面添加可见物件。');
  name = name.trim();
  if (!name || name.length > 60) throw new Error('请为物件填写 60 字以内的名称。');
  // Path2D can silently use the valid prefix of malformed SVG.
  const outline = path.trim().replace(/\s+/g, ' ');
  if (
    path.length > 3000 ||
    !/^(?:[Mm][0-9EeLlHhVvCcSsQqTtAa., +\-]+[Zz] *)+$/.test(outline) ||
    !CSS.supports('clip-path', 'path("' + outline + '")')
  )
    throw new Error('请在原画上画出完整的闭合轮廓。');
  const mask = canvas(w, h);
  mask.getContext('2d')!.fill(new Path2D(outline), 'evenodd');
  const cut = pixels(mask).data;
  const wraps = (start: number, count: number, step: number) => {
    for (let i = 0; i < count; i++) if (!cut[4 * (start + i * step) + 3]) return false;
    return true;
  };
  if (wraps(0, w, 1) && wraps(w * (h - 1), w, 1) && wraps(0, h, w) && wraps(w - 1, h, w))
    throw new Error('请只圈选物件，整幅原画请用「原画背景」。');
  const scene = pixels(source);
  for (let i = 3; i < scene.data.length; i += 4) scene.data[i] *= cut[i] / 255;
  return scene;
}

async function insertScene(
  work: Active,
  scene: ImageData,
  { name, follow, inFrontOf, backdropUnder }: {
    name?: string;
    follow?: string;
    inFrontOf?: string;
    backdropUnder?: string[];
  },
): Promise<Active> {
  const box = svgLayerBounds(scene, 1);
  if (!box) throw new Error('选区内没有可见的原画笔触。');
  const { x, y, w, h } = box;
  const texture = canvas(w, h);
  texture.getContext('2d')!.putImageData(scene, -x, -y);
  const { layers } = work.page;
  const id = 'p' + (1 + Math.max(...layers.map((l) => Number(l.id.slice(1)))));
  const layer = { id, x, y, w, h, texture, name: name ?? '原画背景' };
  const addition = await makeRedraw(
    layer,
    layer,
    follow ? { role: 'fixed', follow } : { role: 'stationary' },
    true,
    true,
    {
      anchor: work.figure.structure.order[0],
      position: 'back',
    },
  );
  if (follow) addition.accessory = true;
  else if (name) addition.scenePiece = true;
  else if (backdropUnder?.length) addition.backdropUnder = backdropUnder;
  const changes: Operation[] = [addition];
  if (inFrontOf) changes.push({ kind: 'stack', layer: id, inFrontOf });
  const next = await revise(work, changes);
  pack(next);
  return next;
}
