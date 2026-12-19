import { canvas } from './artwork';
import { flexContacts } from './flexible';
import { revise, type Active } from './project';
import {
  canDrivePin,
  gripFor,
  maxFlexPins,
  operations,
  restPose,
  type Binding,
  type FlexPin,
  type Layer,
  type Point,
} from './rig';
import { Stage, type Figure } from './stage';

export type ContactSite = FlexPin & { name: string; number: number };

export function canFlex(figure: Figure, id: string) {
  const binding = figure.structure.bindings.get(id);
  return (
    !!binding &&
    (binding.role === 'stationary' || binding.role === 'fixed') &&
    !binding.grip &&
    !gripFor(figure.structure, id)
  );
}

export function contactSites(figure: Figure, item: Layer): ContactSite[] {
  if (!canFlex(figure, item.id)) return [];
  const sites: ContactSite[] = [];
  for (const { layer, joint } of figure.parts) {
    if (
      layer.id === item.id ||
      joint.follow === item.id ||
      !canDrivePin(figure.structure.bindings.get(layer.id)!)
    )
      continue;
    for (const point of flexContacts(figure, item.id, layer.id))
      sites.push({ target: layer.id, point, name: layer.name, number: sites.length + 1 });
  }
  return sites;
}

export function releaseFlex(work: Active, id: string): Binding {
  const settings = work.figure.structure.bindings.get(id);
  if (!settings?.flex) throw new Error('这件物品没有设置牵引点。');
  let prior = work.original.structure.bindings.get(id);
  for (const op of operations(work.doc.past))
    if ((op.kind === 'bind' || op.kind === 'redraw') && op.layer === id && !op.settings.flex)
      prior = op.settings;
  const next = { ...settings };
  delete next.flex;
  next.role = prior?.role ?? 'fixed';
  if (prior?.follow) next.follow = prior.follow;
  return next;
}

export async function previewFlex(work: Active, item: Layer, pins: FlexPin[]) {
  if (!canFlex(work.figure, item.id)) throw new Error('请选择独立的配件或场景道具。');
  if (pins.length < 2 || pins.length > maxFlexPins)
    throw new Error('请选择 2 到 ' + maxFlexPins + ' 个牵引点。');
  const settings: Binding = {
    ...work.figure.structure.bindings.get(item.id)!,
    role: 'fixed',
    flex: pins.map(({ target, point }) => ({ target, point })),
  };
  delete settings.follow;
  const next = await revise(work, [{ kind: 'bind', layer: item.id, settings }]);
  const review = next.figure.parts.find((p) => p.layer.id === item.id)?.joint.flexReview;
  if (!review || review.issue) throw new Error(review?.issue ?? '未能保持牵引点，请检查图层和接触位置。');
  return { next, review };
}

// Both the editor and the assistant pick from the same opaque intersections.
// A number marks a possible contact, not a decision that it should be fixed.
export function contactMap(figure: Figure, item: Layer, sites: ContactSite[]) {
  const view = canvas(1, 1),
    stage = new Stage(view);
  const scale = 1000 / Math.max(figure.page.w, figure.page.h);
  const image = canvas(Math.round(figure.page.w * scale), Math.round(figure.page.h * scale));
  const g = image.getContext('2d')!;
  const marks: Point[] = [];
  try {
    stage.load(figure);
    stage.focus(item);
    stage.draw(restPose(figure.structure.motion));
    g.fillStyle = '#202630';
    g.fillRect(0, 0, image.width, image.height);
    g.drawImage(view, 0, 0, image.width, image.height);
    const base = g.getImageData(0, 0, image.width, image.height);
    const { x, y, span } = stage.view;
    const location = (p: Point): Point => [
      ((p[0] / figure.page.w - x) * image.width) / span,
      ((p[1] / figure.page.h - y) * image.height) / span,
    ];
    const dots = sites.map((s) => location(s.point));
    for (const [cx, cy] of dots) {
      let chosen: Point = [cx, cy];
      for (let r = 46; r <= Math.max(image.width, image.height); r += 46) {
        let found = false;
        for (let n = 0; n < 16; n++) {
          const a = (n * Math.PI) / 8 - Math.PI / 2;
          const u = cx + r * Math.cos(a),
            v = cy + r * Math.sin(a);
          if (u < 24 || v < 24 || u > image.width - 24 || v > image.height - 24) continue;
          if (
            marks.some(([x, y]) => Math.hypot(x - u, y - v) < 50) ||
            dots.some(([x, y]) => Math.hypot(x - u, y - v) < 30)
          )
            continue;
          chosen = [u, v];
          found = true;
          break;
        }
        if (found) break;
      }
      marks.push(chosen);
    }
    const draw = (selected: ReadonlySet<number>) => {
      g.putImageData(base, 0, 0);
      g.font = 'bold 23px system-ui';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (const [i, [u, v]] of marks.entries()) {
        const [cx, cy] = dots[i],
          active = selected.has(sites[i].number);
        const color = active ? '#93f8d7' : '#f9f6ee';
        g.beginPath();
        g.moveTo(cx, cy);
        g.lineTo(u, v);
        g.strokeStyle = '#132030';
        g.lineWidth = 6;
        g.stroke();
        g.strokeStyle = color;
        g.lineWidth = 3;
        g.stroke();
        for (const [x, y, r] of [
          [cx, cy, 6],
          [u, v, 21],
        ]) {
          g.beginPath();
          g.arc(x, y, r, 0, Math.PI * 2);
          g.fillStyle = color;
          g.fill();
          g.strokeStyle = '#132030';
          g.stroke();
        }
        g.fillStyle = '#132030';
        g.fillText(String(sites[i].number), u, v + 1);
      }
    };
    draw(new Set());
    return { image, marks, dots, draw };
  } finally {
    stage.dispose();
  }
}
