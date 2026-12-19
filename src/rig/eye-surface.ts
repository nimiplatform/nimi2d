import { pixels } from './artwork';
import { gazeTravel, restU, type Joint, type Layer } from './rig';
import { eyelidOffsets } from './seam';

type Surface = { layer: Layer; joint: Joint };

function lashLine(layer: Layer, joint: Joint, image: ImageData) {
  const curve = eyelidOffsets(image);
  const { white } = joint;
  const travel = gazeTravel(joint);
  return (x: number, gaze: number) => {
    // Invert the monotone gaze warp v = u + q u (1 - u) to sample
    // the upper lash at the same displayed column as the closed ink.
    if (white && x > white.x && x < white.x + white.w) {
      const q = (4 * travel * gaze) / white.w;
      const v = (x - white.x) / white.w;
      x = white.x + (white.w * 2 * v) / (1 + q + Math.sqrt((1 + q) ** 2 - 4 * q * v));
    }
    const pos = Math.min(curve.length - 1, Math.max(0, ((x - layer.x) * curve.length) / layer.w - 0.5));
    const i = Math.floor(pos);
    const offset = curve[i] + (curve[Math.min(curve.length - 1, i + 1)] - curve[i]) * (pos - i);
    return layer.y + layer.h * (0.5 + offset);
  };
}

// Measure the horizontal room beside the painted texels, including
// transparent cuts inside the face. Padding in either layer is not skin.
export function bindEyeSurfaces(parts: Surface[], head: Layer) {
  const parent = parts.find((p) => p.layer === head)!;
  const face = pixels(head.texture);
  const texel = head.w / face.width;
  for (const dir of [-1, 1]) {
    const eye = parts.filter(
      (p) => p.joint.dir === dir && ['eye', 'white', 'lash', 'blink'].includes(p.joint.role),
    );
    if (!eye.length) continue;
    const lashes = eye.filter((p) => p.joint.role === 'lash');
    const support: NonNullable<Joint['eyeSurface']> = {
      left: Infinity,
      right: Infinity,
      texel,
      travel: 0,
      gain: parent.joint.gain ?? 1,
    };
    for (const { layer, joint } of eye) {
      joint.eyeSurface = support;
      if (joint.role === 'white' || joint.role === 'lash')
        support.travel = Math.max(support.travel, gazeTravel(joint));
      const image = pixels(layer.texture);
      if (lashes.length === 1 && layer === lashes[0].layer && joint.white && joint.closed)
        support.lashY = lashLine(layer, joint, image);
      for (let v = 0; v < image.height; v++) {
        const t = (v + 0.5) / image.height;
        const row = (layer.y + layer.h * t - head.y) / head.h;
        const offset = Math.floor(row * face.height) * face.width;
        const solid = (i: number) =>
          row >= 0 && row < 1 && i >= 0 && i < face.width && face.data[4 * (offset + i) + 3] >= 128;
        const origin = head.x + head.w * restU(0, row, parent.joint.width ?? 1);
        const unit =
          texel * (restU(1, row, parent.joint.width ?? 1) - restU(0, row, parent.joint.width ?? 1));
        const column = (u: number) =>
          (layer.x + layer.w * restU(u / image.width, t, joint.width ?? 1) - origin) / unit;
        let start = 0,
          end = 0;
        for (let u = 0; u < image.width; u++) {
          if (image.data[4 * (v * image.width + u) + 3] < 128) continue;
          const x = column(u),
            right = column(u + 1);
          if (x >= end) {
            start = end = Math.floor(x);
            while (solid(start - 1)) start--;
            while (solid(end)) end++;
          }
          support.left = Math.min(support.left, Math.max(0, x - start) * unit);
          support.right = Math.min(support.right, Math.max(0, end - right) * unit);
        }
      }
    }
  }
}
