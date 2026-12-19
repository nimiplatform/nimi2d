import { pixels } from './artwork';
import { folded } from './crop';
import { flood, spread } from './flexible';
import {
  freeForBreeze,
  neutral,
  poseMesh,
  sample,
  surfaceAnchor,
  type Breeze,
  type Point,
  type Pose,
} from './rig';
import { rasterize } from './seam';
import type { Figure } from './stage';

type Drawing = Pick<Figure, 'parts' | 'structure'>;
type Part = Figure['parts'][number];
export type BreezeSite = Pick<Breeze, 'root' | 'tip'> & { reachPx: number };

export function canBreeze(figure: Drawing, itemId: string) {
  return freeForBreeze(figure.structure.bindings, itemId);
}

function supports(item: Part, other: Part) {
  if (item === other || other.joint.breeze) return false;
  const role = other.joint.role;
  if (item.joint.role === 'hair') return role === 'face';
  return role === 'body' || role === 'collar' || (item.joint.role === 'collar' && role === 'face');
}

const posed = (p: Part, pose: Pose) => poseMesh(p.mesh, p.layer, p.joint, pose, 0);

// Trace the free material from every painted contact. A scarf can have
// several loose ends. Keep each visible end paired with its own support.
function ends(figure: Drawing, item: Part, selected?: Breeze) {
  const { layer } = item,
    w = item.map.width,
    h = item.map.height;
  const area = w * h,
    ink = pixels(item.map);
  const draw = (part: Part, paint: (i: number) => void) => {
    const l = part.layer;
    if (l.x >= layer.x + layer.w || l.x + l.w <= layer.x || l.y >= layer.y + layer.h || l.y + l.h <= layer.y)
      return;
    rasterize(
      { mesh: part.mesh, xy: posed(part, neutral), image: part === item ? ink : pixels(part.map) },
      layer,
      w,
      h,
      paint,
      128,
    );
  };
  const point = (p: number): Point => [
    layer.x + (((p % w) + 0.5) * layer.w) / w,
    layer.y + ((Math.floor(p / w) + 0.5) * layer.h) / h,
  ];
  // Reopening never moves an accepted tip to the new longest strand.
  const requested = selected
    ? Math.floor(((selected.tip[1] - layer.y) * h) / layer.h) * w +
      Math.floor(((selected.tip[0] - layer.x) * w) / layer.w)
    : undefined;
  const visible = new Uint8Array(area),
    solid = new Uint8Array(area);
  draw(item, (i) => {
    solid[i] = visible[i] = 1;
  });
  if (!selected)
    for (const p of figure.parts.slice(figure.parts.indexOf(item) + 1))
      draw(p, (i) => {
        visible[i] = 0;
      });
  const queue = new Uint32Array(area),
    depth = new Uint32Array(area),
    origin = new Uint32Array(area);
  const sites: BreezeSite[] = [];
  for (const base of figure.parts) {
    if ((selected && base.layer.id !== selected.root.target) || !supports(item, base)) continue;
    // Each pixel is empty (0), free (1), supported (2) or assigned to
    // a connected end (3). Start every support pixel at distance zero.
    const mask = solid.slice();
    let roots = 0;
    draw(base, (i) => {
      if (mask[i] !== 1) return;
      mask[i] = 2;
      queue[roots++] = i;
      origin[i] = i;
    });
    if (!roots) continue;
    depth.fill(0);
    spread(w, queue, roots, (i, from) => {
      if (mask[i] !== 1 || depth[i]) return false;
      depth[i] = depth[from] + 1;
      origin[i] = origin[from];
      return true;
    });
    const branches = new Map<number, { site: BreezeSite; reach: number }>();
    for (let seed = 0; seed < area; seed++) {
      if (mask[seed] !== 1 || !depth[seed]) continue;
      mask[seed] = 3;
      const n = flood(seed, w, queue, (i) => {
        if (mask[i] !== 1) return false;
        mask[i] = 3;
        return true;
      });
      let tip = -1;
      for (let j = 0; j < n; j++) {
        const p = queue[j];
        if (requested !== undefined ? p === requested : visible[p] && (tip < 0 || depth[p] > depth[tip]))
          tip = p;
      }
      // Once the root is known, reuse its buffer for branch membership.
      const anchor = tip >= 0 ? origin[tip] : 0;
      for (let j = 0; j < n; j++) origin[queue[j]] = seed + 1;
      if (tip < 0) continue;
      const root = point(anchor),
        end = point(tip);
      const reachPx = Math.hypot(end[0] - root[0], end[1] - root[1]);
      const site = { root: { target: base.layer.id, point: root }, tip: end, reachPx };
      branches.set(seed + 1, { site, reach: depth[tip] });
    }
    if (!branches.size) continue;
    const { owner, amount } = movingVertices(item, ink, mask, origin, depth);
    for (const id of new Set(owner)) {
      const end = branches.get(id);
      if (!end) continue;
      const { site, reach } = end;
      if (selected) {
        if (
          !site.tip.every((v, i) => v === selected.tip[i]) ||
          !site.root.point.every((v, i) => v === selected.root.point[i])
        )
          continue;
        const weight = Float32Array.from(amount, (d, i) => (owner[i] === id ? ease(d / reach) : 0));
        return { sites: [site], weight };
      }
      sites.push(site);
    }
  }
  return { sites: sites.sort((a, b) => b.reachPx - a.reachPx) };
}

export function breezeSites(figure: Drawing, itemId: string): BreezeSite[] {
  const item = figure.parts.find((p) => p.layer.id === itemId);
  return item && canBreeze(figure, itemId) ? ends(figure, item).sites : [];
}

function ease(n: number) {
  const x = Math.min(1, Math.max(0, n));
  return x * x * (3 - 2 * x);
}

// Assign a vertex only if every painted triangle touching it belongs
// to one free end. The entire supporting seam keeps its original pose.
function movingVertices(
  item: Part,
  ink: ImageData,
  mask: Uint8Array,
  region: Uint32Array,
  depth: Uint32Array,
) {
  const { mesh, layer } = item,
    xy = posed(item, neutral);
  const owner = new Int32Array(mesh.rest.length / 2),
    amount = new Float32Array(owner.length);
  for (let k = 0; k < mesh.triangles.length; k += 3) {
    const tri = mesh.triangles.slice(k, k + 3);
    let id = 0,
      far = 0;
    rasterize(
      { mesh: { ...mesh, triangles: tri }, image: ink, xy },
      layer,
      ink.width,
      ink.height,
      (i) => {
        const group = mask[i] === 3 ? region[i] : -1;
        id = id && id !== group ? -1 : group;
        far = Math.max(far, depth[i]);
      },
      128,
    );
    if (!id) continue;
    for (const v of tri) {
      owner[v] = owner[v] && owner[v] !== id ? -1 : id;
      amount[v] = Math.max(amount[v], far);
    }
  }
  return { owner, amount };
}

const directions: Record<Breeze['direction'], Point> = {
  left: [-1, 0],
  right: [1, 0],
  up: [0, -1],
  down: [0, 1],
};

// A smooth pulse drives a damped pendulum. Use the same damping as
// the body follow-through. A head height approximates 23 cm, so scaling
// a drawing does not change the period or the angle of a light breeze.
function gust(control: Breeze, relativeLength: number) {
  const length = control.endMs - control.startMs;
  const omega = Math.sqrt(9.81 / (0.23 * relativeLength));
  const samples = new Float64Array(length + 1);
  let angle = 0,
    speed = 0;
  for (let ms = 1; ms < length; ms++) {
    const target = ((control.strength * Math.PI) / 36) * Math.sin((Math.PI * ms) / length) ** 2;
    speed += (omega * omega * (target - angle) - 1.18 * omega * speed) / 1000;
    angle += speed / 1000;
    samples[ms] = angle * ease((length - ms) / Math.min(length / 2, (Math.PI * 500) / omega));
  }
  return (ms: number) => {
    const t = ms - control.startMs;
    if (t <= 0 || t >= length) return 0;
    const i = Math.floor(t);
    return samples[i] + (samples[i + 1] - samples[i]) * (t - i);
  };
}

export function mountBreeze(figure: Drawing & Pick<Figure, 'issues'>, item: Part, control: Breeze) {
  const review: NonNullable<Part['joint']['breezeReview']> = { travelPx: 0, peakMs: control.startMs };
  item.joint.breezeReview = review;
  try {
    const result = ends(figure, item, control);
    if (!result.weight) throw new Error('请重新选择有实色搭接的固定处和可见末端。');
    const original = { ...item, joint: { ...item.joint } };
    const { chosen, weights: coords, distanceSquared } = surfaceAnchor(original, control.root.point);
    if (distanceSquared) throw new Error('固定点已离开网格，请重新选择。');
    const influence = result.weight;
    const force = gust(control, result.sites[0].reachPx / item.joint.head.h);
    const [u, v] = directions[control.direction];
    const solve = (pose: Pose, measure = false) => {
      const xy = posed(original, pose),
        angle = force(pose.timeMs ?? 0);
      if (!angle) return xy;
      const root = (k: number) => chosen.reduce((sum, i, j) => sum + xy[2 * i + k] * coords[j], 0);
      const x = root(0),
        y = root(1);
      for (let i = 0; i < influence.length; i++) {
        if (!influence[i]) continue;
        const px = xy[2 * i],
          py = xy[2 * i + 1],
          dx = px - x,
          dy = py - y,
          r = Math.hypot(dx, dy);
        if (!r) continue;
        // Use the component across the strand. A gust down its length
        // cannot stretch the drawing away from the fixed segment.
        const a = (angle * influence[i] * (dx * v - dy * u)) / r,
          c = Math.cos(a),
          s = Math.sin(a);
        xy[2 * i] = x + c * dx - s * dy;
        xy[2 * i + 1] = y + s * dx + c * dy;
        if (measure) {
          const d = Math.hypot(xy[2 * i] - px, xy[2 * i + 1] - py);
          if (d > review.travelPx) {
            review.travelPx = d;
            review.peakMs = pose.timeMs!;
          }
        }
      }
      return xy;
    };
    for (let ms = control.startMs + 1; ms < control.endMs; ms++) {
      const xy = solve(sample(figure.structure.motion, ms), true);
      if (folded(item.mesh, xy)) throw new Error('轻风会让图层翻折，请改方向或调低强度。');
    }
    if (!review.travelPx) throw new Error('没有可以摆动的末端，请检查风向、时长或固定区域。');
    item.joint.held = solve;
  } catch (e) {
    review.issue = e instanceof Error ? e.message : '无法应用轻风。';
    figure.issues.push('「' + item.layer.name + '」' + review.issue);
  }
}
