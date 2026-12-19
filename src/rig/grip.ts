import { pixels } from './artwork';
import { folded } from './crop';
import type { Active } from './project';
import {
  type Binding,
  type GripAnchor,
  type Point,
  type Pose,
  type Structure,
  checkGrips,
  duration,
  followTargets,
  gripCount,
  mountAttachments,
  neutral,
  operations,
  poseMesh,
  sample,
  surfaceAnchor,
} from './rig';
import { rasterize } from './seam';
import type { Figure } from './stage';

type Part = Figure['parts'][number];
export type GripPair = Pick<GripAnchor, 'hand' | 'cuff'>;
export type GripReview = {
  correctionPx: number;
  separationPx: number;
  travel: { hand: string; before: number; after: number }[];
  issue?: string;
};

const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const vertices = (p: Part, pose: Pose) => poseMesh(p.mesh, p.layer, p.joint, pose, 0);
function find(parts: Part[], id: string) {
  const p = parts.find((p) => p.layer.id === id);
  if (!p) throw new Error('找不到持物图层，请重新选择。');
  return p;
}

// Only painted, shared texels provide contact evidence. The centroid may
// fall outside an open handle, so snap to the nearest actual overlap.
function contacts(parts: Part[], w: number, h: number) {
  const front = new Uint8Array(w * h);
  for (const [i, p] of parts.entries()) {
    const surface = { mesh: p.mesh, xy: vertices(p, neutral), image: pixels(p.map) };
    rasterize(
      surface,
      { x: 0, y: 0, w, h },
      w,
      h,
      (q) => {
        front[q] = i + 1;
      },
      128,
    );
  }
  return (a: Part, b: Part, saved?: Point): Point => {
    const error = () =>
      new Error('「' + a.layer.name + '」和「' + b.layer.name + '」在接触处没有实色搭接，请检查图层和轮廓。');
    // Two coincident textures behind a third surface do not establish
    // that the chosen body parts meet in the actual composition.
    const u = parts.findIndex((p) => p.layer.id === a.layer.id) + 1;
    const v = parts.findIndex((p) => p.layer.id === b.layer.id) + 1;
    const lower = Math.min(u, v),
      upper = Math.max(u, v);
    const adjacent = front.some(
      (id, i) =>
        id === upper &&
        ((i % w > 0 && front[i - 1] === lower) ||
          (i % w < w - 1 && front[i + 1] === lower) ||
          front[i - w] === lower ||
          front[i + w] === lower),
    );
    if (!adjacent) throw error();
    const masks = [a, b].map((p) => ({ mesh: p.mesh, xy: vertices(p, neutral), image: pixels(p.map) }));
    const x = saved ? Math.floor(saved[0]) : 0,
      y = saved ? Math.floor(saved[1]) : 0;
    if (x >= w || y >= h) throw new Error('接触点超出了原画，请重新选择。');
    const area = saved ? { x: x - 1, y: y - 1, w: 3, h: 3 } : { x, y, w, h };
    const ink = new Uint8Array(area.w * area.h);
    let sx = 0,
      sy = 0,
      n = 0;
    for (const [index, p] of masks.entries()) {
      rasterize(
        p,
        area,
        area.w,
        area.h,
        (i) => {
          if (!index) ink[i] = 1;
          else if (
            ink[i] === 1 &&
            front[(area.y + Math.floor(i / area.w)) * w + area.x + (i % area.w)] === upper
          ) {
            ink[i] = 2;
            sx += i % area.w;
            sy += Math.floor(i / area.w);
            n++;
          }
        },
        255,
      );
    }
    if (!n) throw error();
    if (saved) {
      if (saved[0] !== x + 0.5 || saved[1] !== y + 0.5 || [1, 3, 4, 5, 7].some((i) => ink[i] !== 2))
        throw error();
      return saved;
    }
    let best = Infinity,
      pos: Point | undefined;
    for (let i = 0; i < ink.length; i++) {
      if (ink[i] !== 2) continue;
      const u = i % w,
        v = Math.floor(i / w);
      if (!u || u === w - 1 || ink[i - 1] !== 2 || ink[i + 1] !== 2 || ink[i - w] !== 2 || ink[i + w] !== 2)
        continue;
      const d = (u - sx / n) ** 2 + (v - sy / n) ** 2;
      if (d < best) {
        best = d;
        pos = [u + 0.5, v + 0.5];
      }
    }
    if (!pos) throw error();
    return pos;
  };
}

export function gripBinding(figure: Figure, itemId: string, pairs: readonly GripPair[]): Binding {
  const {
    parts,
    page: { w, h },
    structure: { bindings },
  } = figure;
  const item = find(parts, itemId);
  const settings = { ...bindings.get(itemId)! };
  if (!pairs.length || pairs.length !== gripCount(settings.role))
    throw new Error('静止支撑请选择一只手和相连的袖口，双手持物请选择两组。');
  const contact = contacts(parts, w, h);
  const bind = ({ hand, cuff }: GripPair): GripAnchor => {
    const p = find(parts, hand);
    return { hand, cuff, contact: contact(p, item), wrist: contact(p, find(parts, cuff)) };
  };
  delete settings.follow;
  settings.grip = pairs.map(bind);
  checkGrips(new Map(bindings).set(itemId, settings));
  return settings;
}

export function releaseGrip(work: Active, itemId: string): Binding {
  const structure = work.figure.structure;
  const binding = structure.bindings.get(itemId);
  if (!binding?.grip) throw new Error('请先选择已绑定握持或支撑的道具。');
  const settings = { ...binding };
  delete settings.grip;
  let old = work.original.structure.bindings.get(itemId);
  for (const op of operations(work.doc.past)) {
    if ((op.kind === 'bind' || op.kind === 'redraw') && op.layer === itemId && !op.settings.grip)
      old = op.settings;
  }
  if (settings.role === 'fixed' && old?.follow) {
    const bindings = new Map(structure.bindings).set(itemId, settings);
    if (!followTargets({ ...structure, bindings }, itemId).includes(old.follow))
      throw new Error('原跟随图层已不可用，请先恢复原绑定或改为独立图层。');
    settings.follow = old.follow;
  }
  return settings;
}

export function gripReview(figure: Figure, itemId: string): GripReview | undefined {
  return figure.parts.find((p) => p.layer.id === itemId)?.joint.gripReview;
}

function anchor(part: Part, point: Point) {
  const { chosen, weights, flat, distanceSquared } = surfaceAnchor(part, point);
  if (distanceSquared > 0) throw new Error('接触点已经离开网格，请重新选择。');
  function at(xy: Float32Array): Point {
    const sum = (k: number) => chosen.reduce((s, v, i) => s + xy[v * 2 + k] * weights[i], 0);
    return [sum(0), sum(1)];
  }
  return { at, flat, chosen };
}

// Fit the grip points and wrists using translation and rotation only.
function fit(rest: Point[], posed: Point[]) {
  const mean = (points: Point[]): Point =>
    [0, 1].map((k) => points.reduce((n, p) => n + p[k], 0) / points.length) as Point;
  const a = mean(rest),
    b = mean(posed);
  let dot = 0,
    cross = 0;
  for (const [i, p] of rest.entries()) {
    const u = p[0] - a[0],
      v = p[1] - a[1],
      x = posed[i][0] - b[0],
      y = posed[i][1] - b[1];
    dot += u * x + v * y;
    cross += u * y - v * x;
  }
  return rigid(a, b, dot, cross);
}

// A resting forearm can meet the support very close to its cuff.
// Fit the rotation about the planted contact to both driven surfaces.
// A short wrist lever alone can swing the fingers across the whole hand.
function supportFit(
  touch: Point,
  palm: Part,
  arm: Part,
  flatHand: Float32Array,
  flatArm: Float32Array,
  blend: Float32Array,
) {
  function weights(part: Part, xy: Float32Array, alpha?: Float32Array) {
    const mass = new Float64Array(xy.length / 2);
    const tri = part.mesh.triangles;
    for (let i = 0; i < tri.length; i += 3) {
      const a = tri[i] * 2,
        b = tri[i + 1] * 2,
        c = tri[i + 2] * 2;
      const area = Math.abs(
        (xy[b] - xy[a]) * (xy[c + 1] - xy[a + 1]) - (xy[c] - xy[a]) * (xy[b + 1] - xy[a + 1]),
      );
      for (let j = i; j < i + 3; j++) mass[tri[j]] += area;
    }
    // A blended vertex moves by alpha times the rigid correction.
    if (alpha) for (let i = 0; i < mass.length; ++i) mass[i] *= alpha[i] ** 2;
    return mass;
  }
  const handMass = weights(palm, flatHand),
    armMass = weights(arm, flatArm, blend);
  return ({ hand, cuff }: { hand: Float32Array; cuff: Float32Array }) => {
    let dot = 0,
      cross = 0;
    function add(rest: Float32Array, posed: Float32Array, mass: Float64Array) {
      for (let i = 0; i < rest.length; i += 2) {
        const u = rest[i] - touch[0],
          v = rest[i + 1] - touch[1];
        const x = posed[i] - touch[0],
          y = posed[i + 1] - touch[1];
        dot += mass[i / 2] * (u * x + v * y);
        cross += mass[i / 2] * (u * y - v * x);
      }
    }
    add(flatHand, hand, handMass);
    add(flatArm, cuff, armMass);
    return rigid(touch, touch, dot, cross);
  };
}

function rigid(a: Point, b: Point, dot: number, cross: number) {
  const norm = Math.hypot(dot, cross);
  if (norm < 1e-8) throw new Error('无法确定握持方向，请核对接触点和手臂动作。');
  const c = dot / norm,
    s = cross / norm;
  return (xy: Float32Array, driven?: Float32Array, weight?: Float32Array) => {
    const result = new Float32Array(xy.length);
    for (let i = 0; i < xy.length; i += 2) {
      const u = xy[i] - a[0],
        v = xy[i + 1] - a[1];
      const alpha = weight?.[i / 2] ?? 1;
      result[i] = alpha * (c * u - s * v + b[0]) + (1 - alpha) * (driven?.[i] ?? 0);
      result[i + 1] = alpha * (s * u + c * v + b[1]) + (1 - alpha) * (driven?.[i + 1] ?? 0);
    }
    return result;
  };
}

function blend(part: Part, wrist: Point, site: ReturnType<typeof anchor>) {
  const [x, y] = part.joint.pivot;
  const projection = (i: number) =>
    (site.flat[i * 2] - x) * (wrist[0] - x) + (site.flat[i * 2 + 1] - y) * (wrist[1] - y);
  const end = Math.min(...site.chosen.map(projection));
  // The driven sleeve already includes the seam. Keep the three wrist
  // vertices together and fade soft seam resistance back in outside their
  // triangle. A fully sewn vertex and a cropped hem stay constrained.
  const radiusAt = (i: number) => Math.hypot(site.flat[i * 2] - wrist[0], site.flat[i * 2 + 1] - wrist[1]);
  const radius = Math.max(...site.chosen.map(radiusAt));
  const bottom = part.joint.hem?.bottom;
  const wristEdge = Math.max(...site.chosen.map((i) => site.flat[2 * i + 1]));
  if (end <= 0 || (bottom !== undefined && wristEdge >= bottom))
    throw new Error('腕点与支点或画面下缘相冲突，请调整绑定。');
  const smooth = (value: number) => {
    const u = Math.max(0, Math.min(1, value));
    return u * u * (3 - 2 * u);
  };
  return Float32Array.from({ length: site.flat.length / 2 }, (_, i) => {
    const hem = bottom === undefined ? 1 : smooth((bottom - site.flat[2 * i + 1]) / (bottom - wristEdge));
    const seam = (part.joint.seam?.[i] ?? 0) * (part.joint.attachment ?? 1);
    const resistance = seam >= 1 ? 1 : seam * smooth(radiusAt(i) / radius - 1);
    return smooth(projection(i) / end) * hem * (1 - resistance);
  });
}

function mount(
  parts: Part[],
  item: Part,
  structure: Structure,
  report: GripReview,
  w: number,
  h: number,
  times: number[],
) {
  const grip = item.joint.grip!;
  const support = item.joint.role === 'stationary';
  if (!support && distance(grip[0].contact, grip[1].contact) < 1) throw new Error('两处握持点不能重合。');
  // Independent snapshots keep the authored controls (including an existing
  // hand-to-sleeve follow) upstream of the solve, never in a feedback loop.
  const drivers = grip
    .flatMap((p) => [p.hand, p.cuff])
    .map((id) => {
      const p = find(parts, id);
      return { ...p, joint: { ...p.joint, mount: undefined } };
    });
  mountAttachments(drivers, structure.bindings);
  const contact = contacts(parts, w, h);
  const sides = grip.map(({ hand, cuff, contact: touch, wrist }) => {
    const palm = find(drivers, hand),
      arm = find(drivers, cuff);
    contact(palm, item, touch);
    contact(palm, arm, wrist);
    if (distance(touch, wrist) < 1) throw new Error('接触点与腕点重合，请检查所选图层。');
    const hold = anchor(palm, touch),
      end = anchor(arm, wrist);
    return {
      palm,
      arm,
      hold,
      end,
      wrist: anchor(palm, wrist),
      prop: anchor(item, touch),
      weight: blend(arm, wrist, end),
    };
  });
  const rest = grip.flatMap((p) => [p.contact, p.wrist]);
  const first = sides[0];
  const planted = support
    ? supportFit(rest[0], first.palm, first.arm, first.hold.flat, first.end.flat, first.weight)
    : undefined;
  const cache = new WeakMap<Pose, Map<string, Float32Array>>();
  const delayedCuff = sides.some(({ arm }) => arm.joint.swayDelayMs);
  const solve = (pose: Pose, review = false) => {
    const prior = cache.get(pose);
    if (prior) return prior;
    const out = new Map<string, Float32Array>();
    // Solve the wrist and held item on the original motion. A fabric
    // edit reaches only the free cloth outside the wrist constraint.
    const gripPose =
      !delayedCuff && (pose.clothFlow ?? 1) === 1 ? pose : { ...pose, clothFlow: 1, swingDrive: undefined };
    const driven = sides.map(({ palm, arm }) => ({
      hand: vertices(palm, gripPose),
      cuff: vertices(arm, gripPose),
    }));
    const wants = sides.flatMap(({ hold, end }, i) => [hold.at(driven[i].hand), end.at(driven[i].cuff)]);
    const transform = planted ? planted(driven[0]) : fit(rest, wants);
    const prop = support ? sides[0].prop.flat : transform(sides[0].prop.flat);
    out.set(item.layer.id, prop);
    for (const [i, s] of sides.entries()) {
      const fabric = gripPose !== pose && s.arm.joint.role === 'sleeve' ? vertices(s.arm, pose) : driven[i].cuff;
      const hand = transform(s.hold.flat),
        cuff = transform(s.end.flat, fabric, s.weight);
      out.set(s.palm.layer.id, hand);
      out.set(s.arm.layer.id, cuff);
      if (review) {
        if (folded(s.arm.mesh, cuff))
          throw new Error('「' + s.arm.layer.name + '」在动作中翻折，请减小内收或调整腕部支点。');
        const t = report.travel[i],
          g = s.hold.at(hand),
          v = s.end.at(cuff);
        t.before = Math.max(t.before, distance(grip[i].contact, wants[2 * i]));
        t.after = Math.max(t.after, distance(grip[i].contact, g));
        // The wrist can itself have slipped away from the cuff. Measuring
        // the final contact centre alone would hide that correction.
        for (const [actual, original] of [
          [hand, driven[i].hand],
          [cuff, fabric],
        ]) {
          for (let v = 0; v < actual.length; v += 2) {
            report.correctionPx = Math.max(
              report.correctionPx,
              Math.hypot(actual[v] - original[v], actual[v + 1] - original[v + 1]),
            );
          }
        }
        report.separationPx = Math.max(
          report.separationPx,
          distance(g, s.prop.at(prop)),
          distance(v, s.wrist.at(hand)),
        );
      }
    }
    if (!review) cache.set(pose, out);
    return out;
  };
  // The rotating wrist can briefly fold a sleeve between spring samples.
  // Validate each scrub position before a stationary constraint is mounted.
  if (support) {
    for (let t = 0; t <= duration; t++) solve(sample(structure.motion, t), true);
  } else {
    for (const t of times) solve(sample(structure.motion, t), true);
  }
  if (report.separationPx > 0.01) throw new Error('手部与道具或袖口无法贴合，请检查接触点。');
  for (const p of support ? drivers : [item, ...drivers]) {
    const id = p.layer.id;
    find(parts, id).joint.held = (pose) => solve(pose).get(id)!;
  }
}

export function mountGrips(figure: Pick<Figure, 'parts' | 'page' | 'structure' | 'issues'>, times: number[]) {
  const { parts, page, structure, issues } = figure;
  for (const item of parts) {
    const grip = item.joint.grip;
    if (!grip) continue;
    const report: GripReview = {
      correctionPx: 0,
      separationPx: 0,
      travel: grip.map(({ hand }) => ({ hand, before: 0, after: 0 })),
    };
    item.joint.gripReview = report;
    try {
      mount(parts, item, structure, report, page.w, page.h, times);
    } catch (e) {
      report.issue = e instanceof Error ? e.message : '无法保持接触，请检查手部位置。';
      issues.push('「' + item.layer.name + '」' + report.issue);
    }
  }
  // Attached fingers and ornaments must see the solved hand, including
  // items previously following an already attached hand.
  for (const p of parts) if (p.joint.follow) delete p.joint.mount;
  mountAttachments(parts, structure.bindings);
}
