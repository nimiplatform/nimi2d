import { canvas, pixels } from '../artwork';
import type { Active } from '../project';
import type { Box, Layer } from '../rig';
import { mouthLayers } from './features';

// The reference is a composite. Sampling a strand or a hand into a lip
// would leave a second copy behind when the foreground moves. Work only
// on portraitInput's scratch plate, after the eyes have been extracted.
export function faceMouth(
  work: Active,
  original: Layer,
  plate: HTMLCanvasElement,
  box: Box,
  jaw?: Parameters<typeof mouthLayers>[2],
  corners = false,
) {
  const { x, y, w } = box;
  // An articulated lip also carries skin below the selection, up to the chin.
  const chin = Math.min(plate.height, Math.ceil(original.y + original.h));
  const h = jaw ? Math.max(box.h, chin - y) : box.h;
  const tile = canvas(w, h);
  const g = tile.getContext('2d')!;
  const draw = (layer: Layer) => g.drawImage(layer.texture, layer.x - x, layer.y - y, layer.w, layer.h);
  const face = work.figure.parts.find((p) => p.layer.id === original.id)!.layer;
  draw(original);
  const prior = pixels(tile).data;
  g.clearRect(0, 0, w, h);
  draw(face);
  const current = pixels(tile).data;
  g.clearRect(0, 0, w, h);
  // An earlier extraction may already have placed the two mouth layers
  // above the face. They are the subject of this recut.
  for (const stack of new Set([work.original.parts, work.figure.parts])) {
    const index = stack.findIndex((p) => p.layer.id === original.id);
    for (const { layer, joint } of stack.slice(index + 1)) {
      if (joint.role !== 'mouth' && joint.role !== 'lips') draw(layer);
    }
  }
  const front = pixels(tile).data;
  const ctx = plate.getContext('2d')!;
  const ink = ctx.getImageData(x, y, w, h);
  let missing = -1, covered = -1;
  for (let i = 0; i < ink.data.length; i += 4) {
    if (prior[i + 3] !== 255 || current[i + 3] !== 255) {
      // A feathered texel can be the original stroke, or recoverable by
      // the marked jaw's exact-ring check. A hole cannot supply either.
      if (!front[i + 3] && prior[i + 3] && current[i + 3]) {
        if (jaw?.point || jaw?.teethBand) continue;
        if (current[i + 3] >= prior[i + 3] && [0, 1, 2, 3].every((k) => prior[i + k] === ink.data[i + k]))
          continue;
      }
      ink.data.fill(0, i, i + 4);
      if (missing < 0) missing = i;
    } else if (front[i + 3]) {
      ink.data.set(prior.subarray(i, i + 4), i);
      if (covered < 0) covered = i;
    }
  }
  if (missing >= 0 || covered >= 0) ctx.putImageData(ink, x, y);
  try {
    return mouthLayers(plate, box, jaw, corners);
  } catch (error) {
    if (!(error instanceof Error && /^无法找到(完整唇线|下唇)/.test(error.message))) throw error;
    const end = error.message.startsWith('无法找到下唇') ? ink.data.length : box.h * w * 4;
    const at = missing >= 0 && missing < end ? missing : covered;
    if (at < 0 || at >= end) throw error;
    const point = '(' + (x + (at / 4) % w) + ', ' + (y + Math.floor(at / 4 / w)) + ')';
    const reason = at === covered
      ? '有前景，已从原脸层 ' + original.id + ' 取色。'
      : (prior[at + 3] !== 255 ? '原脸层 ' : '当前脸层 ') + original.id + ' 缺少完整底色。';
    throw new Error(error.message + ' 工程坐标 ' + point + ' ' + reason);
  }
}
