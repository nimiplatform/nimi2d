import { z } from 'zod';
import {
  motion,
  defaultBlinkCloseMs,
  defaultBlinkOpenMs,
  maxSwayDelayMs,
  supportsSway,
  type Motion,
  type Structure,
} from '../rig';

export const motionDefaults = {
  yaw: 0,
  centerGaze: 0,
  gazeY: 0,
  openEyes: 1,
  hairFlow: 1,
  clothFlow: 1,
  leftInward: 0,
  rightInward: 0,
  blinkCloseMs: defaultBlinkCloseMs,
  blinkOpenMs: defaultBlinkOpenMs,
  singleOpening: false,
  preserveLipShape: false,
  reduceLipOverlap: false,
  breath: 0,
  idleBlink: false,
} satisfies Partial<Motion>;
export function motionValues(m: Motion) {
  return { ...motionDefaults, ...m };
}

const curves = {
  转头: ['turn', 'yaw'],
  注视: ['gaze', 'centerGaze', 'gazeY'],
  眨眼: ['blink', 'blinkMs', 'blinkCloseMs', 'blinkOpenMs', 'closedAtRest', 'leftCorrection'],
  睁眼: ['openEyes'],
  发梢: ['hairFlow', 'drag'],
  衣摆: ['clothFlow', 'drag'],
  衣袖: ['clothFlow', 'drag'],
  摆臂: ['arm', 'leftInward', 'rightInward'],
  张口: ['mouth', 'singleOpening', 'preserveLipShape', 'reduceLipOverlap'],
  待机: ['breath', 'idleBlink', 'closedAtRest', 'openEyes'],
  呼吸: ['breath'],
} as const satisfies Record<string, readonly (keyof Motion)[]>;
type Curve = keyof typeof curves;

export class LockedCurve extends Error {}

// Recognise only standalone, absolute settings. Never take a nearby duration
// (the whole blink, an extra delay or another action) for the closed hold.
function requirements(intent: string) {
  const locks = new Set<Curve>();
  const holds = new Set<number>();
  const review = new Set<string>();
  for (const clause of intent.normalize('NFKC').split(/[,;。!?、\n]|\.(?!\d)/)) {
    const text = clause.replace(/\s+/g, '').toLowerCase();
    if (!text) continue;
    const lock = /^请?锁定(转头|注视|眨眼|睁眼|发梢|衣摆|衣袖|摆臂|张口|待机|呼吸)(?:曲线|轨道)$/.exec(text);
    if (lock) {
      locks.add(lock[1] as Curve);
      continue;
    }
    const time = /^([^\d]+?)(\d+(?:\.\d+)?)(ms|毫秒|s|秒|milliseconds?|seconds?)$/.exec(text);
    const label = time?.[1].replace(/^请|[:为]$/g, '');
    if (
      time &&
      label &&
      (/^(?:眨眼(?:时)?闭合|双眼(?:完全)?闭合|闭眼(?:完全)?)(?:后)?(?:保持|停顿|停留|持续)?$/.test(label) ||
        label === '眨眼停顿' ||
        (label === '完全闭合后保持' && /眨|闭眼/.test(intent)) ||
        /^(?:hold|keep)(?:the)?eyes(?:fully)?closed(?:for)?$/.test(label))
    ) {
      const ms = Number(time[2]) * (/^(?:s|秒)/.test(time[3]) ? 1000 : 1);
      if (motion.shape.blinkMs.safeParse(ms).success) holds.add(ms);
      else review.add('闭眼停顿只支持 40 至 420 个整毫秒，请核对时长。');
      continue;
    }
    if (
      /锁定|锁住|\block(?:ed)?\b|(?:曲线|轨道).*(?:不变|不动)|(?:不要|禁止|不得)改.*(?:曲线|轨道)/i.test(
        clause,
      )
    )
      review.add('有锁定要求尚未能核实，请核对原稿和候选。');
    if (
      /[\d零〇一二两三四五六七八九十百千半](?:ms|毫秒|秒|分钟|度|帧|像素|倍|%|px|s\b|seconds?|milliseconds?|degrees?)|\d次|(?:眨眼|闭眼|转头|摆臂|张口|注视)[:=]?\d/i.test(
        text,
      )
    )
      review.add('有数值要求尚未能核实，请对照制作要求检查。');
  }
  if (holds.size > 1) review.add('指定了多个闭眼停顿时长，请确认要保留的时长。');
  return { locks, hold: holds.size === 1 ? [...holds][0] : undefined, review: [...review] };
}

// Only the artist can set constraints. A possible timing mentioned by
// the assistant in a question is not an instruction.
export function authorIntent(intent: string, prior?: readonly { request: string }[]) {
  return prior?.length ? [...prior.map((turn) => turn.request), intent].join('\n') : intent;
}

export function requirementSummary(intent: string) {
  const { locks, hold, review } = requirements(intent);
  return [
    ...(hold === undefined ? [] : ['检查完全闭眼保持 ' + hold + ' 毫秒。']),
    ...[...locks].map((name) => name + '曲线已指定锁定。没有原曲线时需手动核对。'),
    ...review,
  ];
}

// Capture each layer's timing and turn response only for locked curves.
export const lockedMotion = motion.safeExtend({
  sway: z
    .record(
      z.string().regex(/^p\d+$/),
      z.tuple([
        z.enum(['hair', 'sleeve', 'skirt']),
        z.int().min(0).max(maxSwayDelayMs),
        z.number().positive().max(1).optional(),
      ]),
    )
    .optional(),
});
type LockedMotion = z.infer<typeof lockedMotion>;

export function lockSnapshot(
  intent: string,
  take?: Pick<Structure, 'motion' | 'bindings'>,
): LockedMotion | undefined {
  const { locks } = requirements(intent);
  if (!take || !locks.size) return;
  if (!locks.has('发梢') && !locks.has('衣摆') && !locks.has('衣袖')) return take.motion;
  const sway: NonNullable<LockedMotion['sway']> = {};
  for (const [id, binding] of take.bindings) {
    if (!supportsSway(binding)) continue;
    const { role } = binding;
    if (!locks.has(role === 'hair' ? '发梢' : '衣摆') && !(role === 'sleeve' && locks.has('衣袖'))) continue;
    sway[id] = [role, binding.swayDelayMs ?? 0];
    if (binding.sleeveFollow) sway[id][2] = binding.sleeveFollow;
  }
  return { ...take.motion, sway };
}

export function changedLock(intent: string, baseline?: LockedMotion, motion?: LockedMotion) {
  for (const name of requirements(intent).locks) {
    if (!baseline || !motion) return name + '曲线缺少可对照的原始设置，请手动核对。';
    const a = motionValues(baseline),
      b = motionValues(motion);
    if (curves[name].some((key) => a[key] !== b[key])) return name + '曲线已锁定，请保留原有设置。';
    if (name !== '发梢' && name !== '衣摆' && name !== '衣袖') continue;
    if (!baseline.sway || !motion.sway) return name + '曲线缺少图层时序记录，请手动核对。';
    for (const id of new Set([...Object.keys(baseline.sway), ...Object.keys(motion.sway)])) {
      const before = baseline.sway[id],
        after = motion.sway[id];
      const curve = (before ?? after)[0] === 'hair' ? '发梢' : '衣摆';
      if (name === '衣袖' ? before?.[0] !== 'sleeve' && after?.[0] !== 'sleeve' : name !== curve) continue;
      if (before?.[0] !== after?.[0] || before?.[1] !== after?.[1])
        return name + '曲线已锁定，请保留原有的摆动时序。';
      if (before?.[2] !== after?.[2]) return name + '曲线已锁定，请保留原有的袖料跟随。';
    }
  }
}

export function readyIssues(
  intent: string,
  baseline: LockedMotion | undefined,
  candidate?: { motion?: LockedMotion; paintedEyes?: true; movedOutline?: true; blinkHoldMs?: number },
) {
  const { hold, review } = requirements(intent);
  const lock = changedLock(intent, baseline, candidate?.motion);
  if (lock) review.push(lock);
  if (candidate?.paintedEyes) review.push('睁眼时的目光由助手补画，请核对眼形和瞳色。');
  if (candidate?.movedOutline) review.push('请确认原画中的轮廓是否应该跟着前景移动。');
  if (hold !== undefined && candidate?.blinkHoldMs !== hold) {
    const actual = candidate?.blinkHoldMs;
    review.push(
      '要求完全闭眼保持 ' +
        hold +
        ' 毫秒，' +
        (actual === undefined ? '交付动画中尚未核实这段停顿。' : '交付动画中为 ' + actual + ' 毫秒。'),
    );
  }
  return review;
}
