import * as THREE from 'three';
import { canvas } from '../artwork';
import type { Active } from '../project';
import { duration, eyeTimes, poseMesh, sample, supportsSway } from '../rig';
import { exportGLB, type Figure } from '../stage';
import { openDelivery } from './playback';

type Delivery = Awaited<ReturnType<typeof openDelivery>>;
type Take = Pick<Delivery, 'meshes' | 'clip' | 'seek'>;

// Between two consecutive keys of either LINEAR track the difference
// vector is itself linear. Its length reaches a maximum at an endpoint.
export function vertexDifferences(base: Take, candidate: Take, height: number, atMs: number) {
  const before = new Map(base.meshes.map((m) => [m.name, m])),
    after = new Map(candidate.meshes.map((m) => [m.name, m]));
  const unmatched: string[] = [],
    unchanged: string[] = [];
  const layers: { id: string; atPx: number; peakPx: number; peakMs: number }[] = [];
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    point = new THREE.Vector3();
  let largest = 0;
  const at = atMs === duration ? base.clip.duration : atMs / 1000;
  const times = (take: Take, id: string) =>
    take.clip.tracks.find((t) => t.name === id + '.morphTargetInfluences')!.times;
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const m = before.get(id),
      n = after.get(id);
    const left = m?.geometry.index?.array,
      right = n?.geometry.index?.array;
    const u = m?.geometry.attributes.uv?.array,
      v = n?.geometry.attributes.uv?.array;
    if (
      !m ||
      !n ||
      !left ||
      !right ||
      !u ||
      !v ||
      left.length !== right.length ||
      u.length !== v.length ||
      left.some((x, i) => x !== right[i]) ||
      u.some((x, i) => x !== v[i])
    ) {
      unmatched.push(id);
      continue;
    }
    const vertices = new Set(left);
    let atPx = 0,
      peakPx = 0,
      peakMs = 0;
    for (const time of new Set([at, ...times(base, id), ...times(candidate, id)])) {
      base.seek(time);
      candidate.seek(time);
      for (const vertex of vertices) {
        m.getVertexPosition(vertex, a).applyMatrix4(m.matrixWorld);
        n.getVertexPosition(vertex, b).applyMatrix4(n.matrixWorld);
        const gap = (Math.hypot(a.x - b.x, a.y - b.y) * height) / 2;
        if (time === at) atPx = Math.max(atPx, gap);
        if (gap > peakPx) {
          peakPx = gap;
          peakMs = Math.round(time * 1000);
        }
        if (gap > largest) {
          largest = gap;
          point.copy(b);
        }
      }
    }
    if (peakPx) layers.push({ id, atPx, peakPx, peakMs });
    else unchanged.push(id);
  }
  layers.sort((a, b) => b.peakPx - a.peakPx);
  return { layers, unmatched, unchanged, point };
}

// Compare the complete, composited framebuffer. The strongest tile
// locates a crop; neither a one-code change nor a moved vertex is a verdict.
export function pixelDifferences(a: Uint8Array, b: Uint8Array, width: number, height: number) {
  const tile = Math.ceil(Math.max(width, height) / 16),
    cols = Math.ceil(width / tile);
  const bins = new Float64Array(cols * Math.ceil(height / tile));
  let changedPixels = 0,
    maxDelta = 0,
    totalDelta = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (!d) continue;
    changedPixels++;
    maxDelta = Math.max(maxDelta, d);
    totalDelta += d;
    const p = i / 4,
      x = p % width,
      y = height - 1 - Math.floor(p / width);
    bins[Math.floor(y / tile) * cols + Math.floor(x / tile)] += d;
  }
  const top = bins.indexOf(Math.max(...bins));
  const center = (start: number, extent: number) => (start + Math.min(start + tile, extent)) / (2 * extent);
  return {
    changedPixels,
    maxDelta,
    totalDelta,
    x: center((top % cols) * tile, width),
    y: center(Math.floor(top / cols) * tile, height),
  };
}

// Compare the free swing with the same gesture and still fabric at the
// exported keys. A larger difference between two takes says nothing about
// which tip moved later. Masked parts still need a visual check.
export function firstSwingAtKeys(
  figure: Pick<Figure, 'page' | 'parts' | 'structure'>,
  take: Take,
  id: string,
) {
  const part = figure.parts.find((p) => p.layer.id === id);
  if (!part || !supportsSway(part.joint)) return;
  const { joint, mesh, layer } = part;
  const m = take.meshes.find((item) => item.name === id)!;
  const times = take.clip.tracks.find((t) => t.name === id + '.morphTargetInfluences')!.times;
  const vertices = new Set(mesh.triangles);
  const { w, h } = figure.page;
  const motion = figure.structure.motion;
  const point = new THREE.Vector3();
  let peakPx = 0,
    peakMs = 0;
  for (const time of times) {
    const ms = Math.round(time * 1000);
    if (ms > duration / 2) break;
    const pose = sample(motion, ms);
    if (joint.role === 'hair') pose.hairFlow = 0;
    else pose.clothFlow = 0;
    const calm = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    take.seek(time);
    for (const v of vertices) {
      m.getVertexPosition(v, point).applyMatrix4(m.matrixWorld);
      const x = (w + point.x * h) / 2,
        y = ((1 - point.y) * h) / 2;
      const gap = Math.hypot(x - calm[v * 2], y - calm[v * 2 + 1]);
      if (gap > peakPx) {
        peakPx = gap;
        peakMs = ms;
      }
    }
  }
  return { delayMs: joint.swayDelayMs ?? 0, peakPx, peakMs };
}

export async function compareDelivery(
  base: Active,
  candidate: Active,
  atMs: number,
  candidateBytes?: Uint8Array<ArrayBuffer>,
) {
  const { w, h } = base.page;
  if (base.doc.original !== candidate.doc.original || candidate.page.w !== w || candidate.page.h !== h)
    throw new Error('请选择同一原稿和画幅的两个版本。');
  if (!Number.isFinite(atMs) || atMs < 0 || atMs > duration) throw new Error('请选择动作中的对照时刻。');
  const first = await openDelivery(base.figure, new Uint8Array(await exportGLB(base.figure)));
  let second: Delivery | undefined, renderer: THREE.WebGLRenderer | undefined;
  try {
    second = await openDelivery(
      candidate.figure,
      candidateBytes ?? new Uint8Array(await exportGLB(candidate.figure)),
    );
    const geometry = vertexDifferences(first, second, h, atMs);
    const parts = new Map(candidate.figure.parts.map((p) => [p.layer.id, p]));
    const layers = geometry.layers.map((layer) => {
      const { id } = layer;
      const role = parts.get(id)!.joint.role;
      const before = firstSwingAtKeys(base.figure, first, id);
      const after = firstSwingAtKeys(candidate.figure, second!, id);
      return { ...layer, role, ...(before && after && { firstSwingAtKeys: { before, after } }) };
    });
    const times = [
      ...new Set([atMs, ...layers.map((p) => p.peakMs), 0, ...eyeTimes(candidate.figure.structure.motion)]),
    ].slice(0, 7);
    const scale = Math.min(1, 1152 / Math.max(w, h));
    const width = Math.max(1, Math.round(w * scale)),
      height = Math.max(1, Math.round(h * scale));
    const a = new Uint8Array(width * height * 4),
      b = new Uint8Array(a.length);
    renderer = new THREE.WebGLRenderer({ antialias: true });
    const player = renderer;
    player.debug.onShaderError = () => {
      throw new Error('无法比较动画材质。');
    };
    const background = '#65717a';
    player.setClearColor(background);
    player.setSize(width, height, false);
    const gl = player.getContext();
    const camera = new THREE.OrthographicCamera(-w / h, w / h, 1, -1, 0.1, 5);
    camera.position.z = 2;
    function render(take: Delivery, ms: number, buffer?: Uint8Array) {
      take.seek(ms === duration ? take.clip.duration : ms / 1000);
      player.render(take.scene, camera);
      if (buffer) gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, buffer);
    }
    const samples = [];
    for (const ms of times) {
      render(first, ms, a);
      render(second, ms, b);
      samples.push({ ms, ...pixelDifferences(a, b, width, height) });
    }
    const strongest = samples.reduce((p, q) => (q.totalDelta > p.totalDelta ? q : p));
    const fallback = layers[0];
    const focus =
      strongest.totalDelta || fallback
        ? {
            ms: strongest.totalDelta ? strongest.ms : fallback.peakMs,
            source: strongest.totalDelta ? 'sampled pixels' : 'vertex',
            x: strongest.totalDelta ? strongest.x * w : (geometry.point.x * h + w) / 2,
            y: strongest.totalDelta ? strongest.y * h : ((1 - geometry.point.y) * h) / 2,
          }
        : undefined;

    const cell = 512,
      caption = 34,
      overview = Math.min(470, Math.max(254, Math.round((cell * h) / w))),
      zoom = 272;
    const detailTimes = focus ? [...new Set([atMs, focus.ms])] : [];
    const sheet = canvas(2 * cell, caption + overview + (caption + zoom) * detailTimes.length);
    const g = sheet.getContext('2d')!;
    g.fillStyle = '#182028';
    g.fillRect(0, 0, sheet.width, sheet.height);
    g.fillStyle = '#f2f5fa';
    g.font = '600 17px sans-serif';
    g.textAlign = 'center';
    const shots = [first, second];
    function row(ms: number, y: number, label: string, dw: number, dh: number) {
      shots.forEach((take, i) => {
        const mid = cell * (i + 0.5);
        g.fillText((i ? '修改后' : '当前') + '   ·   ' + ms + ' ms   ·   ' + label, mid, y + 23);
        render(take, ms);
        g.drawImage(player.domElement, mid - dw / 2, y + caption, dw, dh);
      });
    }
    const fit = Math.min((cell - 3) / width, overview / height);
    row(atMs, 0, '全图', width * fit, height * fit);
    let detail;
    if (focus) {
      const span = Math.min(Math.max(w, h) / 6, w, (h * (cell - 2)) / zoom);
      const cropH = (span * zoom) / (cell - 2);
      const x = Math.max(0, Math.min(w - span, focus.x - span / 2)),
        y = Math.max(0, Math.min(h - cropH, focus.y - cropH / 2));
      detail = { ms: focus.ms, source: focus.source, boxPx: { x, y, width: span, height: cropH } };
      camera.setViewOffset(w, h, x, y, span, cropH);
      player.setSize(cell - 2, zoom, false);
      for (const [i, ms] of detailTimes.entries())
        row(ms, overview + caption + i * (caption + zoom), '同一局部', cell - 2, zoom);
    }
    if (gl.isContextLost()) throw new Error('动画回放中断，请重新对照。');
    return {
      sheet,
      measurements: {
        atMs,
        referencePx: { width: w, height: h },
        rasterPx: { width, height },
        background,
        layers,
        unmatched: geometry.unmatched,
        unchanged: geometry.unchanged,
        frames: samples.map(({ x, y, ...counts }) => counts),
        detail,
      },
    };
  } finally {
    renderer?.dispose();
    renderer?.forceContextLoss();
    first.dispose();
    second?.dispose();
  }
}
