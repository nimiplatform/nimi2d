import Delaunator from 'delaunator';
import { z } from 'zod';
import type { GripReview } from './grip';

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
  fixed: '未绑定',
  stationary: '场景道具',
} as const;
export type Role = keyof typeof roles;
export const supportsSide = (role: Role) => role === 'arm' || role === 'sleeve' || role === 'leg';
const sideMessage = '只有手臂、衣袖和腿部可以指定角色左右侧。';
export type Box = { x: number; y: number; w: number; h: number };
export type Layer = Box & {
  id: string;
  name: string;
  texture: HTMLCanvasElement;
  sourceBounds?: Box;
  // Local paint may extend the texture past the authored limb.
  paintBase?: Layer;
  paintEdges?: Box[];
  jaw?: true;
};
export type Page = { w: number; h: number; layers: Layer[]; warnings: string[]; review?: string[] };
export type Point = [number, number];
export type Mesh = { rest: number[]; uv: number[]; triangles: number[] };

const value = z.number().min(0).max(1);
const identifier = z.string().regex(/^p\d+$/);
const coordinate = z.number().min(0).max(8192);
export const eyeOcclusion = z
  .strictObject({ layer: identifier.optional(), profile: z.boolean().optional() })
  .refine(({ layer, profile }) => (layer ? profile === undefined : profile === true));
const coveredEye = eyeOcclusion.safeExtend({
  side: z.enum(['left', 'right']),
  center: z.tuple([coordinate, coordinate]),
});
export type CoveredEye = z.infer<typeof coveredEye>;
const coverMessage = '请在脸部标记侧脸轮廓或遮住眼睛的前景图层。';
const gripAnchor = z.strictObject({
  hand: identifier,
  cuff: identifier,
  contact: z.tuple([coordinate, coordinate]),
  wrist: z.tuple([coordinate, coordinate]),
});
export type GripAnchor = z.infer<typeof gripAnchor>;
const flexPin = z.strictObject({ target: identifier, point: z.tuple([coordinate, coordinate]) });
export type FlexPin = z.infer<typeof flexPin>;
export const maxFlexPins = 12;
export const duration = 3200;
const gustTime = z.int().min(0).max(duration);
const breeze = z
  .strictObject({
    root: flexPin,
    tip: z.tuple([coordinate, coordinate]),
    direction: z.enum(['left', 'right', 'up', 'down']),
    strength: z.number().positive().max(1),
    startMs: gustTime,
    endMs: gustTime,
  })
  .refine(({ startMs, endMs }) => startMs < endMs, { message: '轻风结束时间须晚于开始时间。' });
export type Breeze = z.infer<typeof breeze>;
export function gripCount(role: Role) {
  return role === 'stationary' ? 1 : role === 'fixed' ? 2 : 0;
}
const gripMessage = '静止支撑请选择一只手和相连的袖口，双手持物请选择两组。';
// Leave time for a delayed swing to settle before the end of the take.
export const maxSwayDelayMs = 400;
export function supportsSway<T extends { role: Role; follow?: string }>(binding: T): binding is T & {
  role: 'hair' | 'skirt' | 'sleeve';
  follow?: undefined;
} {
  return binding.follow === undefined && ['hair', 'skirt', 'sleeve'].includes(binding.role);
}
export const slot = z
  .strictObject({
    role: z.enum(Object.keys(roles) as [Role, ...Role[]]),
    coveredEye: coveredEye.optional(),
    side: z.enum(['left', 'right']).optional(),
    follow: identifier.optional(),
    grip: z.array(gripAnchor).min(1).max(2).optional(),
    flex: z.array(flexPin).min(2).max(maxFlexPins).optional(),
    breeze: breeze.optional(),
    cut: z.literal('bottom').optional(),
    pivot: z.tuple([value, value]).optional(),
    width: z.number().min(0.7).max(1.5).optional(),
    gain: z.number().min(0).max(1.5).optional(),
    swayDelayMs: z.int().positive().max(maxSwayDelayMs).optional(),
    attachment: value.optional(),
    sleeveFollow: value.optional(),
  })
  .refine(({ role, side }) => !side || supportsSide(role), { message: sideMessage })
  .refine(({ role, coveredEye }) => !coveredEye || role === 'face', { message: coverMessage })
  .refine(({ role, grip }) => !grip || grip.length === gripCount(role), { message: gripMessage })
  .refine((b) => b.sleeveFollow === undefined || (b.role === 'sleeve' && !b.follow), {
    message: '只有独立的衣袖可随转身起伏。',
  })
  .refine((b) => !b.swayDelayMs || supportsSway(b), {
    message: '摆动延后只能用于独立运动的发片、裙摆或衣袖。',
  });
const stain = z.object({
  layers: z.array(identifier).min(1).max(128),
  shade: z.number().min(0.15).max(1.5),
  rect: z.tuple([value, value, value, value]).optional(),
  sample: z.object({ rgb: z.tuple([value, value, value]), tolerance: value }).optional(),
});
const flow = z.number().min(0).max(1.5);
const motionFields = z.strictObject({
  turn: z.number().min(-1).max(1),
  yaw: z.number().min(-1).max(1).optional(),
  gaze: z.number().min(-1).max(1),
  gazeY: z.number().min(-1).max(1).optional(),
  centerGaze: value.optional(),
  mouth: value,
  singleOpening: z.boolean().optional(),
  preserveLipShape: z.boolean().optional(),
  reduceLipOverlap: z.boolean().optional(),
  blink: value,
  openEyes: value.optional(),
  closedAtRest: z.literal(true).optional(),
  arm: value,
  leftInward: value.optional(),
  rightInward: value.optional(),
  breath: value.optional(),
  idleBlink: z.boolean().optional(),
  drag: value,
  hairFlow: flow.optional(),
  clothFlow: flow.optional(),
  blinkCloseMs: z.int().positive().optional(),
  blinkOpenMs: z.int().positive().optional(),
  blinkMs: z.number().int().min(40).max(420),
  leftCorrection: z.number().min(-1).max(1),
});
export const motion = motionFields.superRefine((m, ctx) => {
  if (m.closedAtRest && m.idleBlink)
    ctx.addIssue({
      code: 'custom', path: ['idleBlink'],
      message: '角色平时闭眼，不能在待机时再眨眼。可以只保留呼吸。',
    });
  const { closeMs, openMs, maxCloseMs, maxOpenMs } = blinkTiming(m);
  if (closeMs > maxCloseMs)
    ctx.addIssue({
      code: 'custom', path: ['blinkCloseMs'],
      message: '合眼时间超出可用时段。保留原动作时最多可用 ' + maxCloseMs + ' 毫秒。',
    });
  if (openMs > maxOpenMs)
    ctx.addIssue({
      code: 'custom', path: ['blinkOpenMs'],
      message: '睁眼时间超出可用时段。保留当前停顿时最多可用 ' + maxOpenMs + ' 毫秒。',
    });
});
const redraw = z.strictObject({
  kind: z.literal('redraw'),
  layer: identifier,
  sourceName: z.string().min(1).max(512),
  generated: z.boolean(),
  // Identifies the extraction that local brush edits were made against.
  fromSelection: z.literal(true).optional(),
  keepGrid: z.literal(true).optional(),
  // Outside edges are independent. Removing a patch of background
  // spanning several sheets must be reviewed and undone together.
  cleanup: z.enum(['edge', 'paper']).optional(),
  // An assistant proposal can move original ink between two sheets. Track
  // which one it came from until the author reviews or undoes that edit.
  outlineFrom: identifier.optional(),
  // A new backdrop can leave out original strokes already restored to
  // moving layers. Those edits have to travel together during review.
  backdropUnder: z.array(identifier).min(1).max(127).optional(),
  scenePiece: z.literal(true).optional(),
  accessory: z.literal(true).optional(),
  // The lower lip and the cavity of an already open smile share one jaw.
  jaw: z.literal(true).optional(),
  bounds: z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]),
  png: z.base64().max(12 * 1024 * 1024),
  digest: z.hash('sha256'),
  settings: slot,
  keepShade: z.boolean(),
  insert: z.strictObject({ anchor: identifier, position: z.enum(['front', 'back']) }).optional(),
});
export type Redraw = z.infer<typeof redraw>;
const operation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bind'), layer: identifier, settings: slot }),
  z.object({ kind: z.literal('shade'), stain, adjustment: z.hash('sha256').optional() })
    .refine(({ adjustment, stain }) =>
      !adjustment || (stain.layers.length === 1 && !stain.rect && !stain.sample),
    { message: '亮度调整需要单独一层。' }),
  z.object({ kind: z.literal('motion'), motion }),
  redraw,
  z.strictObject({
    kind: z.literal('stack'),
    layer: identifier,
    together: z.array(identifier).min(1).max(127).optional(),
    inFrontOf: identifier,
  }),
]);
export type Operation = z.infer<typeof operation>;
const exchange = z.strictObject({
  request: z.string().trim().min(1).max(1600),
  response: z.string().max(1200),
});
export const dialogue = z.array(exchange);
export type Dialogue = z.infer<typeof dialogue>;
// One tool action can repaint several interdependent layers. Never expose
// half of that action to undo, redo or a saved project.
export const editSchema = z.discriminatedUnion('kind', [
  ...operation.options,
  z
    .strictObject({
      kind: z.literal('group'),
      changes: z.array(operation).min(1).max(128),
      direction: exchange.extend({ turn: z.uuid(), dialogue: dialogue.optional() }).optional(),
    })
    .refine((group) => group.changes.length > 1 || !!group.direction),
]);
export type Edit = z.infer<typeof editSchema>;
export function* operations(edits: Edit[]) {
  for (const edit of edits) {
    if (edit.kind === 'group') yield* edit.changes;
    else yield edit;
  }
}
export type Stain = z.infer<typeof stain>;
export type Motion = z.infer<typeof motionFields>;
export type Binding = z.infer<typeof slot>;
export const defaultMotion: Motion = {
  turn: 0.7,
  gaze: -0.55,
  arm: 0.5,
  drag: 0.5,
  blink: 1,
  mouth: 0.72,
  singleOpening: true,
  blinkMs: 120,
  leftCorrection: 0,
};
export type Pose = Omit<
  Motion, 'drag' | 'blinkMs' | 'blinkCloseMs' | 'blinkOpenMs' | 'leftCorrection' | 'closedAtRest' | 'singleOpening'
> & {
  sway: number;
  cloth: number;
  swingDrive?: { turn: number; lift: number };
  rise?: number;
  timeMs?: number;
};
export const neutral: Pose = { turn: 0, gaze: 0, arm: 0, blink: 0, mouth: 0, sway: 0, cloth: 0 };

export function restPose(m: Motion): Pose {
  const pose = m.closedAtRest ? { ...neutral, blink: 1 } : neutral;
  return m.openEyes === undefined ? pose : { ...pose, openEyes: m.openEyes };
}

export const openingMs = 720;
export const defaultBlinkCloseMs = 105;
export const defaultBlinkOpenMs = 160;
export const blinkHoldStart = (m: Motion) => (m.closedAtRest ? 1500 : 860);

// Leave the authored hold on its beat. A slow blink borrows time from
// either side, never from the initial awakening or the closing pose.
export function blinkTiming(m: Motion) {
  const closeMs = m.blinkCloseMs ?? defaultBlinkCloseMs;
  const openMs = m.blinkOpenMs ?? defaultBlinkOpenMs;
  const closed = blinkHoldStart(m), end = closed + m.blinkMs;
  const reserved = m.closedAtRest ? openingMs : 0;
  return {
    closeMs, openMs, start: closed - closeMs, closed, end, opened: end + openMs,
    maxCloseMs: closed - reserved, maxOpenMs: duration - reserved - end,
    retimed: closeMs !== defaultBlinkCloseMs || openMs !== defaultBlinkOpenMs,
  };
}

export function blinkReviewTime(
  m: Motion,
  control: 'blink' | 'blinkMs' | 'blinkCloseMs' | 'blinkOpenMs' | 'leftCorrection' | 'openEyes',
) {
  if (control === 'openEyes') return m.closedAtRest ? openingMs : 0;
  const { start, closeMs, closed, end, openMs } = blinkTiming(m);
  // At one millisecond there is no integer midpoint. Show the open
  // side of each transition next to the separate closed frame.
  if (control === 'leftCorrection' || control === 'blinkCloseMs') return start + Math.floor(closeMs / 2);
  if (control === 'blinkOpenMs') return end + Math.ceil(openMs / 2);
  if (control === 'blinkMs') return end;
  return closed + Math.floor(m.blinkMs / 2);
}

export function eyeTimes(m: Motion): number[] {
  const { closed, end, opened, retimed } = blinkTiming(m);
  const closing = blinkReviewTime(m, 'blinkCloseMs'), opening = blinkReviewTime(m, 'blinkOpenMs');
  if (m.closedAtRest)
    return retimed
      ? [0, openingMs, closing, closed + 30, opening, duration]
      : [0, openingMs / 2, openingMs, closed + 30, opened, duration];
  const after = Math.min(duration - 1, Math.max(1460, opened));
  return [0, closing, closed + 30, retimed ? opening : end + 45, after, duration];
}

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
const responseStart = 565;
const responseRise = 210;
export const mouthPeakMs = responseStart + responseRise;
function aperture(m: Motion, ms: number) {
  // A single response eases from the first peak into the smaller second
  // peak. Both phrases share the exact opening and return curves.
  if (m.singleOpening && ms >= 910 && ms <= 1380)
    return m.mouth * (1 - 0.36 * ease((ms - 910) / 470));
  return m.mouth * (windowed(ms, responseStart, responseRise, 135, 200) + 0.64 * windowed(ms, 1140, 240, 120, 290));
}
export function mouthReviewTime(m: Motion) {
  const desired = Math.min(0.15, m.mouth);
  let t = responseStart;
  while (t < mouthPeakMs && aperture(m, t) < desired) t++;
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
function follow(ms: number, drive: (t: number) => number, frequency: number, delayMs = 0) {
  if (ms <= delayMs || ms >= duration) return 0;
  let lag = 0,
    velocity = 0;
  const dt = 1 / 120;
  const elapsed = ms - delayMs;
  const steps = (elapsed * 120) / 1000;
  let last = drive(0);
  for (let i = 1; i <= Math.ceil(steps); i++) {
    const h = Math.min(1, steps - i + 1) * dt;
    const target = drive(Math.min((i * 1000) / 120, elapsed));
    lag += last - target;
    velocity -= h * (frequency * frequency * lag + 1.18 * frequency * velocity);
    lag += h * velocity;
    last = target;
  }
  return lag * ease((duration - ms) / 350);
}

const turn = (t: number) => windowed(t, 150, 760, 870, 880);
const gazeStart = 370, gazeEnd = 1980;

// Compare both eyes at the same instant. A slow lid can still cover the
// pupil at the usual pose, so prefer a clearer frame of the held look.
export function gazeReviewTime(m: Motion) {
  const { start, opened } = blinkTiming(m);
  if (m.closedAtRest) return Math.min(1190, start);
  if (opened <= gazeEnd) return Math.max(1460, opened);
  const before = Math.max(gazeStart, start);
  return sample(m, before).blink < sample(m, gazeEnd).blink ? before : gazeEnd;
}
const lift = (t: number) => windowed(t, 380, 650, 540, 900);

// Only the free material lags behind. Its root, the underlying gesture
// and the return to the original drawing stay on the author's clock.
function turnLag(pose: Pose, delay?: number) {
  return delay && pose.timeMs && pose.swingDrive
    ? pose.swingDrive.turn * follow(pose.timeMs, turn, 12, delay)
    : pose.sway;
}

function swing(pose: Pose, { role, swayDelayMs }: Binding) {
  if (role !== 'sleeve') return turnLag(pose, swayDelayMs);
  return swayDelayMs && pose.timeMs && pose.swingDrive
    ? pose.swingDrive.lift * follow(pose.timeMs, lift, 16, swayDelayMs)
    : pose.cloth;
}

export function sample(m: Motion, ms: number): Pose {
  const head = turn(ms);
  const looking = windowed(ms, 60, gazeStart - 60, gazeEnd - gazeStart, 650);
  // The source expression and the later blink are independent. Setting
  // blink to zero must not expose the hidden eyes at rest.
  const { start, closeMs, openMs } = blinkTiming(m);
  const blink = m.blink * windowed(ms, start, closeMs, m.blinkMs, openMs);
  const open = m.closedAtRest ? windowed(ms, 0, openingMs, duration - 2 * openingMs, openingMs) : 1;
  return {
    ...(ms > 0 && ms < duration
      ? { timeMs: ms, swingDrive: { turn: m.drag * m.turn, lift: m.drag * m.arm } }
      : {}),
    turn: m.turn * head,
    ...(m.yaw && head ? { yaw: m.yaw * head } : {}),
    gaze: m.gaze * looking,
    ...(m.gazeY && looking ? { gazeY: m.gazeY * looking } : {}),
    ...(m.centerGaze && looking ? { centerGaze: m.centerGaze * looking } : {}),
    blink: m.closedAtRest ? 1 - open * (1 - blink) : blink,
    ...(m.openEyes === undefined ? {} : { openEyes: m.openEyes }),
    mouth: aperture(m, ms),
    ...(m.reduceLipOverlap ? { reduceLipOverlap: true } : {}),
    arm: m.arm * lift(ms),
    ...(m.leftInward ? { leftInward: m.leftInward * lift(ms) } : {}),
    ...(m.rightInward ? { rightInward: m.rightInward * lift(ms) } : {}),
    ...(m.hairFlow === undefined ? {} : { hairFlow: m.hairFlow }),
    ...(m.clothFlow === undefined ? {} : { clothFlow: m.clothFlow }),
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

// Expression variants collapse to a line, or are clipped into another
// layer's texture. They cannot provide an independent surface.
export function hasSurface(role: Role) {
  return !['eye', 'white', 'iris', 'light', 'lash', 'blink', 'lips', 'mouth'].includes(role);
}

export function canFollow(role: Role) {
  return role !== 'stationary' && hasSurface(role);
}

export function unbound(binding: Binding) {
  return binding.role === 'fixed' && !binding.follow && !binding.grip && !binding.flex;
}

export function canDrivePin(binding: Binding) {
  return hasSurface(binding.role) && !binding.flex && !unbound(binding);
}

export function freeForBreeze(bindings: Map<string, Binding>, id: string) {
  const b = bindings.get(id);
  if (!b || !['hair', 'collar', 'skirt'].includes(b.role) || b.follow || b.grip || b.flex) return false;
  for (const other of bindings.values())
    if (other.follow === id || other.flex?.some((p) => p.target === id) || other.breeze?.root.target === id)
      return false;
  return true;
}

function validFollow(bindings: Map<string, Binding>, id: string, target: string) {
  const seen = new Set([id]);
  for (;;) {
    const binding = bindings.get(target);
    if (!binding || seen.has(target) || !canFollow(binding.role)) return false;
    if (!binding.follow) return binding.role !== 'fixed' || !!binding.grip;
    seen.add(target);
    target = binding.follow;
  }
}

// A wrist has one movement source while a contact is active. The item
// owns the link, even when the artist starts from a hand or sleeve.
export function gripFor({ bindings }: Structure, id: string) {
  for (const [item, binding] of bindings) {
    const pair = binding.grip?.find((p) => p.hand === id || p.cuff === id);
    if (pair) return { item, hand: pair.hand, cuff: pair.cuff, support: binding.role === 'stationary' };
  }
}

export function followTargets(structure: Structure, id: string): string[] {
  const { bindings, order } = structure;
  const binding = bindings.get(id);
  if (!binding || binding.grip || binding.flex || !canFollow(binding.role)) return [];
  const contact = gripFor(structure, id);
  if (contact) return id === contact.hand ? [contact.cuff] : [];
  return order.filter((target) => validFollow(bindings, id, target));
}

export function checkGrips(bindings: Map<string, Binding>) {
  const assigned = new Set<string>();
  for (const [item, binding] of bindings) {
    if (!binding.grip) continue;
    if (!binding.grip.length || binding.grip.length !== gripCount(binding.role)) throw new Error(gripMessage);
    if (binding.follow) throw new Error('持物或支撑的道具不能同时跟随其他图层。');
    for (const id of [item, ...binding.grip.flatMap(({ hand, cuff }) => [hand, cuff])]) {
      if (!bindings.has(id)) throw new Error('持物所需的图层已不存在，请重新选择。');
      if (assigned.has(id)) throw new Error('手、袖口与道具须各用一层，不能重复参与握持或支撑。');
      assigned.add(id);
    }
    for (const { hand, cuff } of binding.grip) {
      const palm = bindings.get(hand)!,
        arm = bindings.get(cuff)!;
      if (arm.follow || !['arm', 'sleeve'].includes(arm.role))
        throw new Error('请用独立运动的手臂或衣袖带动手腕。');
      if (
        palm.cut ||
        (palm.follow ? palm.follow !== cuff || !['arm', 'fixed'].includes(palm.role) : palm.role !== 'arm')
      )
        throw new Error('手部须独立绑定为手臂，或只跟随本侧袖口，且不能固定在画面下缘。');
    }
  }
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
  // A new setting of the same brightness control replaces its previous
  // value. Independent strokes and masked selections retain their order.
  const tintLayers = new Map<number | string, Stain>();
  let stroke = 0;
  const redraws = new Map<string, Redraw>();
  const paintBases = new Map<string, { source?: Redraw; edges: Box[] }>();
  const jaw = new Set<string>();
  const additions = new Map<string, Redraw>();
  let motion = initial?.motion ?? defaultMotion;
  for (const edit of operations(edits)) {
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
        if (
          edit.jaw &&
          (!edit.fromSelection || !edit.generated || !['lips', 'mouth'].includes(edit.settings.role))
        )
          throw new Error('下颌绑定需要从原画提取的唇部与口腔。');
        // Keep the articulation across local brush work. Only a new
        // selection may replace the cut and its movement together.
        if (edit.fromSelection) {
          if (edit.jaw) jaw.add(edit.layer);
          else jaw.delete(edit.layer);
        }
        if (edit.scenePiece && (edit.settings.role !== 'stationary' || edit.insert?.position !== 'back'))
          throw new Error('取回的静物需要先作为独立图层放在角色身后。');
        if (edit.backdropUnder && (!edit.generated || edit.settings.role !== 'stationary' ||
          edit.insert?.position !== 'back' || edit.scenePiece ||
          edit.backdropUnder.some((id) => !redraws.has(id) || additions.has(id))))
          throw new Error('背景依赖的前景笔触不完整，请与对应图层一起恢复。');
        if (
          edit.accessory &&
          (!edit.generated ||
            edit.insert?.position !== 'back' ||
            edit.settings.role !== 'fixed' ||
            !edit.settings.follow)
        )
          throw new Error('取回的配饰需要独立图层和跟随部位。');
        if (edit.insert) {
          const anchor = order.indexOf(edit.insert.anchor);
          if (anchor < 0 || bindings.has(edit.layer)) throw new Error('补层的画序参照缺失或图层编号重复');
          if (order.length >= 128) throw new Error('已达到 128 层上限，请精简图层后再补入');
          order.splice(anchor + (edit.insert.position === 'front' ? 1 : 0), 0, edit.layer);
          additions.set(edit.layer, edit);
        } else if (!bindings.has(edit.layer)) throw new Error('重绘目标已不存在');
        if (edit.keepGrid) {
          if (edit.insert || edit.fromSelection || !supportsSide(edit.settings.role))
            throw new Error('局部补笔需要已有的手臂、衣袖或腿部。');
          const frame = paintBases.get(edit.layer);
          const previous = redraws.get(edit.layer);
          if (frame && previous) {
            const [x, y, w, h] = previous.bounds;
            frame.edges.push({ x, y, w, h });
          } else paintBases.set(edit.layer, { source: previous, edges: [] });
        } else paintBases.delete(edit.layer);
        redraws.set(edit.layer, edit);
        if (!edit.keepShade) {
          for (const [key, stain] of tintLayers) {
            if (!stain.layers.includes(edit.layer)) continue;
            const layers = stain.layers.filter((id) => id !== edit.layer);
            if (layers.length) tintLayers.set(key, { ...stain, layers });
            else tintLayers.delete(key);
          }
        }
        bindings.set(edit.layer, edit.settings);
        break;
      case 'bind':
        if (!bindings.has(edit.layer)) throw new Error('找不到绑定目标');
        bindings.set(edit.layer, edit.settings);
        break;
      case 'shade': {
        if (edit.stain.layers.some((id) => !bindings.has(id))) throw new Error('找不到选区图层');
        const key = edit.adjustment ? edit.adjustment + '/' + edit.stain.layers[0] : stroke++;
        if (edit.adjustment && edit.stain.shade === 1) tintLayers.delete(key);
        else tintLayers.set(key, edit.stain);
        break;
      }
      case 'motion':
        motion = edit.motion;
    }
  }
  checkGrips(bindings);
  for (const [id, binding] of bindings) {
    if (binding.breeze && !freeForBreeze(bindings, id))
      throw new Error('轻风需要独立的发片、飘带或裙摆，不能牵动已绑定的其他部件。');
    if (binding.flex) {
      if (binding.role !== 'fixed' || binding.grip || binding.follow)
        throw new Error('多点牵引的物件不能同时握持或跟随单层。');
      const drivers = new Set(binding.flex.map((p) => p.target));
      if (drivers.size < 2) throw new Error('请给柔性物件选择至少两个不同的牵引图层。');
      for (const target of drivers) {
        const b = bindings.get(target);
        if (!b || !canDrivePin(b))
          throw new Error('牵引点需要已有绑定的独立图层，不能连接到自身或另一件柔性物件。');
      }
      if ([...drivers].every((target) => bindings.get(target)?.role === 'stationary'))
        throw new Error('请至少选择一个能带动物件的活动部位。');
    }
    const cover = binding.coveredEye;
    if (
      cover &&
      (binding.role !== 'face' ||
        (cover.layer
          ? cover.profile !== undefined || cover.layer === id || !bindings.has(cover.layer)
          : !cover.profile))
    )
      throw new Error(coverMessage);
    if (
      binding.side !== undefined &&
      (!supportsSide(binding.role) || !['left', 'right'].includes(binding.side))
    )
      throw new Error(sideMessage);
    if (binding.cut && (binding.follow || !['arm', 'sleeve'].includes(binding.role)))
      throw new Error('只有独立绑定的手臂和衣袖能保持画面下缘平齐。');
    if (binding.follow && (!canFollow(binding.role) || !validFollow(bindings, id, binding.follow)))
      throw new Error('跟随目标不可用。请选择同一工程里的可动部件，避免跟随自身或形成循环。');
  }
  if (
    jaw.size &&
    (jaw.size !== 2 ||
      !['lips', 'mouth'].every((role) => [...jaw].some((id) => bindings.get(id)?.role === role)))
  )
    throw new Error('下颌绑定缺少相配的唇部或口腔。');
  return { bindings, motion, stains: [...tintLayers.values()], redraws, order, additions, jaw, paintBases };
}
export type Structure = ReturnType<typeof structure>;
export const unseparatedFace = '眼睛和嘴唇还没从脸部分开，暂时不能眨眼、注视或说话。';
export const center = (l: Box): Point => [l.x + l.w / 2, l.y + l.h / 2];
export function skeleton(page: Page, structure: Structure) {
  const { bindings } = structure;
  const group = (...rs: Role[]) => page.layers.filter((l) => rs.includes(bindings.get(l.id)!.role));
  const face = group('face').sort((a, b) => b.w * b.h - a.w * a.h)[0];
  const body = group('body').sort((a, b) => b.h - a.h)[0];
  const headX = face ? center(face)[0] : page.w / 2;
  const hipX = body ? center(body)[0] : page.w / 2;
  const eyes = group('eye', 'white');
  const whites = group('white');
  const cover = face && bindings.get(face.id)?.coveredEye;
  const missing = cover?.side === 'left' ? 1 : cover?.side === 'right' ? -1 : 0;
  // A turned face can put both eyes on the same half of the silhouette.
  // Use the space between distinct eyes for their lids and pupils too.
  // A single eye or two overlapping layers do not establish a pair.
  const pair = (whites.length === 2 ? whites : eyes).slice().sort((a, b) => a.x - b.x);
  const mid =
    cover && whites.length === 1
      ? (center(whites[0])[0] + cover.center[0]) / 2
      : pair.length === 2 && pair[0].x + pair[0].w <= pair[1].x
        ? (pair[0].x + pair[0].w + pair[1].x) / 2
        : headX;
  const ocular = new Set<Box>([...eyes, ...group('iris', 'light', 'lash', 'blink')]);
  // A leaning head can sit beyond both legs. Classify each leg against
  // the torso independently: two pieces need not be opposite limbs.
  const side = (layer: Layer, bounds: Box = layer) => {
    const selected = bindings.get(layer.id)!;
    if (selected.side) return selected.side === 'left' ? 1 : -1;
    if (selected.role === 'leg') return center(bounds)[0] >= hipX ? 1 : -1;
    return center(bounds)[0] >= (ocular.has(layer) ? mid : headX) ? 1 : -1;
  };
  const arms = group('sleeve', 'arm');
  const issues = [...page.warnings];
  if (group('face').length > 1 && group('face').some((l) => bindings.get(l.id)?.coveredEye))
    issues.push('请确认被遮住的眼睛只对应一张脸。');
  if (
    cover &&
    (eyes.length !== 1 ||
      whites.length !== 1 ||
      group('iris').length !== 1 ||
      group('blink').length !== 1 ||
      group('white', 'blink', 'iris', 'light', 'lash').some((l) => side(l) === missing))
  )
    issues.push('遮挡一只眼时，另一只眼须有独立眼白、虹膜和闭眼线。被挡侧不能混入眼部图层。');
  if (!face) issues.push('请标记脸部，确认转头中心');
  if (!body) issues.push('请标记躯干，确认肩部与腰部');
  const wholeFace = face && !cover && !ocular.size && !group('lips', 'mouth').length;
  if (wholeFace) issues.push(unseparatedFace);
  else if (!group('mouth').length || !group('lips').length) issues.push('需分开绘制闭唇和张口');
  const loose = group('fixed').filter((l) => unbound(bindings.get(l.id)!));
  if (loose.length) issues.push(loose.length + ' 个部件未绑定，请在图层中选择绑定部位');
  for (const dir of [-1, 1]) {
    if (wholeFace || dir === missing) continue;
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
    const sleeve =
      settings.role === 'arm'
        ? sleeves
            .filter((s) => !structure.additions.has(s.id) || page.layers.indexOf(s) < page.layers.indexOf(l))
            .find((s) => side(s, s.sourceBounds ?? s) === dir)
        : find(sleeves);
    const anchor = settings.role === 'arm' && sleeve?.sourceBounds ? sleeve.sourceBounds : sleeve;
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
  projectedFace?: Joint;
  sleeveSpring?: { base: Joint; weight: Float32Array };
  cheek?: (x: number, y: number, yaw: number) => number;
  held?: (pose: Pose) => Float32Array;
  gripReview?: GripReview;
  flexReview?: { separationPx: number; travelPx: number; issue?: string };
  breezeReview?: { travelPx: number; peakMs: number; issue?: string };
  hem?: { bottom: number; origin: Float32Array; step: number; min: number; max: number };
  seam?: Float32Array;
  eyelid?: Float32Array;
  pupil?: { start: number; travel: Float32Array };
  verticalReach?: Float32Array;
  eyeSurface?: {
    left: number;
    right: number;
    texel: number;
    travel: number;
    gain: number;
    lashY?: (x: number, gaze: number) => number;
  };
  lipLine?: Float32Array;
  jaw?: { rest: number[]; travel: number[] };
  mount?: { rest: Float32Array; frame: ReturnType<typeof surfaceFrame> };
};

type Surface = { layer: Layer; mesh: Mesh; joint: Joint };

// Find the attachment point on a drawable triangle. The artist's pivot
// takes precedence over the centre of the overlap between the two parts.
export function surfaceAnchor({ layer, mesh, joint }: Surface, point: Point) {
  const flat = poseMesh(mesh, layer, joint, neutral, 0);
  let best = Infinity;
  let chosen: number[] = [],
    weights: number[] = [];
  for (let k = 0; k < mesh.triangles.length && best > 0; k += 3) {
    const tri = mesh.triangles.slice(k, k + 3);
    const [a, b, c] = tri.map((v) => v * 2);
    const x = point[0] - flat[a],
      y = point[1] - flat[a + 1];
    const ux = flat[b] - flat[a],
      uy = flat[b + 1] - flat[a + 1];
    const vx = flat[c] - flat[a],
      vy = flat[c + 1] - flat[a + 1];
    const det = ux * vy - uy * vx;
    if (Math.abs(det) < 1e-6) continue;
    const u = (x * vy - y * vx) / det,
      v = (y * ux - x * uy) / det;
    if (u >= 0 && v >= 0 && u + v <= 1) {
      chosen = tri;
      weights = [1 - u - v, u, v];
      best = 0;
      break;
    }
    for (let edge = 0; edge < 3; edge++) {
      const next = (edge + 1) % 3;
      const i = tri[edge] * 2,
        j = tri[next] * 2;
      const dx = flat[j] - flat[i],
        dy = flat[j + 1] - flat[i + 1];
      const rx = point[0] - flat[i],
        ry = point[1] - flat[i + 1];
      const t = clamp((rx * dx + ry * dy) / (dx * dx + dy * dy));
      const distance = (rx - t * dx) ** 2 + (ry - t * dy) ** 2;
      if (distance >= best) continue;
      best = distance;
      chosen = tri;
      weights = [0, 0, 0];
      weights[edge] = 1 - t;
      weights[next] = t;
    }
  }
  if (!chosen.length) throw new Error('跟随参照没有可用的表面 · ' + layer.name);
  return { chosen, weights, flat, distanceSquared: best };
}

function surfaceFrame(part: Surface, point: Point) {
  const { layer, mesh, joint } = part;
  const { chosen, weights, flat } = surfaceAnchor(part, point);
  // Only sample those three vertices, with the target's own UVs and
  // shoulder weights. This includes authored bends, width and cloth lag.
  const select = (values: ArrayLike<number>) => chosen.flatMap((v) => [values[v * 2], values[v * 2 + 1]]);
  const triangle = { rest: select(mesh.rest), uv: select(mesh.uv), triangles: [0, 1, 2] };
  const driver = { ...joint, seam: joint.seam && Float32Array.from(chosen, (v) => joint.seam![v]) };
  const original = select(flat);
  const anchor = (xy: ArrayLike<number>, axis: number) =>
    weights[0] * xy[axis] + weights[1] * xy[axis + 2] + weights[2] * xy[axis + 4];
  const x = anchor(original, 0),
    y = anchor(original, 1);
  return (pose: Pose, correction: number) => {
    // A shared cut uses the reach of the entire edge, including vertices
    // outside the triangle carrying this attachment.
    const xy =
      joint.hem || joint.held
        ? select(poseMesh(mesh, layer, joint, pose, correction))
        : poseMesh(triangle, layer, driver, pose, correction);
    const px = anchor(xy, 0),
      py = anchor(xy, 1);
    // Best rigid rotation around the moving point. A fan should turn
    // with the hand without inheriting the elbow's stretch or shear.
    let dot = 0,
      cross = 0;
    for (let i = 0; i < 6; i += 2) {
      const u = original[i] - x,
        v = original[i + 1] - y;
      const a = xy[i] - px,
        b = xy[i + 1] - py;
      dot += u * a + v * b;
      cross += u * b - v * a;
    }
    const angle = Math.atan2(cross, dot);
    const c = Math.cos(angle),
      s = Math.sin(angle);
    return { c, s, dx: px - c * x + s * y, dy: py - s * x - c * y };
  };
}

export function mountAttachments(parts: Surface[], bindings: Map<string, Binding>) {
  const byId = new Map(parts.map((p) => [p.layer.id, p]));
  function mount(part: Surface) {
    const { layer, mesh, joint } = part;
    if (!joint.follow || joint.mount || joint.projectedFace) return;
    const parent = byId.get(joint.follow);
    if (!parent) throw new Error('跟随参照图层已不存在');
    mount(parent);
    const target = parent.layer.paintBase ?? parent.layer;
    const frame = layer.paintBase ?? layer;
    const left = Math.max(frame.x, target.x),
      right = Math.min(frame.x + frame.w, target.x + target.w);
    const top = Math.max(frame.y, target.y),
      bottom = Math.min(frame.y + frame.h, target.y + target.h);
    const point: Point = bindings.get(layer.id)?.pivot
      ? joint.pivot
      : right > left && bottom > top
        ? [(left + right) / 2, (top + bottom) / 2]
        : center(frame);
    // Once attached, a rigid part and all its accessories share one frame.
    joint.mount = {
      rest: poseMesh(mesh, layer, { ...joint, follow: undefined }, neutral, 0),
      frame: parent.joint.held
        ? surfaceFrame(parent, point)
        : (parent.joint.mount?.frame ?? surfaceFrame(parent, point)),
    };
  }
  for (const part of parts) mount(part);
}

// Cover occupied texels, retaining transparent gutters at the silhouette.
// Independent UVs allow the author to change the outline without stretching neighbours.
export function restU(u: number, v: number, breadth: number) {
  return u + (u - 0.5) * (breadth - 1) * ease((v - 0.08) / 0.8);
}
export function gridStep(width: number, height: number, breadth: number) {
  return Math.max(2, Math.ceil(Math.max(width, height) / (16 * breadth)));
}
export function triangulate(
  l: Box,
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  breadth = 1,
): Mesh {
  const points: Point[] = [];
  const seen = new Set<number>();
  const step = gridStep(width, height, breadth);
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
  const rest = points.flatMap(([u, v]) => [l.x + l.w * restU(u, v, breadth), l.y + l.h * v]);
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

export function gazeTravel({ white, iris, gain = 1 }: Joint) {
  if (!white || !iris) return 0;
  const travel = Math.max(0, white.w - iris.w) * 0.27;
  // Keep projection monotone: the derivative of 4u(1-u) reaches ±4.
  return Math.min(gain * Math.min(travel, white.w * 0.2), white.w * 0.24);
}

const skinDepth = 0.075,
  featureDepth = 0.095,
  curvature = 3.1,
  shear = 0.046;

// Constrain only the projection added on top of the moving face. Reserve
// gaze travel first, so the pupil, its reflection and both lids agree.
function eyeProjection(j: Joint, turn: number, gaze: number) {
  const support = j.eyeSurface;
  if (!support) return;
  const { left, right, texel, travel, gain: skin } = support;
  const gain = j.gain ?? 1;
  const extra = j.head.w * turn * (featureDepth * gain - skinDepth * skin);
  const span = Math.abs(extra) + j.head.w * turn * turn * shear * 0.5 * Math.abs(gain - skin);
  // Lower bound on horizontal scale across the curved cheek, from the
  // derivative of the same projection used for the head vertices.
  const scale = 1 - skin * Math.abs(turn) * (curvature * skinDepth + shear * Math.abs(turn));
  const marginLeft = Math.max(0, left - texel),
    marginRight = Math.max(0, right - texel);
  const freeLeft = Math.max(0, marginLeft - Math.max(0, -gaze) * travel) * scale;
  const freeRight = Math.max(0, marginRight - Math.max(0, gaze) * travel) * scale;
  const follow = span ? clamp(1 - (extra < 0 ? freeLeft : freeRight) / span) : 0;
  // A bilinear sample straddles half a texel. Move the whole eye together
  // only if its outer edge runs out of backing and the opposite edge has room.
  const guard = (push: number, room: number, opposite: number) =>
    Math.min(texel * 0.5, opposite) * clamp((push - room) / texel);
  const sweep = (margin: number) => Math.min(travel, Math.max(0, texel - margin));
  const inset =
    guard(-extra + sweep(marginLeft) * Math.max(0, -gaze), freeLeft, freeRight) -
    guard(extra + sweep(marginRight) * Math.max(0, gaze), freeRight, freeLeft);
  if (follow || inset) return { follow, inset, skin };
}

const closedStrokeStart = 0.68;

export function poseMesh(
  mesh: Mesh,
  layer: Box & { paintBase?: Box },
  j: Joint,
  pose: Pose,
  correction: number,
): Float32Array {
  // Apply only the free cloth after the existing arm, grip and hem solve.
  if (j.sleeveSpring && j.sleeveFollow && pose.timeMs) {
    const { base, weight } = j.sleeveSpring;
    const result = poseMesh(mesh, layer, base, pose, correction);
    const lag = turnLag(pose, j.swayDelayMs);
    const drift = lag * (pose.clothFlow ?? 1) * j.sleeveFollow * (j.gain ?? 1) * layer.h * 0.19;
    for (let i = 0; i < weight.length; i++) result[2 * i] += drift * weight[i];
    return result;
  }
  if (j.role === 'stationary') return new Float32Array(mesh.rest);
  if (j.projectedFace) return poseMesh(mesh, layer, j.projectedFace, pose, correction);
  // Consumers transform their result into render or inspection coordinates.
  // They must never mutate a shared grip solution for the same pose.
  if (j.held) return j.held(pose).slice();
  const result = new Float32Array(mesh.rest.length);
  if (j.follow) {
    if (!j.mount) throw new Error('请先载入跟随参照的网格');
    const { rest, frame } = j.mount;
    const { c, s, dx, dy } = frame(pose, correction);
    for (let i = 0; i < rest.length; i += 2) {
      result[i] = c * rest[i] - s * rest[i + 1] + dx;
      result[i + 1] = s * rest[i] + c * rest[i + 1] + dy;
    }
    return result;
  }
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
  const lag = swing(pose, j);
  const blink = clamp(pose.blink + (dir > 0 ? correction * pose.turn * pose.blink * (1 - pose.blink) : 0));
  const isEye = ['white', 'eye', 'iris', 'lash', 'light', 'blink'].includes(role);
  const surface = j.eyeSurface ? eyeProjection(j, pose.turn, pose.gaze * (1 - blink)) : undefined;
  const travel = isEye ? gazeTravel(j) : 0;
  const stroke = isEye ? ease((blink - closedStrokeStart) / (1 - closedStrokeStart)) : 0;
  // At the narrowest setting keep the last open shape before the
  // closed stroke appears. Only the blink curve can bring in that ink.
  const natural = j.closed ? (1 - blink) * (1 - ease((blink - 0.8) / 0.2)) : 1 - 0.91 * blink;
  const openScale = 1 - closedStrokeStart * (1 - (pose.openEyes ?? 1));
  const opening = natural * openScale;
  const lid = j.closed ? center(j.closed)[1] : eye ? eye.y + 0.66 * eye.h : 0;
  // Narrow around the pupil. Preserve its projected centre and the
  // authored tilt through a turn, including the handoff to the closed lid.
  const irisY = isEye && eye ? center(iris ?? eye)[1] : lid;
  const offsetY = (irisY - lid) * (natural - opening);
  // Once covered by the closed stroke, return the hidden surface to
  // zero height. A curved surface alone would leave nonzero triangles.
  // Correcting a single eye must not extend the authored closed interval.
  const follow = stroke * (1 - ease((Math.min(blink, pose.blink) - 0.95) / 0.05));
  const isHead = isEye || ['mouth', 'lips', 'hair', 'features', 'face'].includes(role);
  const tiltGain = surface ? gain + surface.follow * (surface.skin - gain) : gain;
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
      let reveal = 0;
      // Move the pupil inside a shared eye-space warp, fixing the canthi.
      if (white && iris && (role === 'white' || role === 'lash')) {
        if (pose.centerGaze && j.pupil && i >= j.pupil.start) {
          const k = i - j.pupil.start;
          x += j.pupil.travel[k] * pose.centerGaze;
          y += j.pupil.travel[k + 1] * pose.centerGaze;
        }
        if (j.verticalReach && (pose.gazeY || blink)) {
          const t = pose.centerGaze ?? 0;
          const reach = (1 - t) * j.verticalReach[i] + t * j.verticalReach[i + 1];
          const gazeY = pose.gazeY ?? 0;
          if (gazeY) y += gazeY * reach;
          // Let the lid pass over the iris and glints. Keep the centre
          // near its open pose, tapering to zero at the moving edges.
          // A sliding insert can meet a steep edge on a local turn.
          // Reserve its travel for both authored gaze and projection.
          const side = j.pupil ? Math.abs(pose.yaw ?? 0) + Math.abs(pose.gaze) : 0;
          const room = reach * opening * Math.max(0, 1 - Math.abs(gazeY) - side);
          if (j.closed && room > 0 && natural < 1) {
            const delta = (irisY - lid + (y - irisY) * openScale) * (1 - natural);
            reveal = delta * room / Math.hypot(delta, room);
          }
        }
        const u = clamp((x - white.x) / white.w);
        x += pose.gaze * travel * 4 * u * (1 - u);
      }
      const scale = role === 'blink' ? stroke : opening;
      y = lid + (y - lid) * scale;
      if (role !== 'blink') y += offsetY + reveal;
      aperture = role === 'blink' ? stroke : natural;
      if (role === 'blink' && stroke && opening) {
        // During overlap, both painted lines share the upper lash's path
        // and head tilt. A single-piece eye has only its aperture as a guide.
        const upper = j.eyeSurface?.lashY?.(x, pose.gaze);
        const overlap = ease((blink - closedStrokeStart) / 0.06);
        const amount = opening * overlap;
        y += offsetY * overlap;
        if (upper !== undefined) {
          y += (upper - lid) * amount;
          aperture += natural * overlap;
        } else {
          const u = clamp((x - eye.x) / eye.w);
          y -= 0.45 * eye.h * Math.sin(Math.PI * u) * amount;
        }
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
    // Speech replaces the opening with a single additive GLB shape.
    // Project the fold itself. Using the opened height here would bake
    // part of the jaw movement into the head turn even after speech closes it.
    let fold = y;
    if (j.jaw) {
      fold = j.jaw.rest[i / 2];
      y = fold + j.jaw.travel[i / 2] * pose.mouth;
    } else if (j.lipLine) {
      fold = j.lipLine[i / 2];
      y = fold + (y - fold) * mouthScale;
    } else if (role === 'mouth') {
      fold = j.mouth ? center(j.mouth)[1] : layer.y;
      y = fold + (y - fold) * mouthScale;
      aperture = mouthScale;
    } else if (role === 'lips') {
      fold = py;
      y = fold + (y - fold) * mouthScale;
      aperture = mouthScale;
      axis = px;
    }
    if (isHead) {
      if (pose.yaw && gain && j.cheek) x += j.cheek(x, fold, pose.yaw);
      const u = (x - headX) / head.w;
      const projection = Math.max(0, 1 - curvature * u * u);
      const depth = role === 'hair' ? 0.045 : role === 'face' || j.jaw ? skinDepth : featureDepth;
      const dx = head.w * pose.turn * gain * (depth * projection - shear * u * pose.turn);
      x += dx;
      if (surface) {
        const faceShift =
          head.w * pose.turn * surface.skin * (skinDepth * projection - shear * u * pose.turn);
        x += surface.inset + surface.follow * (faceShift - dx);
      }
      const tilt = u * aperture + ((axis - headX) / head.w) * (1 - aperture);
      y += head.h * pose.turn * tiltGain * tilt * 0.018;
      if (role === 'hair')
        x += lag * (pose.hairFlow ?? 1) * head.w * 0.19 * gain * ease((y - layer.y) / layer.h);
    }
    if (role !== 'fixed') {
      const upper = isHead || limb ? 1 : ease((j.waistY - y) / Math.max(j.waistY - j.shoulderY, 1));
      x += upper * shiftX;
      y += upper * shiftY;
      if (role === 'skirt')
        x += lag * (pose.clothFlow ?? 1) * head.w * 0.11 * gain * ease((y - layer.y) / layer.h);
    }
    if (role === 'sleeve') {
      const base = layer.paintBase;
      const v = base ? (mesh.rest[i + 1] - base.y) / base.h : mesh.uv[i + 1];
      x += dir * lag * (pose.clothFlow ?? 1) * gain * (base ?? layer).w * 0.095 * ease(v);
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
    // Shoulder expansion leads the rise of the chin. Use the same field
    // across the shirt, sleeves and neckline. Grips, attachments and a
    // pinned hem still solve against the posed surface, as in Listening.
    if (pose.breath || pose.rise) {
      const span = Math.max(1, Math.min(head.w, head.h, j.waistY - j.shoulderY));
      const throat = Math.max(j.shoulderY, head.y + head.h * 0.9);
      const below = Math.max(j.waistY, throat + span * 0.6);
      const up = ease((below - y) / (below - throat));
      const shoulder = ease((y - throat + span * 0.42) / (span * 0.42));
      const chest = up * shoulder * (pose.breath ?? 0);
      x += span * 0.012 * chest * Math.tanh((x - headX) / span);
      y -= span * (chest * 0.042 + (1 - shoulder) * (pose.rise ?? 0) * 0.026);
    }
    result[i] = x;
    result[i + 1] = y;
  }
  if (j.hem) {
    // The illustration ends here, not the arm. Slide along the cut until
    // the next surface would lose its overlap, leaving the hand free.
    // Use the neutral fitted sleeve (including the artist's width and
    // shoulder binding), not its unsewn rest coordinates.
    const { bottom, origin, step, min, max } = j.hem;
    let reach = step;
    for (let i = 0; i < origin.length; i += 2) {
      if (origin[i + 1] !== bottom) continue;
      const dx = result[i] - origin[i];
      reach = Math.max(reach, Math.abs(result[i + 1] - bottom), min - dx, dx - max);
    }
    // Spread the correction over at least two mesh rows, more on a large
    // swing. A single pinned row puts a sharp kink into the printed fabric.
    for (let i = 0; i < origin.length; i += 2) {
      const y = origin[i + 1];
      if (bottom - y >= 2 * reach) continue;
      const lock = 1 - ease((bottom - y) / (2 * reach));
      const dx = result[i] - origin[i];
      result[i] += lock * (Math.max(min, Math.min(max, dx)) - dx);
      result[i + 1] += lock * (y - result[i + 1]);
    }
  }
  return result;
}
