import { canvas, pixels } from '../artwork';
import { poseMesh, restPose, sample, type Box } from '../rig';
import { rasterize } from '../seam';
import type { Figure } from '../stage';
import { regionCenters } from './region-centers';

type Footprint = { count: number; left: number; top: number; right: number; bottom: number };

// The foreground can change between rest and the turn. Project each
// sample back through its triangle UVs to the original drawing coordinates.
// A blended edge or composed lens cannot identify one editable layer.
export function paintOwners(figure: Figure, ms: number, box: Box, width: number, height: number) {
  const {
    parts,
    structure: { motion },
  } = figure;
  const pose = ms ? sample(motion, ms) : restPose(motion);
  const labels = new Uint8Array(width * height);
  const texels = new Uint32Array(labels.length);
  for (const [k, part] of parts.entries()) {
    const { mesh, layer, joint, map, lens } = part;
    const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    const image = pixels(map);
    rasterize(
      { mesh, xy, image },
      box,
      width,
      height,
      (i, p) => {
        labels[i] = !lens?.length && image.data[4 * p + 3] === 255 ? k + 1 : 0;
        texels[i] = p;
      },
      1,
    );
  }
  const source = new Map<number, Footprint>();
  for (let i = 0; i < labels.length; i++) {
    const key = labels[i];
    if (!key) continue;
    const { map, layer } = parts[key - 1];
    const x = Math.floor(layer.x + (((texels[i] % map.width) + 0.5) * layer.w) / map.width);
    const y = Math.floor(layer.y + ((Math.floor(texels[i] / map.width) + 0.5) * layer.h) / map.height);
    const f = source.get(key);
    if (!f) source.set(key, { count: 1, left: x, top: y, right: x + 1, bottom: y + 1 });
    else {
      f.count++;
      f.left = Math.min(f.left, x);
      f.top = Math.min(f.top, y);
      f.right = Math.max(f.right, x + 1);
      f.bottom = Math.max(f.bottom, y + 1);
    }
  }
  return { labels, source, width, height };
}

const palette = ['#80dbc9', '#faaf71', '#b6a2ff', '#7bbced', '#f87d9c', '#e6d983', '#a7d383'];

export function showPaintOwners(
  g: CanvasRenderingContext2D,
  figure: Figure,
  ms: number,
  crops: (Box & { scale: number })[],
  cell: number,
  row: number,
  header: number,
) {
  const { parts } = figure;
  const views = crops.map((box, i) => {
    return paintOwners(
      figure,
      i ? ms : 0,
      box,
      Math.max(1, Math.round(box.w * box.scale)),
      Math.max(1, Math.round(box.h * box.scale)),
    );
  });
  const size = (k: number) => views.reduce((n, v) => n + (v.source.get(k)?.count ?? 0), 0);
  const ids = [...new Set(views.flatMap((v) => [...v.source.keys()]))]
    .sort((a, b) => size(b) - size(a))
    .slice(0, palette.length);
  const color = new Map(ids.map((k, i) => [k, palette[i]]));
  const offset = (header + row) * 2;
  g.save();
  g.fillStyle = '#f5f5f7';
  g.fillText('原姿态 · 图层', cell / 2, offset + 22);
  g.fillText(ms + ' ms · 图层', 1.5 * cell, offset + 22);
  g.fillText('修改前 · 灰色区域归属不明', 2.5 * cell, offset + 22);
  views.forEach(({ labels, width, height }, n) => {
    const left = n * cell + Math.floor((cell - width) / 2),
      top = offset + header + Math.floor((row - height) / 2);
    const { centers, distance } = regionCenters(labels, width, height, parts.length);
    const tile = canvas(width, height),
      ctx = tile.getContext('2d')!;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; ) {
        const k = labels[y * width + x],
          start = x++;
        while (x < width && labels[y * width + x] === k) x++;
        ctx.fillStyle = color.get(k) ?? '#4b5661';
        ctx.fillRect(start, y, x - start, 1);
      }
    g.drawImage(tile, left, top);
    g.font = 'bold 14px system-ui';
    g.fillStyle = '#10202b';
    for (const [i, k] of ids.entries()) {
      const p = centers[k];
      if (labels[p] === k && distance[p] >= 10)
        g.fillText(String(i + 1), left + (p % width), top + Math.floor(p / width) + 5);
    }
  });
  g.textAlign = 'left';
  const result = ids.map((k, i) => {
    const layer = parts[k - 1].layer,
      y = offset + header + 12 + 26 * i;
    g.fillStyle = palette[i];
    g.fillRect(cell * 2 + 20, y, 16, 16);
    g.fillStyle = '#f5f5f7';
    g.font = '14px system-ui';
    g.fillText(i + 1 + '   ' + layer.name, cell * 2 + 46, y + 13, cell - 58);
    const spans = views.map((v) => {
      const f = v.source.get(k);
      return f ? [f.left, f.top, f.right - f.left, f.bottom - f.top] : null;
    });
    return { number: i + 1, id: layer.id, color: palette[i], sourceXYWH: spans };
  });
  g.restore();
  return result;
}
