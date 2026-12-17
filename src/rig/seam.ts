import { center, type Box, type Mesh } from './rig';

export type SeamLayer = {
  part: 'face' | 'body' | 'collar';
  xy: Float32Array;
  mesh: Mesh;
  image: Pick<ImageData, 'data' | 'width' | 'height'>;
};

// Check the actual deformed contact strip. Keep hair and decorative shadows
// out of this raster; they can conceal a hole in the neck in a full render.
export function neckGap(head: Box, layers: SeamLayer[]): number {
  const w = Math.min(96, Math.max(6, Math.ceil(head.w * 0.15)));
  const h = Math.min(256, Math.max(12, Math.ceil(head.h * 0.54)));
  const left = center(head)[0] - 0.075 * head.w;
  const top = head.y + 0.68 * head.h;
  const sx = w / (head.w * 0.15),
    sy = h / (head.h * 0.54);
  const face = new Uint8Array(w * h),
    torso = new Uint8Array(w * h);
  for (const {
    part,
    xy,
    mesh: { triangles, uv },
    image,
  } of layers) {
    const dst = part === 'face' ? face : torso;
    for (let i = 0; i < triangles.length; i += 3) {
      const a = 2 * triangles[i],
        b = 2 * triangles[i + 1],
        c = 2 * triangles[i + 2];
      const ax = (xy[a] - left) * sx,
        ay = (xy[a + 1] - top) * sy;
      const bx = (xy[b] - left) * sx,
        by = (xy[b + 1] - top) * sy;
      const cx = (xy[c] - left) * sx,
        cy = (xy[c + 1] - top) * sy;
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (Math.abs(area) < 1e-6) continue;
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
      const x1 = Math.min(w, Math.ceil(Math.max(ax, bx, cx)));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)));
      const y1 = Math.min(h, Math.ceil(Math.max(ay, by, cy)));
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) {
          const r = ((x + 0.5 - ax) * (cy - ay) - (y + 0.5 - ay) * (cx - ax)) / area;
          const s = ((bx - ax) * (y + 0.5 - ay) - (by - ay) * (x + 0.5 - ax)) / area;
          if (r < 0 || s < 0 || r + s > 1) continue;
          const u = (1 - r - s) * uv[a] + r * uv[b] + s * uv[c];
          const v = (1 - r - s) * uv[a + 1] + r * uv[b + 1] + s * uv[c + 1];
          const row = Math.min(image.height - 1, Math.floor(v * image.height));
          const col = Math.min(image.width - 1, Math.floor(u * image.width));
          if (image.data[4 * (row * image.width + col) + 3] >= 100) dst[y * w + x] = 1;
        }
    }
  }
  let widest = 0;
  for (let x = 0; x < w; x++) {
    let chin = h - 1;
    while (chin >= 0 && !face[chin * w + x]) chin--;
    if (chin < 0) continue;
    let next = chin + 1;
    while (next < h && !torso[next * w + x]) next++;
    widest = Math.max(widest, next - chin - 1);
  }
  return widest;
}
