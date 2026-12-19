import { canvas, pixels } from './artwork';
import { mappedSubject } from './scene';
import { blinkTiming, center, classify, eyeTimes, neutral, poseMesh, sample, type Box, type Page, type Role } from './rig';
import { rasterize, type Raster } from './seam';
import { bottomContact, brokenCut } from './crop';
import type { Figure } from './stage';

type Part = Figure['parts'][number];
type Ink = Pick<ImageData, 'data' | 'width' | 'height'>;
const body = 1,
  leftArm = 2,
  rightArm = 4,
  leftSleeve = 8,
  rightSleeve = 16,
  face = 32;
function contact(part: Part) {
  const { role, dir } = part.joint;
  if (role === 'arm') return dir > 0 ? leftArm : rightArm;
  if (role === 'sleeve') return dir > 0 ? leftSleeve : rightSleeve;
  if (role === 'face') return face;
  if (role === 'body' && !/shadow/i.test(part.layer.name)) return body;
  return 0;
}

// The iris and glints are composited into the sclera before deformation.
// Track which child supplies each covered texel through that same warp.
export function lensSource(part: Part, ink: Ink) {
  if (!part.lens) return;
  const layer = part.layer;
  const marks = new Uint8Array(ink.width * ink.height);
  const height = part.joint.pupil ? layer.texture.height : ink.height;
  const offset = (ink.height - height) * ink.width;
  const base = pixels(layer.texture).data;
  for (const child of part.lens) {
    const image = pixels(child.map),
      c = child.layer;
    const left = ((c.x - layer.x) * ink.width) / layer.w,
      top = ((c.y - layer.y) * height) / layer.h;
    const w = (c.w * ink.width) / layer.w,
      h = (c.h * height) / layer.h;
    for (let y = Math.max(0, Math.ceil(top - 0.5)); y < Math.min(top + h - 0.5, height); y++) {
      const row = Math.floor(((y + 0.5 - top) * image.height) / h);
      for (let x = Math.max(0, Math.ceil(left - 0.5)); x < Math.min(left + w - 0.5, ink.width); x++) {
        const col = Math.floor(((x + 0.5 - left) * image.width) / w);
        const from = (row * image.width + col) * 4,
          to = (y * ink.width + x) * 4;
        if (image.data[from + 3] < 100) continue;
        // A white glint on the white of the eye has no visual contribution.
        const distinct = [0, 1, 2].some((j) => Math.abs(base[to + j] - image.data[from + j]) > 12);
        const glint = child.joint.role === 'light';
        const at = offset + to / 4;
        marks[at] = distinct && (!glint || marks[at] === 1) ? (glint ? 2 : 1) : 0;
        for (let channel = 0; channel < 3; channel++) base[to + channel] = image.data[from + channel];
      }
    }
  }
  return marks;
}

// A one-texel glint can fall between all the face preview's sample centres.
// Revisit only that eye, clipping to the same review area and replaying the
// layers above it. Use the original visibility and contrast tests throughout.
function glintInEye(
  posed: (Raster & { part: Part; marks?: Uint8Array })[],
  dir: number,
  page: Page,
  region: Box,
) {
  const index = posed.findIndex(
    ({ part, marks }) => part.joint.dir === dir && part.joint.role === 'white' && marks?.includes(2),
  );
  if (index < 0) return false;
  const { xy, marks } = posed[index];
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (let i = 0; i < xy.length; i += 2) {
    left = Math.min(left, xy[i]);
    top = Math.min(top, xy[i + 1]);
    right = Math.max(right, xy[i]);
    bottom = Math.max(bottom, xy[i + 1]);
  }
  const x = Math.max(0, region.x, Math.floor(left));
  const y = Math.max(0, region.y, Math.floor(top));
  const w = Math.min(page.w, region.x + region.w, Math.ceil(right)) - x;
  const h = Math.min(page.h, region.y + region.h, Math.ceil(bottom)) - y;
  if (w <= 0 || h <= 0) return false;
  const cols = Math.min(288, Math.ceil(2 * w)),
    rows = Math.min(256, Math.ceil(2 * h));
  const visible = new Uint8Array(cols * rows);
  for (let i = index; i < posed.length; i++) {
    rasterize(posed[i], { x, y, w, h }, cols, rows, (q, texel) => {
      visible[q] = Number(i === index && marks![texel] === 2);
    });
  }
  return visible.includes(1);
}

// Visual observations locate areas to inspect in the rendered animation.
// Their relevance depends on the source, framing and author intent.
export type ExposedArea = {
  ms: number;
  layer: string;
  base: string;
  bounds: [number, number, number, number];
};
export function reviewFigure(
  figure: Pick<Figure, 'page' | 'parts' | 'structure'>,
  exposedAreas?: ExposedArea[],
) {
  return inspectFigure(figure, exposedAreas);
}

// The only exposed eye must work on its own. A glint remains optional.
export function checkVisibleFeatures(figure: Figure) {
  inspectFigure(figure, undefined, true);
}

function inspectFigure(
  figure: Pick<Figure, 'page' | 'parts' | 'structure'>,
  exposedAreas?: ExposedArea[],
  requireFeatures = false,
) {
  const {
    page,
    parts,
    structure: { motion },
  } = figure;
  const findings = new Map<string, string>();
  const warn = (key: string, text: string) => {
    if (!findings.has(key)) findings.set(key, text);
  };
  const feature = (key: string, text: string) => {
    if (requireFeatures) throw new Error(text);
    warn(key, text);
  };
  const head = parts.find((p) => p.joint.role === 'face')?.layer;
  if (!head) return page.review ?? [];
  const cover = figure.structure.bindings.get(head.id)?.coveredEye;
  const obscured = cover?.side === 'left' ? 1 : cover?.side === 'right' ? -1 : 0;
  if (cover?.profile) {
    warn('eyeCover', '按侧脸制作了可见的一只眼睛。请对照原画，确认转头时仍是侧脸。');
  } else if (cover) {
    const layer = parts.find((p) => p.layer.id === cover.layer);
    warn(
      'eyeCover',
      '角色' +
        (obscured === 1 ? '左' : '右') +
        '眼按「' +
        (layer?.layer.name ?? '前景') +
        '」遮挡处理，请核对转头和眨眼时的效果',
    );
  }
  for (const { joint, layer } of parts) {
    if (!['arm', 'leg', 'sleeve', 'white', 'blink', 'lash'].includes(joint.role)) continue;
    const side = layer.name.match(/(?:^|[_-])(L|R)(?=$|[_-])/i)?.[1]?.toUpperCase();
    if (side && side !== (joint.dir > 0 ? 'L' : 'R'))
      warn(
        'side',
        (joint.side ? '左右命名与指定侧别不符，请复核 ' : '左右命名与画面位置不符，请复核 ') +
          layer.name +
          ' 等图层',
      );
  }
  const inputs = parts.map((part) => {
    const image = pixels(part.map);
    return { part, image, mesh: part.mesh, mask: contact(part), marks: lensSource(part, image) };
  });
  const full = { x: 0, y: 0, w: page.w, h: page.h };
  const region = { x: head.x - 0.3 * head.w, y: head.y - 0.1 * head.h, w: 1.6 * head.w, h: 1.2 * head.h };
  const sides = [1, -1] as const;
  const any = (role: Role, dir?: number) =>
    parts.some((p) => p.joint.role === role && (dir === undefined || p.joint.dir === dir));
  // Missing features already block delivery. Visibility observations describe
  // existing layers. The single visible eye still needs a strict playback test.
  const name = (dir: number) => (dir > 0 ? '左' : '右');
  const noArms = !parts.some((p) => p.joint.role === 'arm' || p.joint.role === 'sleeve');
  if (noArms) warn('arms', '未分出手臂。若原画只到肩部，请核对裁切范围。若画中有手臂，请检查分层和绑定。');
  for (const dir of sides) {
    if (!noArms && !any('arm', dir)) warn('arm' + dir, '未识别角色' + name(dir) + '臂，请核对缺层与部位绑定');
    if (any('sleeve', -dir) && !any('sleeve', dir))
      warn('sleeve' + dir, '仅识别一侧衣袖，请确认另一侧是否需要补层');
    if (dir === obscured || !any('white', dir)) continue;
    const lens = parts.find((p) => p.joint.role === 'white' && p.joint.dir === dir);
    if (!lens?.lens?.some((child) => child.joint.role === 'light'))
      warn('light' + dir, name(dir) + '眼高光未单独分层，请对照原稿');
  }

  const rest = new Map<number, number>();
  const crop = requireFeatures ? undefined : bottomContact(figure);
  const noLegs = !parts.some(({ joint }) => joint.role === 'leg');
  if (!crop && noLegs) warn('framing', '请核对下身的裁切和前景遮挡。若原画中能看到左腿或右腿，请检查分层。');
  const bodyTimes = [0, 650, 807, 890, 1460, 2200];
  const times = motion.closedAtRest || cover || blinkTiming(motion).retimed
    ? new Set([...bodyTimes, ...eyeTimes(motion)])
    : bodyTimes;
  const frames = Array.from(times, (ms) => ({ ms, pose: sample(motion, ms) }));
  // The author can leave a control idle in this take. Check that both
  // mouth positions and the closed lid can still be drawn independently.
  if (requireFeatures) {
    frames.push({ ms: -1, pose: { ...neutral, blink: 1, mouth: 1 } });
    frames.push({ ms: -1, pose: neutral });
  }
  for (const { ms, pose } of frames) {
    const eyesOnly = ms >= 0 && !bodyTimes.includes(ms);
    const posed = inputs.map((p) => ({
      ...p,
      xy: poseMesh(p.mesh, p.part.layer, p.part.joint, pose, motion.leftCorrection),
    }));
    if (!eyesOnly && ms && crop?.targets.size && brokenCut(page, posed, crop.runs))
      warn('cut', '动作在 ' + ms + ' ms 时露出画面下缘的空隙，请检查衣袖与躯干的搭接。');
    const sampledGlints = new Set<number>();
    const visible = (area: Box, w: number, h: number, detail: boolean) => {
      const front = new Uint16Array(w * h),
        occupied = new Uint8Array(w * h);
      for (const [i, item] of posed.entries()) {
        rasterize(item, area, w, h, (idx, pixel) => {
          occupied[idx] |= item.mask;
          // Count the visible distal end separately. The shoulder may
          // remain visible while a folded hand disappears behind clothing.
          const distal =
            item.part.joint.role === 'arm' && pixel >= 0.72 * item.image.width * item.image.height;
          const channel = detail ? (item.marks?.[pixel] ?? 0) : Number(distal);
          if (channel === 2) sampledGlints.add(item.part.joint.dir);
          front[idx] = (i + 1) * 4 + channel;
        });
      }
      if (detail && !ms) {
        // Look below the actual chin, including when a scarf has a generic name.
        let covered = 0,
          total = 0;
        for (let x = Math.floor(0.45 * w); x <= 0.55 * w; x++) {
          let y = h - 1;
          while (y >= 0 && !(occupied[y * w + x] & face)) y--;
          if (y < 0) continue;
          const end = Math.min(h, y + Math.ceil(h * 0.1));
          for (y++; y < end; y++) {
            const layer = front[y * w + x] >> 2;
            if (layer && parts[layer - 1].joint.role === 'collar') covered++;
            total++;
          }
        }
        if (covered > total * 0.35) warn('collar', '领口覆盖下颌下方，请确认与参考图一致');
      }
      const count = new Uint32Array((parts.length + 1) * 4);
      let exposed = 0;
      const gaps = new Map<number, number[]>();
      for (let i = 0; i < front.length; i++) {
        const key = front[i];
        count[key]++;
        if (!detail || !key || occupied[i] & face) continue;
        const role = parts[(key >> 2) - 1].joint.role;
        if (role === 'white' || role === 'blink' || role === 'mouth' || role === 'lips') {
          exposed++;
          if (!exposedAreas) continue;
          const p = key >> 2,
            box = gaps.get(p) ?? [w, h, 0, 0];
          const x = i % w,
            y = Math.floor(i / w);
          box[0] = Math.min(x, box[0]);
          box[1] = Math.min(y, box[1]);
          box[2] = Math.max(x + 1, box[2]);
          box[3] = Math.max(y + 1, box[3]);
          gaps.set(p, box);
        }
      }
      if (exposed > 10 && exposedAreas)
        for (const [p, [x, y, r, b]] of gaps) {
          exposedAreas.push({
            ms,
            layer: parts[p - 1].layer.id,
            base: head.id,
            bounds: [
              area.x + (x / w) * area.w,
              area.y + (y / h) * area.h,
              ((r - x) / w) * area.w,
              ((b - y) / h) * area.h,
            ].map(Math.round) as ExposedArea['bounds'],
          });
        }
      const seen = (role: Role, dir?: number, channel = 0) =>
        parts.reduce(
          (n, p, i) =>
            p.joint.role === role && (dir === undefined || p.joint.dir === dir)
              ? n + count[(i + 1) * 4 + channel]
              : n,
          0,
        );
      const overlap = (mask: number) => occupied.some((n) => (n & mask) === mask);
      return { seen, overlap, exposed };
    };
    const figureView = eyesOnly || requireFeatures ? undefined : visible(full, 288, 384, false);
    const close = visible(region, 288, 256, true);
    const label = ms < 0 ? '在试放时' : '在 ' + ms + ' ms ';
    if (!crop && !noLegs && figureView) {
      for (const dir of sides) {
        if (!any('leg', dir)) warn('leg' + dir, '未识别角色' + name(dir) + '腿，请核对全身范围与遮挡');
        else if (!figureView.seen('leg', dir))
          warn('leg' + dir, name(dir) + '腿' + label + '不可见，请核对衣物遮挡和画序');
      }
    }
    if (close.exposed > 10) warn('skin', '眼口下方' + label + '缺少脸部底色，请检查遮挡补全');
    if (!close.seen('face')) {
      feature('hidden', '脸部' + label + '不可见，请检查头发与脸部画序');
      continue;
    }
    if (!eyesOnly) {
      if (pose.mouth > 0.35 && (requireFeatures || any('mouth')) && !close.seen('mouth'))
        feature('mouth', '张口' + label + '不可见，请检查口部图层和画序');
      if (!pose.mouth && (requireFeatures || any('lips')) && !close.seen('lips'))
        feature('lips', '闭唇' + label + '不可见，请检查口部图层和画序');
    }
    for (const dir of sides) {
      const side = name(dir);
      if (dir !== obscured && pose.blink < 0.6 && (requireFeatures || any('white', dir))) {
        if (requireFeatures && pose.blink === 0 && !close.seen('white', dir))
          throw new Error(side + '眼眼白' + label + '不可见，请检查虹膜范围和遮挡');
        if (!close.seen('white', dir, 1))
          feature('iris' + dir, side + '眼虹膜' + label + '不可见，请检查眼白遮罩和画序');
        if (
          !close.seen('white', dir, 2) &&
          !findings.has('light' + dir) &&
          (sampledGlints.has(dir) || !glintInEye(posed, dir, page, region))
        )
          warn('light' + dir, side + '眼高光' + label + '未在虹膜上显现，请检查遮罩和画序');
      } else if (
        dir !== obscured &&
        pose.blink === 1 &&
        (requireFeatures || any('blink', dir)) &&
        !close.seen('blink', dir)
      )
        feature('blink' + dir, side + '眼闭眼线' + label + '不可见，请检查画序');
      if (!figureView) continue;
      const arm = dir > 0 ? leftArm : rightArm,
        sleeve = dir > 0 ? leftSleeve : rightSleeve;
      const distal = figureView.seen('arm', dir, 1);
      const visibleArm = figureView.seen('arm', dir) + distal;
      if (!ms) rest.set(dir, distal);
      const before = rest.get(dir) ?? 0;
      if ((dir > 0 ? pose.leftInward : pose.rightInward) && before > 10 && distal < before * 0.1)
        warn('covered' + dir, side + '手' + label + '几乎不可见，请检查衣身与手臂的画序');
      if (any('arm', dir) && !visibleArm && !figureView.seen('sleeve', dir))
        warn('arm' + dir, side + '臂' + label + '被完全挡住，请检查画序');
      if (any('arm', dir) && any('sleeve', dir)) {
        if (!figureView.overlap(body | sleeve) || !figureView.overlap(sleeve | arm))
          warn('joint' + dir, side + '肩袖' + label + '与躯干或手臂缺少搭接，请检查补绘和支点');
      } else if (any('arm', dir) && !figureView.overlap(body | arm))
        warn('joint' + dir, side + '臂' + label + '与躯干缺少搭接，请检查肩部');
    }
  }
  return [...(page.review ?? []), ...findings.values()];
}

// Closing the eyes reveals the guide's skin. A consistent tint there can be
// quite visible even when almost all pixels on the sheet match. Sample the
// cheeks below the eyes. Signed medians ignore isolated lines and shadows.
function checkSkin(before: Ink, after: Ink, head: Box) {
  const channels: number[][] = [[], [], []];
  const x0 = Math.max(0, Math.round(head.x + head.w * 0.2));
  const x1 = Math.min(before.width, Math.round(head.x + head.w * 0.8));
  const y0 = Math.max(0, Math.round(head.y + head.h * 0.5));
  const y1 = Math.min(before.height, Math.round(head.y + head.h * 0.85));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = (y * before.width + x) * 4;
      if (before.data[p + 3] < 128 || after.data[p + 3] < 128) continue;
      for (let c = 0; c < 3; c++) channels[c].push(before.data[p + c] - after.data[p + c]);
    }
  }
  if (channels[0].length < 12) return '脸部可比较的区域太小，请对照原画检查眼口';
  if (channels.some((values) => Math.abs(values.sort((a, b) => a - b)[values.length >> 1]) > 24))
    return '脸部底色与原画不同，闭眼或张口时可能露出色块';
}

export function comparePixels(reference: Ink, art: Ink, head?: Box) {
  let common = 0,
    union = 0,
    colors = 0;
  for (let i = 0; i < reference.data.length; i += 4) {
    const left = reference.data[i + 3] >= 128,
      right = art.data[i + 3] >= 128;
    if (left || right) union++;
    if (!left || !right) continue;
    common++;
    for (let channel = i; channel < i + 3; channel++) {
      if (Math.abs(reference.data[channel] - art.data[channel]) > 80) {
        colors++;
        break;
      }
    }
  }
  const notes: string[] = [];
  if (!union || common / union < 0.8) notes.push('轮廓与参考图差异较大，请检查头身比例、服装和背景');
  if (common && colors / common > 0.18) notes.push('大面积颜色与参考图不同，请核对头发、肤色和服装');
  if (head && !notes.length) {
    const issue = checkSkin(reference, art, head);
    if (issue) notes.push(issue);
  }
  return notes;
}

// Only the eye variant visible in the original can be aligned to it.
export function checkAlignment(guide: Page, result: Page, closedAtRest = false) {
  for (const [i, part] of guide.layers.entries()) {
    const next = result.layers[i];
    if (!next || next.name !== part.name) return '提取后图层发生变化，请检查分层稿';
    const role = classify(part.name);
    if (role !== 'lips' && (closedAtRest ? role !== 'blink' : role !== 'white' && role !== 'eye')) continue;
    const [x, y] = center(part),
      [u, v] = center(next);
    if (Math.hypot(x - u, y - v) > Math.max(1.5, part.w * 0.15))
      return role === 'lips' ? '唇线与分层稿错位，张口时可能跳动' : '眼睛与分层稿错位，闭眼时可能留下重影';
  }
}

// A background fills in the outline used to register a cutout. Compare
// the whole painting only once the fitted scene actually includes it.
export function comparePainting(before: Ink, composite: Ink, scene: boolean, head?: Box) {
  if (scene) return comparePixels(before, composite, head);
  const ink = mappedSubject(before, composite.data)?.ink;
  if (!ink) return ['无法核对原画与分层稿的轮廓，请对照画幅和角色边界'];
  return comparePixels({ data: ink, width: before.width, height: before.height }, composite, head);
}

// Compare at neutral in the source coordinate system, before and after
// transfer. An unrelated guide must not pass just because we copied the PNG.
export function compareReference(
  figure: Figure,
  reference: HTMLCanvasElement,
  { guidePage, scene = false }: { guidePage?: Page; scene?: boolean } = {},
) {
  const { w, h } = figure.page;
  if (Math.abs((reference.width * h) / (reference.height * w) - 1) > 0.02)
    return ['参考图与分层稿的画布比例不同，请检查裁切和角色比例'];
  const plate = canvas(216, 288),
    ctx = plate.getContext('2d')!;
  ctx.drawImage(reference, 0, 0, 216, 288);
  const before = pixels(plate);
  const { closedAtRest } = figure.structure.motion;
  ctx.clearRect(0, 0, 216, 288);
  ctx.scale(216 / w, 288 / h);
  for (const { map, layer, joint } of figure.parts) {
    if (
      joint.role === 'mouth' ||
      (closedAtRest ? ['eye', 'white', 'lash', 'iris', 'light'].includes(joint.role) : joint.role === 'blink')
    )
      continue;
    ctx.drawImage(map, layer.x, layer.y, layer.w, layer.h);
  }
  const guide = pixels(plate);
  const head = figure.parts.find((p) => p.joint.role === 'face')?.layer;
  const notes = comparePainting(
    before,
    guide,
    scene,
    head && {
      x: (head.x * plate.width) / w,
      y: (head.y * plate.height) / h,
      w: (head.w * plate.width) / w,
      h: (head.h * plate.height) / h,
    },
  );
  const drift = guidePage && checkAlignment(guidePage, figure.page, closedAtRest);
  if (drift) notes.push(drift);
  return notes;
}
