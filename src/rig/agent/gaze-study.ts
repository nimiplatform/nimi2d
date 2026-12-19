import { canvas, pixels } from '../artwork';
import { buildRevision, type Active } from '../project';
import { duration, gazeReviewTime, neutral, poseMesh, restPose, sample, type Box, type Point, type Pose } from '../rig';
import { rasterize, type Raster } from '../seam';
import { Stage, type Figure } from '../stage';
import { lensSource } from '../visibility';

const width = 220,
  height = 136;
const cols = width * 2,
  rows = height * 2;
type Side = 'viewerLeft' | 'viewerRight';
type Centers = Map<number, [number, number, number]>;
const round = (n: number) => Math.round(n * 100) / 100;

// A shared crop scale, centred on each posed eye. Whole-head translation
// cannot count as movement within the aperture.
function extent({ mesh, xy }: Raster, pupilStart = xy.length) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const i of mesh.triangles) {
    if (i * 2 >= pupilStart) continue;
    left = Math.min(left, xy[i * 2]);
    top = Math.min(top, xy[i * 2 + 1]);
    right = Math.max(right, xy[i * 2]);
    bottom = Math.max(bottom, xy[i * 2 + 1]);
  }
  return { x: (left + right) / 2, y: (top + bottom) / 2, w: right - left, h: bottom - top };
}

function visibleIris(stack: Raster[], index: number, marks: Uint8Array, box: Box, page: Figure['page']) {
  const mask = new Uint32Array(cols * rows);
  rasterize(stack[index], box, cols, rows, (at, texel) => {
    mask[at] = marks[texel] === 1 ? texel + 1 : 0;
  });
  // Locate a texel before clipping. A passing object can cover just
  // half of it without actually moving it.
  const projected = mask.slice();
  for (let i = index + 1; i < stack.length; i++)
    rasterize(stack[i], box, cols, rows, (at) => {
      mask[at] = 0;
    });
  const centers: Centers = new Map();
  let count = 0;
  for (let i = 0; i < mask.length; i++) {
    const id = projected[i];
    if (!id) continue;
    const x = box.x + (((i % cols) + 0.5) * box.w) / cols;
    const y = box.y + ((Math.floor(i / cols) + 0.5) * box.h) / rows;
    if (x < 0 || x >= page.w || y < 0 || y >= page.h) mask[i] = 0;
    let point = centers.get(id);
    if (!point) centers.set(id, (point = [0, 0, 0]));
    point[0] += i % cols;
    point[1] += Math.floor(i / cols);
    point[2]++;
    if (mask[i]) count++;
  }
  const visible = new Set(mask);
  for (const id of centers.keys()) if (!visible.has(id)) centers.delete(id);
  return { mask, centers, area: round((count * box.w * box.h) / mask.length) };
}

// Pair the same texels across the two views. A passing hand can uncover
// one side of the iris and move its apparent centroid without a glance.
function travel(before: Centers, after: Centers, box: Box): Point | null {
  let x = 0,
    y = 0,
    n = 0;
  for (const [id, a] of before) {
    const b = after.get(id);
    if (!b) continue;
    x += b[0] / b[2] - a[0] / a[2];
    y += b[1] / b[2] - a[1] / a[2];
    n++;
  }
  return n ? [round((x * box.w) / (cols * n)), round((y * box.h) / (rows * n))] : null;
}

export function gazeSamples(figure: Figure) {
  const {
    parts,
    structure: { motion },
  } = figure;
  const restClosed = !!motion.closedAtRest;
  const atMs = gazeReviewTime(motion);
  const pose = sample(motion, atMs);
  const cover = parts.find((p) => p.joint.role === 'face')?.joint.coveredEye;
  const covered: Side | undefined = cover && (cover.side === 'left' ? 'viewerRight' : 'viewerLeft');
  const eyes = parts
    .flatMap((p, index) => {
      const iris = p.lens?.find((c) => c.joint.role === 'iris');
      if (p.joint.role !== 'white' || !iris) return [];
      const side: Side = p.joint.dir > 0 ? 'viewerRight' : 'viewerLeft';
      return side === covered ? [] : [{ p, index, iris, side }];
    })
    .sort((a, b) => a.p.layer.x - b.p.layer.x);
  if (!eyes.length) throw new Error('请先分出眼白和虹膜，再对照眼神。');
  if (eyes.length > 2 || eyes[0].side === eyes[1]?.side) throw new Error('请先核对两侧眼睛的绑定。');

  const start = Math.min(...eyes.map((e) => e.index));
  const images = parts.slice(start).map((p) => pixels(p.map));
  const project = (at: Pose) =>
    images.map((image, i) => {
      const { layer, joint, mesh } = parts[start + i];
      return { image, mesh, xy: poseMesh(mesh, layer, joint, at, motion.leftCorrection) };
    });
  const baseline = project(neutral),
    held = project(pose);
  const studies = eyes.map(({ p, index, iris, side }) => {
    const i = index - start;
    const marks = lensSource(p, images[i])!;
    const rim = p.joint.pupil?.start;
    const a = extent(baseline[i], rim),
      b = extent(held[i], rim);
    const scale = Math.max((1.4 * Math.max(a.w, b.w)) / width, (1.8 * Math.max(a.h, b.h)) / height);
    const crop = ({ x, y }: Box) => ({
      x: x - (width * scale) / 2,
      y: y - (height * scale) / 2,
      w: width * scale,
      h: height * scale,
    });
    const reference = crop(a),
      current = crop(b);
    const before = visibleIris(baseline, i, marks, reference, figure.page);
    const after = visibleIris(held, i, marks, current, figure.page);
    const measurement = {
      side,
      layer: p.layer.id,
      iris: iris.layer.id,
      visiblePx2: [before.area, after.area] as Point,
      deltaPx: travel(before.centers, after.centers, reference),
    };
    const { mesh, layer, joint } = p;
    // Frame all variants from the same unsteered opening. Using the
    // current gaze here would move the camera as the artist tried a look.
    const straight = { ...pose, gaze: 0, centerGaze: 0, gazeY: 0 };
    const anchor = extent({
      mesh, image: images[i], xy: poseMesh(mesh, layer, joint, straight, motion.leftCorrection),
    }, rim);
    return { reference, current, anchor, mask: before.mask, measurement };
  });
  const measurements = {
    restClosed,
    atMs,
    returnMs: duration,
    ...(covered && { covered }),
    eyes: studies.map((s) => s.measurement),
  };
  return { measurements, studies, pose };
}

export function canTiltGaze(figure: Figure) {
  const eyes = figure.parts.filter(p => p.lens?.some(c => c.joint.role === 'iris'));
  return eyes.length > 0 && eyes.every(p => p.joint.verticalReach);
}

export function canYaw(figure: Figure) {
  return figure.parts.some((p) => p.joint.role === 'face' && p.joint.cheek);
}

export function gazeStudy(work: Active, source?: HTMLCanvasElement, compareYaw = false) {
  const { figure } = work;
  const {
    page,
    structure: { motion },
  } = figure;
  const { measurements, studies, pose } = gazeSamples(figure);
  const { restClosed, atMs, returnMs, covered } = measurements;
  const rowHeight = height + 48;
  const sheet = canvas(1152, 91 + studies.length * rowHeight);
  const g = sheet.getContext('2d')!;
  const col = (n: number) => 14 + n * (width + 6);
  g.fillStyle = '#19212a';
  g.fillRect(0, 0, sheet.width, sheet.height);
  g.font = '600 17px system-ui, sans-serif';
  g.fillStyle = '#f4f6f9';
  g.textAlign = 'center';
  const titles = [source ? '原画' : '起始画面', '可见虹膜选区', '睁眼基准', '动作 · ' + atMs + ' ms', '回正 · ' + returnMs + ' ms'];
  titles.forEach((s, i) => g.fillText(s, col(i) + width / 2, 27));
  g.textAlign = 'left';
  const sideName = (side: Side) => (side === 'viewerRight' ? '画面右眼' : '画面左眼');
  const surface = canvas(1, 1);
  const stage = new Stage(surface);
  const resolution = Math.ceil(3 * width * Math.max(page.w / page.h, page.h / page.w));
  const portraits: { name: string; image: HTMLCanvasElement; setting: { centerGaze: number; gaze: number; gazeY: number; yaw?: number } }[] = [];
  try {
    stage.load(figure, resolution);
    for (const [index, { mask, reference, current, measurement }] of studies.entries()) {
      const y = 43 + index * rowHeight;
      function frame(n: number, box: Box, at: Pose) {
        stage.focus(box);
        stage.draw(at);
        if (surface.getContext('webgl2')?.isContextLost()) throw new Error('画面中断，请重新核对眼神。');
        const { view } = stage;
        const rx = surface.width / (view.span * page.w),
          ry = surface.height / (view.span * page.h);
        g.drawImage(
          surface,
          (box.x - view.x * page.w) * rx,
          (box.y - view.y * page.h) * ry,
          box.w * rx,
          box.h * ry,
          col(n),
          y,
          width,
          height,
        );
      }
      if (source) {
        const sx = source.width / page.w, sy = source.height / page.h;
        g.drawImage(source, reference.x * sx, reference.y * sy, reference.w * sx, reference.h * sy, col(0), y, width, height);
      } else frame(0, reference, restPose(motion));
      frame(2, reference, neutral);
      g.drawImage(sheet, col(2), y, width, height, col(1), y, width, height);
      const overlay = canvas(cols, rows);
      const ctx = overlay.getContext('2d')!;
      const ink = ctx.createImageData(cols, rows);
      for (let i = 0; i < mask.length; i++) if (mask[i]) ink.data.set([26, 239, 220, 164], i * 4);
      ctx.putImageData(ink, 0, 0);
      g.drawImage(overlay, col(1), y, width, height);
      frame(3, current, pose);
      frame(4, reference, sample(motion, returnMs));

      const { side, deltaPx, visiblePx2 } = measurement;
      g.fillStyle = '#a2f5e4';
      g.font = '600 16px system-ui, sans-serif';
      g.fillText(sideName(side), col(0), y + height + 25);
      g.fillStyle = '#e3e9ef';
      g.font = '15px system-ui, sans-serif';
      const movement = deltaPx
        ? '相对眼孔移动   横向 ' + deltaPx[0] + ' px    纵向 ' + deltaPx[1] + ' px'
        : '两帧没有共同可见的虹膜笔触，无法测量位移';
      g.fillText(movement, col(0) + 96, y + height + 25);
      g.fillText('可见面积约  ' + visiblePx2.join(' → ') + ' px²', col(3), y + height + 25);
    }
    // Keep one camera for all trials. The face gives the
    // two eyes context that a pair of independently centred crops cannot.
    const face = figure.parts.find((p) => p.joint.role === 'face')?.layer;
    if (face) {
      const a = studies[0].anchor, b = studies.at(-1)!.anchor;
      const left = a.x - a.w / 2, right = b.x + b.w / 2;
      const turn = compareYaw && canYaw(figure);
      const span = turn
        ? 1.36 * face.w
        : Math.min(1.12 * Math.max(face.w, face.h), (right - left) * (studies.length === 1 ? 5 : 2.4));
      const mid = turn ? face.x + face.w / 2 : (left + right) / 2;
      const eyeY = (a.y + b.y) / 2;
      const box = { x: mid - span / 2, y: eyeY - span * 0.43, w: span, h: span };
      const capture = (name: string, centerGaze: number, gaze: number, gazeY = motion.gazeY ?? 0, yaw?: number) => {
        const image = canvas(360, 360);
        stage.focus(box);
        const at = yaw === undefined ? pose : sample({ ...motion, yaw }, atMs);
        stage.draw({ ...at, centerGaze, gaze, gazeY });
        if (surface.getContext('webgl2')?.isContextLost()) throw new Error('眼神试放中断。');
        const { view } = stage;
        const sx = surface.width / (view.span * page.w), sy = surface.height / (view.span * page.h);
        image.getContext('2d')!.drawImage(surface, (box.x - view.x * page.w) * sx, (box.y - view.y * page.h) * sy,
          span * sx, span * sy, 0, 0, image.width, image.height);
        portraits.push({ name, image, setting: { centerGaze, gaze, gazeY, ...(yaw !== undefined && { yaw }) } });
      };
      capture('当前', motion.centerGaze ?? 0, motion.gaze);
      const trial = (centerGaze: number) => {
        if (!!motion.centerGaze === !!centerGaze) return figure;
        return buildRevision(work.original, [...work.doc.past, {
          kind: 'motion', motion: { ...motion, centerGaze },
        }], work.textures);
      };
      if (motion.centerGaze) stage.load(trial(0), resolution);
      capture('沿用原眼神', 0, 0, 0);
      const aimed = trial(1);
      stage.load(aimed, resolution);
      const center = aimed.parts.some((part) => part.joint.pupil) ? 1 : 0;
      capture('偏左', center, -0.65);
      capture('居中', center, 0);
      capture('偏右', center, 0.65);
      const aim = motion.centerGaze ?? 0;
      const tilt = canTiltGaze(figure);
      if (turn || tilt) stage.load(figure, resolution);
      if (tilt) {
        capture('抬眼', aim, motion.gaze, -0.5);
        capture('垂眼', aim, motion.gaze, 0.5);
        if (motion.gazeY) capture('还原高度', aim, motion.gaze, 0);
      }
      if (turn) {
        capture('脸朝左', aim, motion.gaze, motion.gazeY, -0.65);
        capture('脸朝右', aim, motion.gaze, motion.gazeY, 0.65);
      }
    }
  } finally {
    stage.dispose();
  }
  g.fillStyle = '#b8c7d4';
  g.font = '15px system-ui, sans-serif';
  g.fillText(
    (covered ? sideName(covered) + '被遮挡。' : '') +
      (restClosed ? '起始闭眼，睁眼基准为试放。' : '') +
      '正值向右、向下。请对照原画确认选区和眼神，位移仅表示虹膜笔触的运动。',
    col(0),
    sheet.height - 17,
  );
  return { sheet, measurements, portraits };
}

export function gazeComparison(study: ReturnType<typeof gazeStudy>) {
  const { sheet, portraits } = study;
  if (!portraits.length) return sheet;
  const offset = Math.ceil(portraits.length / 5) * 268;
  const all = canvas(sheet.width, sheet.height + offset);
  const g = all.getContext('2d')!;
  g.fillStyle = '#19212a';
  g.fillRect(0, 0, all.width, all.height);
  g.fillStyle = '#f4f6f9';
  g.textAlign = 'center';
  g.font = '600 17px system-ui, sans-serif';
  portraits.forEach(({ name, image }, i) => {
    const x = 14 + (i % 5) * (width + 6), y = Math.floor(i / 5) * 268;
    g.drawImage(image, x, y + 8, width, width);
    g.fillText(name, x + width / 2, y + 254);
  });
  g.drawImage(sheet, 0, offset);
  return all;
}
