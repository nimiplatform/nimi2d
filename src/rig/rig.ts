import Delaunator from 'delaunator';
import { z } from 'zod';

export const roles = {
  face: '脸部',
  hair: '头发',
  features: '五官',
  body: '躯干',
  collar: '衣领',
  arm: '手臂',
  sleeve: '衣袖',
  leg: '腿部',
  skirt: '裙摆',
  eye: '睁眼',
  white: '眼白',
  iris: '虹膜',
  light: '高光',
  lash: '睫毛',
  blink: '闭眼线',
  lips: '闭唇',
  mouth: '张口',
  fixed: '固定',
} as const;
export type Role = keyof typeof roles;
export type Box = { x: number; y: number; w: number; h: number };
export type Layer = Box & { id: string; name: string; texture: HTMLCanvasElement; sourceBounds?: Box };
export type Page = { w: number; h: number; layers: Layer[]; warnings: string[]; review?: string[] };
export type Point = [number, number];
export type Mesh = { rest: number[]; uv: number[]; triangles: number[] };

const value = z.number().min(0).max(1);
const identifier = z.string().regex(/^p\d+$/);
export const slot = z.strictObject({
  role: z.enum(Object.keys(roles) as [Role, ...Role[]]),
  pivot: z.tuple([value, value]).optional(),
  width: z.number().min(0.7).max(1.5).optional(),
  gain: z.number().min(0).max(1.5).optional(),
  attachment: value.optional(),
});
const stain = z.object({
  layers: z.array(identifier).min(1).max(128),
  shade: z.number().min(0.15).max(1.5),
  rect: z.tuple([value, value, value, value]).optional(),
  sample: z.object({ rgb: z.tuple([value, value, value]), tolerance: value }).optional(),
});
export const motion = z.strictObject({
  turn: z.number().min(-1).max(1),
  gaze: z.number().min(-1).max(1),
  mouth: value,
  reduceLipOverlap: z.boolean().optional(),
  blink: value,
  arm: value,
  leftInward: value.optional(),
  rightInward: value.optional(),
  drag: value,
  blinkMs: z.number().int().min(40).max(420),
  leftCorrection: z.number().min(-1).max(1),
});
const redraw = z.strictObject({
  kind: z.literal('redraw'),
  layer: identifier,
  sourceName: z.string().min(1).max(512),
  generated: z.boolean(),
  bounds: z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]),
  png: z.base64().max(12 * 1024 * 1024),
  digest: z.hash('sha256'),
  settings: slot,
  keepShade: z.boolean(),
  insert: z.strictObject({ anchor: identifier, position: z.enum(['front', 'back']) }).optional(),
});
export type Redraw = z.infer<typeof redraw>;
export const editSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bind'), layer: identifier, settings: slot }),
  z.object({ kind: z.literal('shade'), stain }),
  z.object({ kind: z.literal('motion'), motion }),
  redraw,
  z.strictObject({
    kind: z.literal('stack'),
    layer: identifier,
    together: z.array(identifier).min(1).max(127).optional(),
    inFrontOf: identifier,
  }),
]);
export type Edit = z.infer<typeof editSchema>;
export type Stain = z.infer<typeof stain>;
export type Motion = z.infer<typeof motion>;
export type Binding = z.infer<typeof slot>;
export const defaultMotion: Motion = {
  turn: 0.7,
  gaze: -0.55,
  arm: 0.5,
  drag: 0.5,
  blink: 1,
  mouth: 0.72,
  blinkMs: 120,
  leftCorrection: 0,
};
export type Pose = Omit<Motion, 'drag' | 'blinkMs' | 'leftCorrection'> & { sway: number; cloth: number };
export const neutral: Pose = { turn: 0, gaze: 0, arm: 0, blink: 0, mouth: 0, sway: 0, cloth: 0 };
export const duration = 3200;

function clamp(n: number) {
  return Math.max(0, Math.min(1, n));
}
function ease(n: number) {
  const f = clamp(n);
  return f * f * (3 - 2 * f);
}
const openStart = 0.07;
const openFull = 0.09;
const lipsEnd = 0.1;

// Keep the authored amplitude and timing. At a small opening the closed
// stroke thins first, then the mouth picks up before the stroke disappears.
export function mouthWeight(role: 'lips' | 'mouth', { mouth, reduceLipOverlap }: Pose) {
  if (role === 'lips') return 1 - ease(mouth / (reduceLipOverlap ? lipsEnd : 0.32));
  return reduceLipOverlap ? mouth * ease((mouth - openStart) / (openFull - openStart)) : mouth;
}
function windowed(t: number, start: number, rise: number, hold: number, fall: number) {
  return ease((t - start) / rise) - ease((t - start - rise - hold) / fall);
}
function aperture(m: Motion, ms: number) {
  return m.mouth * (windowed(ms, 565, 210, 135, 200) + 0.64 * windowed(ms, 1140, 240, 120, 290));
}
export function mouthReviewTime(m: Motion) {
  const desired = Math.min(0.15, m.mouth);
  let t = 565;
  while (t < 775 && aperture(m, t) < desired) t++;
  return t;
}

// A short transition can fit between all three adaptive probes. Include
// both sides so LINEAR playback cannot expose the hidden surface early.
export function lipTransitionKeys(m: Motion) {
  const keys: number[] = [];
  let previous = 0;
  for (let t = 1; t <= duration; t++) {
    const a = aperture(m, t);
    const phase = a <= openStart ? 0 : a < openFull ? 1 : a < lipsEnd ? 2 : 3;
    if (phase !== previous) keys.push(t - 1, t);
    previous = phase;
  }
  return keys;
}

// A spring follows the actual driving motion. A fixed time grid anchored at
// the start of the take makes scrubbing, playback and export agree.
function follow(ms: number, drive: (t: number) => number, frequency: number) {
  let lag = 0,
    velocity = 0;
  const dt = 1 / 120;
  const steps = (ms * 120) / 1000;
  let last = drive(0);
  for (let i = 1; i <= Math.ceil(steps); i++) {
    const h = Math.min(1, steps - i + 1) * dt;
    const target = drive(Math.min((i * 1000) / 120, ms));
    lag += last - target;
    velocity -= h * (frequency * frequency * lag + 1.18 * frequency * velocity);
    lag += h * velocity;
    last = target;
  }
  return lag * ease((duration - ms) / 350);
}

export function sample(m: Motion, ms: number): Pose {
  const turn = (t: number) => windowed(t, 150, 760, 870, 880);
  const lift = (t: number) => windowed(t, 380, 650, 540, 900);
  const head = turn(ms);
  return {
    turn: m.turn * head,
    gaze: m.gaze * windowed(ms, 60, 310, 1610, 650),
    blink: m.blink * windowed(ms, 755, 105, m.blinkMs, 160),
    mouth: aperture(m, ms),
    ...(m.reduceLipOverlap ? { reduceLipOverlap: true } : {}),
    arm: m.arm * lift(ms),
    ...(m.leftInward ? { leftInward: m.leftInward * lift(ms) } : {}),
    ...(m.rightInward ? { rightInward: m.rightInward * lift(ms) } : {}),
    sway: m.drag && m.turn && ms < duration ? m.drag * m.turn * follow(ms, turn, 12) : 0,
    cloth: m.drag && m.arm && ms < duration ? m.drag * m.arm * follow(ms, lift, 16) : 0,
  };
}

export function classify(name: string): Role {
  const n = name.toLowerCase();
  if (/sleeve|袖/.test(n)) return 'sleeve';
  if (/arm|hand|手|臂/.test(n)) return 'arm';
  if (/leg|shoe|foot|腿|鞋/.test(n)) return 'leg';
  if (/skirt|裙/.test(n)) return 'skirt';
  if (/hair|tail|ahoge|髪|发|辫/.test(n)) return 'hair';
  if (/brow|眉/.test(n)) return 'features';
  if (/sclera|white|眼白/.test(n)) return 'white';
  if (/iris|pupil|瞳|虹膜/.test(n)) return 'iris';
  if (/highlight|catchlight|高光/.test(n)) return 'light';
  if (/lash|睫毛/.test(n)) return 'lash';
  if (/eye|眼/.test(n)) return /clos|blink|闭/.test(n) ? 'blink' : 'eye';
  if (/mouth|lip|teeth|tongue|嘴|舌|唇/.test(n)) return /clos|shut|闭/.test(n) ? 'lips' : 'mouth';
  if (/face|head_base|脸|顔/.test(n)) return 'face';
  if (/ear|blush|nose|headdress|鼻|耳/.test(n)) return 'features';
  if (/collar|scarf|领/.test(n)) return 'collar';
  if (/bod|waist|torso|jacket|neck|shirt|strap|ribbon|coat|身|衣|颈/.test(n)) return 'body';
  return 'fixed';
}

export function structure(
  page: Page,
  edits: Edit[],
  initial?: { bindings: Map<string, Binding>; motion: Motion },
) {
  const bindings = new Map<string, Binding>(
    initial?.bindings ?? page.layers.map((l) => [l.id, { role: classify(l.name) }]),
  );
  const order = page.layers.map((l) => l.id);
  const stains: Stain[] = [];
  const redraws = new Map<string, Redraw>();
  const additions = new Map<string, Redraw>();
  let motion = initial?.motion ?? defaultMotion;
  for (const edit of edits) {
    switch (edit.kind) {
      case 'stack': {
        const { layer, together = [], inFrontOf } = edit;
        const selected = new Set([layer, ...together]);
        const moving = order.filter((id) => selected.has(id));
        if (moving.length !== 1 + together.length || selected.has(inFrontOf) || !bindings.has(inFrontOf))
          throw new Error('画序引用的图层无效');
        for (const id of moving) order.splice(order.indexOf(id), 1);
        order.splice(order.indexOf(inFrontOf) + 1, 0, ...moving);
        break;
      }
      case 'redraw':
        if (edit.insert) {
          const anchor = order.indexOf(edit.insert.anchor);
          if (anchor < 0 || bindings.has(edit.layer)) throw new Error('补层的画序参照缺失或图层编号重复');
          if (order.length >= 128) throw new Error('已达到 128 层上限，请精简图层后再补入');
          order.splice(anchor + (edit.insert.position === 'front' ? 1 : 0), 0, edit.layer);
          additions.set(edit.layer, edit);
        } else if (!bindings.has(edit.layer)) throw new Error('重绘目标已不存在');
        redraws.set(edit.layer, edit);
        if (!edit.keepShade) {
          for (const [index, stain] of stains.entries()) {
            stains[index] = { ...stain, layers: stain.layers.filter((id) => id !== edit.layer) };
          }
        }
        bindings.set(edit.layer, edit.settings);
        break;
      case 'bind':
        if (!bindings.has(edit.layer)) throw new Error('找不到绑定目标');
        bindings.set(edit.layer, edit.settings);
        break;
      case 'shade':
        if (edit.stain.layers.some((id) => !bindings.has(id))) throw new Error('找不到选区图层');
        stains.push(edit.stain);
        break;
      case 'motion':
        motion = edit.motion;
    }
  }
  return { bindings, motion, stains, redraws, order, additions };
}
export type Structure = ReturnType<typeof structure>;
export const center = (l: Box): Point => [l.x + l.w / 2, l.y + l.h / 2];
export function skeleton(page: Page, structure: Structure) {
  const { bindings } = structure;
  const group = (...rs: Role[]) => page.layers.filter((l) => rs.includes(bindings.get(l.id)!.role));
  const face = group('face').sort((a, b) => b.w * b.h - a.w * a.h)[0];
  const body = group('body').sort((a, b) => b.h - a.h)[0];
  const headX = face ? center(face)[0] : page.w / 2;
  // The subject's anatomical left is on the viewer's right, after mirroring.
  const side = (l: Box) => (center(l)[0] >= headX ? 1 : -1);
  const eyes = group('eye', 'white');
  const whites = group('white');
  const arms = group('sleeve', 'arm');
  const issues = [...page.warnings];
  if (!face) issues.push('请标记脸部，确认转头中心');
  if (!body) issues.push('请标记躯干，确认肩部与腰部');
  if (!group('mouth').length || !group('lips').length) issues.push('需分开绘制闭唇和张口');
  if (group('fixed').length) issues.push(group('fixed').length + ' 个未绑定部件保持静止');
  for (const dir of [-1, 1]) {
    const label = dir === 1 ? '左' : '右';
    if (!eyes.some((l) => side(l) === dir)) issues.push('缺少' + label + '侧睁眼图层');
    if (!group('blink').some((l) => side(l) === dir)) issues.push('缺少' + label + '眼闭眼线');
    const pupil = group('iris').find((l) => side(l) === dir);
    const white = whites.find((l) => side(l) === dir);
    if (!pupil || !white) {
      issues.push(label + '眼缺少独立虹膜或眼白，未启用注视');
    } else if (white.w <= pupil.w || center(pupil)[0] < white.x || center(pupil)[0] >= white.x + white.w) {
      issues.push(label + '眼虹膜与眼白缺少可见移动余量');
    }
  }
  const head = face || { x: page.w * 0.36, y: 0, w: page.w * 0.28, h: page.h * 0.25 };
  const shoulderY = body ? body.y + body.h * 0.22 : head.y + head.h;
  const waistY = body ? body.y + body.h * 0.95 : page.h * 0.53;
  const bind = (l: Layer) => {
    const settings = bindings.get(l.id)!;
    const dir = side(l);
    const find = (list: Layer[]) => list.find((it) => side(it) === dir);
    const white = find(whites);
    const iris = find(group('iris'));
    const eye = white || find(eyes);
    // Keep the contours attached to the same eye through a head turn. The
    // white carries the pupil, but the lashes and closed lid use separate art.
    const eyeGain =
      eye && (settings.role === 'lash' || settings.role === 'blink') ? bindings.get(eye.id)?.gain : undefined;
    // Added surfaces are appended in creation order independent of draw
    // order. Keep an arm's original shoulder anchor, even after a sleeve
    // is redrawn or a missing sleeve is inserted over a finished motion.
    const sleeves = arms.filter((a) => bindings.get(a.id)!.role === 'sleeve');
    const anchor =
      settings.role === 'arm'
        ? sleeves
            .filter((s) => !structure.additions.has(s.id) || page.layers.indexOf(s) < page.layers.indexOf(l))
            .map((s) => s.sourceBounds ?? s)
            .find((s) => side(s) === dir)
        : find(sleeves);
    const limb = anchor || find(arms);
    const arm = settings.role === 'arm' || settings.role === 'sleeve';
    const skin = arm ? find(group('arm')) : undefined;
    const armLayer = skin?.sourceBounds ?? skin;
    const pivot: Point = settings.pivot
      ? [l.x + settings.pivot[0] * l.w, l.y + settings.pivot[1] * l.h]
      : arm && limb
        ? [center(limb)[0] - dir * limb.w * 0.24, limb.y + limb.h * 0.12]
        : center(l);
    return {
      ...settings,
      gain: settings.gain ?? eyeGain,
      pivot,
      // A long hanging sleeve extends far below the arm. Estimate reach
      // from the arm itself and keep an explicit shoulder pivot untouched.
      reach: armLayer && {
        baseY: settings.pivot ? pivot[1] : Math.min(pivot[1], armLayer.y + armLayer.h * 0.13),
        x: armLayer.x + armLayer.w * (dir > 0 ? 0.88 : 0.12),
        y: armLayer.y + armLayer.h * 0.9,
        drape: anchor ? clamp((anchor.y + anchor.h - armLayer.y - armLayer.h) / armLayer.h) : 0,
      },
      dir,
      head,
      headX,
      shoulderY,
      waistY,
      eye,
      white,
      iris,
      closed: find(group('blink')),
      mouth: group('lips')[0],
    };
  };
  return { bind, issues, face, body };
}
export type Joint = ReturnType<ReturnType<typeof skeleton>['bind']> & {
  seam?: Float32Array;
  eyelid?: Float32Array;
};

// Cover occupied texels, retaining transparent gutters at the silhouette.
// Independent UVs allow the author to change the outline without stretching neighbours.
export function triangulate(
  l: Box,
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  breadth = 1,
): Mesh {
  const points: Point[] = [];
  const seen = new Set<number>();
  const step = Math.max(2, Math.ceil(Math.max(width, height) / (16 * breadth)));
  const add = (x: number, y: number) => {
    const key = y * (width + 1) + x;
    if (seen.has(key)) return;
    seen.add(key);
    points.push([x / width, y / height]);
  };
  for (let row = 0; row < height; row += step) {
    for (let column = 0; column < width; column += step) {
      const bottom = Math.min(height, row + step),
        right = Math.min(width, column + step);
      let opaque = false;
      for (let y = row; y < bottom && !opaque; ++y) {
        for (let x = column; x < right; ++x) {
          if (alpha[(y * width + x) * 4 + 3]) {
            opaque = true;
            break;
          }
        }
      }
      if (opaque) {
        add(column, row);
        add(right, row);
        add(column, bottom);
        add(right, bottom);
      }
    }
  }
  if (!points.length) throw new Error('图层中没有可见像素');
  const triangles = Array.from(Delaunator.from(points).triangles);
  const rest = points.flatMap(([u, v]) => [
    l.x + l.w * (u + (u - 0.5) * (breadth - 1) * ease((v - 0.08) / 0.8)),
    l.y + l.h * v,
  ]);
  return { rest, uv: points.flat(), triangles };
}

export function upperBodyShift(head: Box, pose: Pose): Point {
  return [pose.turn * head.w * 0.055, -pose.arm * head.h * 0.018];
}

// Bend in the moving arm's local frame after its existing authored swing.
// Spread the elbow over a circular arc. The hand beyond the arc follows
// its end tangent as a rigid unit rather than stretching across the torso.
function armBend(
  j: Joint,
  reach: NonNullable<Joint['reach']>,
  amount: number,
  c: number,
  s: number,
  shiftX: number,
  shiftY: number,
) {
  const cx = j.pivot[0] + shiftX,
    cy = reach.baseY + shiftY;
  const ex = reach.x - j.pivot[0],
    ey = reach.y - reach.baseY;
  const length = Math.max(1, Math.hypot(ex, ey));
  const tx = (ex * c - ey * s) / length,
    ty = (ex * s + ey * c) / length;
  const start = 0.18 * length,
    arc = 0.62 * length;
  const radians = (j.dir * amount * clamp(j.gain ?? 1) * Math.PI) / 180;
  // A trailing sleeve needs more shoulder rotation and less elbow curl
  // so that the hanging panel below the cuff can still fall vertically.
  const elbow = radians * (100 - 87 * reach.drape),
    shoulder = radians * (20 + 34 * reach.drape);
  const radius = arc / elbow;
  const drop = j.role === 'sleeve' && reach.drape ? reach.y + 0.16 * length : Infinity;
  return (x: number, y: number): Point => {
    const tail = Math.max(0, y - drop);
    let dx = x - cx,
      dy = y - cy - tail;
    const u = ty * dx - tx * dy,
      v = tx * dx + ty * dy;
    if (v > start) {
      const q = Math.min(1, (v - start) / arc) * elbow;
      const extra = Math.max(v - start - arc, 0);
      const a = Math.cos(q),
        b = Math.sin(q);
      const across = u * a + radius * (a - 1) - extra * b;
      const along = (radius + u) * b + start + extra * a;
      dx = across * ty + along * tx;
      dy = along * ty - across * tx;
    }
    const angle = shoulder * ease((Math.hypot(dx, dy) / j.head.h - 0.16) / 0.9);
    const cos = Math.cos(angle),
      sin = Math.sin(angle);
    return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos + tail];
  };
}

export function poseMesh(mesh: Mesh, layer: Box, j: Joint, pose: Pose, correction: number): Float32Array {
  const result = new Float32Array(mesh.rest.length);
  const {
    role,
    pivot: [px, py],
    head,
    headX,
    dir,
    eye,
    white,
    iris,
  } = j;
  const [shiftX, shiftY] = upperBodyShift(head, pose);
  const gain = j.gain ?? 1;
  const blink = clamp(pose.blink + (dir > 0 ? correction * pose.turn * pose.blink * (1 - pose.blink) : 0));
  const isEye = ['white', 'eye', 'iris', 'lash', 'light', 'blink'].includes(role);
  const stroke = isEye ? ease((blink - 0.68) / 0.32) : 0;
  const opening = j.closed ? (1 - blink) * (1 - ease((blink - 0.8) / 0.2)) : 1 - 0.91 * blink;
  // Once covered by the closed stroke, return the hidden surface to
  // zero height. A curved surface alone would leave nonzero triangles.
  // Correcting a single eye must not extend the authored closed interval.
  const follow = stroke * (1 - ease((Math.min(blink, pose.blink) - 0.95) / 0.05));
  const isHead = isEye || ['mouth', 'lips', 'hair', 'features', 'face'].includes(role);
  const limb = role === 'sleeve' || role === 'arm';
  const mouthScale = (role === 'mouth' || role === 'lips') && j.mouth ? mouthWeight(role, pose) : 1;
  const inward = (dir > 0 ? pose.leftInward : pose.rightInward) ?? 0;
  const angle = -dir * pose.arm * gain * 0.24;
  const c = Math.cos(angle),
    s = Math.sin(angle);
  const bend = inward && gain && j.reach ? armBend(j, j.reach, inward, c, s, shiftX, shiftY) : undefined;
  for (let i = 0; i < mesh.rest.length; i += 2) {
    let x = mesh.rest[i],
      y = mesh.rest[i + 1];
    if (limb) {
      const influence = ease((y - py + head.h * 0.09) / (head.h * 0.52));
      x += ((x - px) * (c - 1) - (y - py) * s) * influence;
      y += ((mesh.rest[i] - px) * s + (y - py) * (c - 1)) * influence;
    }
    // When a variant vanishes, flatten it to a line. Keeping its horizontal
    // extent prevents a GLB player from shrinking the whole eye or mouth
    // sideways between the last open key and the closed pose.
    let aperture = 1;
    let axis = headX;
    if (isEye && eye) {
      const lid = j.closed ? center(j.closed)[1] : eye.y + 0.66 * eye.h;
      // Move the pupil inside a shared eye-space warp, fixing the canthi.
      if (white && iris && (role === 'white' || role === 'lash')) {
        const u = clamp((x - white.x) / white.w);
        const travel = Math.max(0, white.w - iris.w) * 0.27;
        // Keep projection monotone even at maximum gain. The derivative of
        // 4u(1-u) reaches ±4 at the canthi, so travel must stay below ¼ width.
        const shift = Math.min(gain * Math.min(travel, white.w * 0.2), white.w * 0.24);
        x += pose.gaze * shift * 4 * u * (1 - u);
      }
      const scale = role === 'blink' ? stroke : opening;
      y = lid + (y - lid) * scale;
      aperture = scale;
      if (role === 'blink' && stroke && opening) {
        // Bring in the line at the upper lash instead of drawing a
        // second stroke through the centers of the narrowing irises.
        const u = clamp((x - eye.x) / eye.w);
        y -= 0.45 * eye.h * opening * Math.sin(Math.PI * u) * ease((blink - 0.68) / 0.06);
      } else if (j.closed && j.eyelid && stroke) {
        // A lash can extend beyond the ends of the closed ink. Tuck the
        // tips under that line while keeping the iris width unchanged.
        const inset = Math.min(j.closed.w * 0.07, j.closed.h * 0.2);
        const tip = Math.min(j.closed.x + j.closed.w - inset, Math.max(j.closed.x + inset, x));
        x += (tip - x) * stroke;
        const curve = j.eyelid;
        const pos = Math.min(
          curve.length - 1,
          Math.max(0, ((x - j.closed.x) / j.closed.w) * curve.length - 0.5),
        );
        const left = Math.floor(pos),
          right = Math.min(curve.length - 1, left + 1);
        const offset = curve[left] + (curve[right] - curve[left]) * (pos - left);
        y += offset * j.closed.h * follow;
        aperture += follow;
      }
      axis = center(eye)[0];
    }
    if (role === 'mouth') {
      const top = j.mouth ? center(j.mouth)[1] : layer.y;
      y = top + (y - top) * mouthScale;
      aperture = mouthScale;
    }
    if (role === 'lips') {
      y = py + (y - py) * mouthScale;
      aperture = mouthScale;
      axis = px;
    }
    if (isHead) {
      const u = (x - headX) / head.w;
      const projection = Math.max(0, 1 - 3.1 * u * u);
      const depth = role === 'hair' ? 0.045 : role === 'face' ? 0.075 : 0.095;
      x += head.w * pose.turn * gain * (depth * projection - 0.046 * u * pose.turn);
      const tilt = u * aperture + ((axis - headX) / head.w) * (1 - aperture);
      y += head.h * pose.turn * gain * tilt * 0.018;
      if (role === 'hair') x += pose.sway * head.w * 0.19 * gain * ease((y - layer.y) / layer.h);
    }
    if (role !== 'fixed') {
      const upper = isHead || limb ? 1 : ease((j.waistY - y) / Math.max(j.waistY - j.shoulderY, 1));
      x += upper * shiftX;
      y += upper * shiftY;
      if (role === 'skirt') x += pose.sway * head.w * 0.11 * gain * ease((y - layer.y) / layer.h);
    }
    if (role === 'sleeve') {
      const v = mesh.uv[i + 1];
      x += dir * pose.cloth * gain * layer.w * 0.095 * ease(v);
      if (j.seam) {
        const lock = j.seam[i / 2] * (j.attachment ?? 1);
        const originalX = layer.x + mesh.uv[i] * layer.w;
        const originalY = mesh.rest[i + 1];
        const torso = ease((j.waistY - originalY) / Math.max(j.waistY - j.shoulderY, 1));
        x += lock * (originalX + torso * shiftX - x);
        y += lock * (originalY + torso * shiftY - y);
      }
    }
    if (bend) [x, y] = bend(x, y);
    result[i] = x;
    result[i + 1] = y;
  }
  return result;
}
