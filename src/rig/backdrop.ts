import { canvas, pixels } from './artwork';
import { pack } from './document';
import { extendInk } from './occlusion';
import { revise, type Active } from './project';
import { makeRedraw } from './redraw';
import { poseMesh, restPose } from './rig';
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

// Use the cut that was extracted from the painting. An arm shortened
// later must not leave its old outline on the stationary image.
function subject(figure: Figure) {
  const {
    page: { w, h },
    structure: { motion },
  } = figure;
  const pose = restPose(motion);
  const ink = new Uint8ClampedArray(w * h * 4);
  for (const { mesh, layer, joint, map } of figure.parts) {
    const image = pixels(map);
    const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    rasterize(
      { mesh, xy, image },
      { x: 0, y: 0, w, h },
      w,
      h,
      (p, texel) => {
        const i = 4 * p,
          j = 4 * texel;
        const a = image.data[j + 3],
          b = ink[i + 3] * (1 - a / 255);
        for (let c = 0; c < 3; c++) ink[i + c] = (image.data[j + c] * a + ink[i + c] * b) / (a + b);
        ink[i + 3] = a + b;
      },
      1,
    );
  }
  return ink;
}

function completeScene(scene: ImageData, ink: Uint8ClampedArray) {
  const { width: w, height: h, data } = scene;
  const distance = new Int16Array(w * h).fill(-1),
    queue = new Uint32Array(w * h);
  const alpha = (i: number) => ink[4 * i + 3];
  let end = 0,
    match = 0,
    solid = 0;
  for (let i = 0; i < distance.length; i++) {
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
    if (alpha(i) === 255) {
      const p = i * 4;
      solid++;
      if (data[p] === ink[p] && data[p + 1] === ink[p + 1] && data[p + 2] === ink[p + 2]) match++;
    }
  }
  if (!end) throw new Error('没有足够的可见背景供补画。');
  // A fitted cut copies most opaque colours exactly. Synthetic details and
  // blended edge pixels may differ. The production record owns source identity.
  if (match * 2 <= solid) throw new Error('原画与分层主体不符，请核对制作记录。');
  const donors = end;
  const visit = (i: number, from: number) => {
    if (distance[i] !== -1) return;
    distance[i] = distance[from] + 1;
    queue[end++] = i;
  };
  for (let k = 0; k < end; k++) {
    const i = queue[k];
    if (i % w) visit(i - 1, i);
    if (i % w < w - 1) visit(i + 1, i);
    visit(i - w, i);
    visit(i + w, i);
  }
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
  const { w, h, layers } = work.page;
  if (source.width !== w || source.height !== h) throw new Error('原画与工程的画幅不一致。');
  if (hasBackdrop(work)) throw new Error('工程里已有背景图层。');
  const scene = pixels(source);
  if (!opaque(scene.data)) throw new Error('原画含有透明区域，无法还原完整背景。');
  completeScene(scene, subject(work.original));
  const texture = canvas(w, h);
  texture.getContext('2d')!.putImageData(scene, 0, 0);
  const id = 'p' + (1 + Math.max(...layers.map((l) => Number(l.id.slice(1)))));
  const layer = { id, x: 0, y: 0, w, h, texture, name: '原画背景' };
  const addition = await makeRedraw(layer, layer, { role: 'stationary' }, true, true, {
    anchor: work.figure.structure.order[0],
    position: 'back',
  });
  const next = await revise(work, [addition]);
  pack(next);
  return next;
}
