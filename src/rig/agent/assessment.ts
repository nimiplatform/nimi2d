import { sourceReview, type Active } from '../project';
import { hasBackdrop } from '../backdrop';
import { exportGLB } from '../stage';
import { compareReference, reviewFigure, type ExposedArea } from '../visibility';
import { armResponse } from './frames';
import { deliveryPlayback } from './playback';

export interface TakeChecks {
  blockers: string[];
  observations: string[];
}

// @nimi-authority: rule.studio.artwork-integrity
export function takeChecks(
  work: Active,
  source: HTMLCanvasElement,
  fitted: boolean,
  exposed?: ExposedArea[],
): TakeChecks {
  const { figure } = work;
  const blockers = [...figure.issues];
  if (!fitted) blockers.push('分层稿尚未对齐原画，当前仅保留分层候选。');
  if (figure.missedMasks.size) blockers.push('调色没有命中目标，请检查材质。');
  const observations = [
    ...sourceReview(work),
    ...reviewFigure(figure, exposed),
    ...compareReference(figure, source, { scene: fitted && hasBackdrop(work) }),
  ];
  const arms = armResponse(figure);
  if (arms.left === 0) observations.push('左臂内收没有带动网格，请结合遮挡和姿势核对。');
  if (arms.right === 0) observations.push('右臂内收没有带动网格，请结合遮挡和姿势核对。');
  return { blockers: [...new Set(blockers)], observations: [...new Set(observations)] };
}

// Use the archive revision the author can reopen. A live preview in the
// editor cannot establish whether the exported animation plays.
export async function tryDelivery(work: Active, checks: TakeChecks, reference?: HTMLCanvasElement) {
  if (checks.blockers.length) return;
  try {
    const bytes = new Uint8Array(await exportGLB(work.figure));
    return { ...(await deliveryPlayback(work.figure, bytes, reference)), bytes };
  } catch (error) {
    checks.blockers.push('独立动画未能通过播放检查。' + (error instanceof Error ? error.message : ''));
    return;
  }
}
