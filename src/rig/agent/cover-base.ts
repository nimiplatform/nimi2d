import { pixels } from '../artwork';
import { covered, regionTexture } from '../occlusion';
import type { Active } from '../project';
import { paintEdit } from '../redraw';
import { hasSurface, poseMesh, restPose, type Redraw } from '../rig';
import { rasterize } from '../seam';

// A covered gap can reach the outer edge of the cut. Require face paint
// on opposite banks of a row or column so we never grow a new silhouette.
function banks({ data, width, height }: ImageData) {
  const inside = new Uint8Array(width * height);
  function span(start: number, step: number, length: number) {
    let last = -1;
    for (let i = start; i < start + step * length; i += step) {
      if (data[i * 4 + 3] !== 255) continue;
      if (last >= 0) for (let p = last + step; p < i; p += step) inside[p] = 1;
      last = i;
    }
  }
  for (let y = 0; y < height; y++) span(y * width, 1, width);
  for (let x = 0; x < width; x++) span(x, width, height);
  return inside;
}

export async function coverBase(work: Active, base: string, cover: string): Promise<Redraw> {
  const {
    parts,
    structure: { bindings, motion },
    page,
  } = work.figure;
  const index = parts.findIndex((p) => p.layer.id === base);
  const face = parts[index],
    binding = bindings.get(base);
  const above = parts.slice(index + 1);
  const object = above.find((p) => p.layer.id === cover);
  if (
    !face ||
    binding?.role !== 'face' ||
    parts.filter((p) => p.joint.role === 'face').length !== 1 ||
    !object ||
    !hasSurface(object.joint.role) ||
    ['face', 'body', 'leg', 'skirt'].includes(object.joint.role)
  )
    throw new Error('请选择脸部和实际挡在它前面的独立物件。');
  const { layer } = face;
  const pose = restPose(motion);
  const at = (p: typeof face) => poseMesh(p.mesh, p.layer, p.joint, pose, motion.leftCorrection);
  // Empty face triangles can be absent from the drawable mesh. Work in
  // its native pixel grid only when the remaining vertices confirm it.
  function aligned(p: typeof face) {
    const { x, y, w, h, texture } = p.layer;
    return (
      Number.isInteger(x) &&
      Number.isInteger(y) &&
      texture.width === w &&
      texture.height === h &&
      (p.joint.width ?? 1) === 1 &&
      at(p).every((v, i) => v === Math.fround(i % 2 ? y + p.mesh.uv[i] * h : x + p.mesh.uv[i] * w))
    );
  }
  if (
    work.doc.kind !== 'psd' ||
    !work.doc.generated ||
    work.doc.referenceReview?.length ||
    page.review?.length ||
    binding.coveredEye ||
    binding.follow ||
    layer !== work.original.page.layers.find((p) => p.id === base) ||
    layer.texture !== face.map ||
    layer.x < 0 ||
    layer.y < 0 ||
    layer.x + layer.w > page.w ||
    layer.y + layer.h > page.h ||
    !aligned(face) ||
    !aligned(object) ||
    [...bindings.values()].some((b) => !hasSurface(b.role))
  )
    throw new Error('请在原画分区后、拆分眼口前，选择与原稿对齐且未经修改的脸部。');

  const image = pixels(layer.texture),
    { width: w, height: h, data } = image;
  const owners = new Uint8Array(w * h),
    alpha = new Uint8ClampedArray(w * h * 4);
  for (const p of above) {
    const xy = at(p);
    const ink = pixels(p.map);
    rasterize(
      { mesh: p.mesh, xy, image: ink },
      layer,
      w,
      h,
      (i, j) => {
        // Keep even a translucent stroke from an unrelated foreground
        // protected, regardless of whether it is on top of the selected prop.
        if (p !== object) owners[i] = 2;
        else if (owners[i] !== 2) {
          owners[i] = 1;
          alpha[i * 4 + 3] = ink.data[j * 4 + 3];
        }
      },
      1,
    );
  }

  const inside = banks(image),
    labels = new Uint8Array(w * h);
  for (let i = 0; i < labels.length; i++) {
    if (data[i * 4 + 3]) labels[i] = 1;
    else if (inside[i] && owners[i] === 1 && covered(i, w, owners, alpha)) {
      labels[i] = 2;
      // Permit propagation into this cell. Only label 1 supplies colour.
      data[i * 4 + 3] = 255;
    }
  }
  const texture = regionTexture(w, data, labels, 1, [0, 1, 2], { x: 0, y: 0, w, h }, w + h);
  const filled = pixels(texture).data;
  if (!labels.some((v, i) => v === 2 && filled[4 * i + 3] === 255))
    throw new Error('遮挡物下没有可从相邻脸部补齐的空白。');
  return paintEdit({ ...layer, texture }, layer, binding);
}
