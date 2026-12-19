import { canvas, pixels, svgLayerBounds } from './artwork';
import { pack } from './document';
import { extendInk } from './occlusion';
import { revise, type Active } from './project';
import { makeRedraw } from './redraw';
import { poseMesh, restPose, type Role } from './rig';
import { rasterize } from './seam';
import type { Figure } from './stage';

function opaque(data: Uint8ClampedArray) {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
  return true;
}

export function hasBackdrop({ page: { w, h }, figure, textures }: Active) {
  // A later touch-up or rebind does not erase an accepted background.
  for (const { settings, bounds, digest, insert } of figure.structure.additions.values()) {
    if (settings.role !== 'stationary' || insert?.position !== 'back') continue;
    const [x, y, width, height] = bounds;
    if (!x && !y && width === w && height === h && opaque(pixels(textures.get(digest)!).data)) return true;
  }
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
  paint: (p: number, data: Uint8ClampedArray, offset: number, role: Role) => void,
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
      (p, texel) => paint(p, image.data, 4 * texel, joint.role),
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
function checkPieces(scene: ImageData, ink: Uint8ClampedArray, figure: Figure, queue: Uint32Array) {
  const { data, width: w, height: h } = scene;
  const front = new Uint8Array(w * h);
  const occluded = 1,
    actor = 2,
    visited = 3;
  atRest(figure, (p, rgba, j, role) => {
    front[p] =
      role !== 'stationary' && role !== 'fixed' && rgba[j + 3] >= 128 && ink[4 * p + 3] >= 128
        ? actor
        : occluded;
  });
  for (let i = 0; i < front.length; i++) {
    if (front[i] === visited || !data[4 * i + 3]) continue;
    let count = 0,
      touch = false,
      visible = false;
    const visit = (p: number) => {
      if (front[p] === actor) touch = true;
      if (front[p] === visited || !data[4 * p + 3]) return;
      if (!front[p] && !ink[4 * p + 3] && data[4 * p + 3] >= 128) visible = true;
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
    if (!touch) throw new Error('选区中有未接触角色的部分，请检查物件位置和轮廓。');
  }
}

function completeScene(scene: ImageData, ink: Uint8ClampedArray, piece?: Figure) {
  const { width: w, height: h, data } = scene;
  const distance = new Int16Array(w * h).fill(-1),
    queue = new Uint32Array(w * h);
  const alpha = (i: number) => ink[4 * i + 3];
  if (piece) checkPieces(scene, ink, piece, queue);
  let end = 0,
    match = 0,
    solid = 0;
  for (let i = 0; i < distance.length; i++) {
    if (alpha(i) === 255) {
      const p = i * 4;
      solid++;
      if (data[p] === ink[p] && data[p + 1] === ink[p + 1] && data[p + 2] === ink[p + 2]) match++;
    }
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
  // A fitted cut copies most opaque colours exactly. Synthetic details and
  // blended edge pixels may differ. The production record owns source identity.
  if (match * 2 <= solid) throw new Error('原画与分层主体不符，请核对制作记录。');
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
    const a = alpha(i) / 255;
    if (a === 1) continue;
    // Remove only the character's contribution at an antialiased edge.
    for (let j = 4 * i; j < 4 * i + 3; j++) {
      const residual = Math.max(0, Math.min(1 - a, (original[j] - a * ink[j]) / 255));
      data[j] = 255 * residual + a * data[j];
    }
  }
}

export async function addBackdrop(work: Active, source: HTMLCanvasElement): Promise<Active> {
  const { w, h } = work.page;
  if (source.width !== w || source.height !== h) throw new Error('原画与工程的画幅不一致。');
  if (hasBackdrop(work)) throw new Error('工程里已有背景图层。');
  const scene = pixels(source);
  if (!opaque(scene.data)) throw new Error('原画含有透明区域，无法还原完整背景。');
  completeScene(scene, subject(work.original));
  return insertScene(work, scene);
}

export async function addScenePiece(
  work: Active,
  source: HTMLCanvasElement,
  name: string,
  path: string,
): Promise<Active> {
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
  completeScene(scene, subject(work.original), work.figure);
  return insertScene(work, scene, name);
}

async function insertScene(work: Active, scene: ImageData, name?: string): Promise<Active> {
  const box = svgLayerBounds(scene, 1);
  if (!box) throw new Error('选区内没有可见的原画笔触。');
  const { x, y, w, h } = box;
  const texture = canvas(w, h);
  texture.getContext('2d')!.putImageData(scene, -x, -y);
  const { layers } = work.page;
  const id = 'p' + (1 + Math.max(...layers.map((l) => Number(l.id.slice(1)))));
  const layer = { id, x, y, w, h, texture, name: name ?? '原画背景' };
  const addition = await makeRedraw(layer, layer, { role: 'stationary' }, true, true, {
    anchor: work.figure.structure.order[0],
    position: 'back',
  });
  if (name) addition.scenePiece = true;
  const next = await revise(work, [addition]);
  pack(next);
  return next;
}
