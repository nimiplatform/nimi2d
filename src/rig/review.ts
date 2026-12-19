import { canvas } from './artwork';
import { motionBounds } from './agent/frames';
import { blinkReviewTime, openingMs, sample, type Role } from './rig';
import type { Figure, Stage } from './stage';

// Render from the composed stage. Isolating an eye or a hand would hide
// the glasses, cuff or foreground object the artist needs to check.
export function reviewMoments(
  row: HTMLElement,
  stage: Stage,
  surface: HTMLCanvasElement,
  figure: Figure,
  visit: (time: number, focus: 'face' | 'chest') => void,
) {
  row.replaceChildren();
  const { motion } = figure.structure;
  function moment(label: string, time: number, roles: Role[], focus: 'face' | 'chest') {
    const layers = new Set(figure.parts.filter((p) => roles.includes(p.joint.role)).map((p) => p.layer.id));
    if (!layers.size) return;
    const pose = sample(motion, time);
    stage.focus(focus);
    stage.draw(pose);
    const crop = motionBounds(figure, [pose], stage.view, false, layers);
    const preview = canvas(210, 144);
    const scale =
      0.78 * Math.min(preview.width / (surface.width * crop.w), preview.height / (surface.height * crop.h));
    const w = surface.width * scale,
      h = surface.height * scale;
    preview
      .getContext('2d')!
      .drawImage(
        surface,
        preview.width / 2 - w * (crop.x + crop.w / 2),
        preview.height / 2 - h * (crop.y + crop.h / 2),
        w,
        h,
      );
    const button = document.createElement('button');
    button.type = 'button';
    button.append(preview, label);
    button.title = label + ' · ' + time + ' 毫秒';
    button.onclick = () => visit(time, focus);
    row.append(button);
  }
  if (motion.closedAtRest) moment('睁眼', openingMs, ['white'], 'face');
  else if (motion.blink) moment('眨眼', blinkReviewTime(motion, 'blink'), ['blink', 'white'], 'face');
  if (motion.mouth) moment('口型', 775, ['lips', 'mouth'], 'face');
  moment('肩袖', 1460, ['arm', 'sleeve'], 'chest');
}
