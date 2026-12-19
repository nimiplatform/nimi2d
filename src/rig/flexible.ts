import { pixels } from './artwork';
import { folded } from './crop';
import {
  neutral,
  poseMesh,
  sample,
  surfaceAnchor,
  type FlexPin,
  type Mesh,
  type Point,
  type Pose,
} from './rig';
import { rasterize } from './seam';
import type { Figure } from './stage';

type Part = Figure['parts'][number];
export type FlexReview = { separationPx: number; travelPx: number; issue?: string };

export function flood(
  seed: number,
  width: number,
  queue: Uint32Array,
  visit: (i: number, from: number) => boolean,
) {
  queue[0] = seed;
  return spread(width, queue, 1, visit);
}

export function spread(
  width: number,
  queue: Uint32Array,
  end: number,
  visit: (i: number, from: number) => boolean,
) {
  for (let j = 0; j < end; j++) {
    const i = queue[j];
    if (i % width && visit(i - 1, i)) queue[end++] = i - 1;
    if (i % width !== width - 1 && visit(i + 1, i)) queue[end++] = i + 1;
    if (i >= width && visit(i - width, i)) queue[end++] = i - width;
    if (i + width < queue.length && visit(i + width, i)) queue[end++] = i + width;
  }
  return end;
}

// One selectable pixel inside each connected overlap. A centroid can lie
// in the empty centre of a loop, so snap it to actual shared paint.
export function flexContacts({ parts }: Pick<Figure, 'parts'>, itemId: string, targetId: string): Point[] {
  const a = parts.find((p) => p.layer.id === itemId),
    b = parts.find((p) => p.layer.id === targetId);
  if (!a || !b || a === b) return [];
  const x = Math.floor(Math.max(a.layer.x, b.layer.x)),
    y = Math.floor(Math.max(a.layer.y, b.layer.y));
  const w = Math.ceil(Math.min(a.layer.x + a.layer.w, b.layer.x + b.layer.w)) - x,
    h = Math.ceil(Math.min(a.layer.y + a.layer.h, b.layer.y + b.layer.h)) - y;
  if (w <= 0 || h <= 0) return [];
  const mask = new Uint8Array(w * h);
  for (const [part, bit] of [
    [a, 1],
    [b, 2],
  ] as const) {
    const xy = poseMesh(part.mesh, part.layer, part.joint, neutral, 0);
    rasterize(
      { mesh: part.mesh, image: pixels(part.map), xy },
      { x, y, w, h },
      w,
      h,
      (i) => {
        mask[i] |= bit;
      },
      128,
    );
  }
  const queue = new Uint32Array(mask.length),
    regions: { point: Point; size: number }[] = [];
  for (let seed = 0; seed < mask.length; seed++) {
    if (mask[seed] !== 3) continue;
    mask[seed] = 0;
    const size = flood(seed, w, queue, (i) => {
      if (mask[i] !== 3) return false;
      mask[i] = 0;
      return true;
    });
    let cx = 0,
      cy = 0;
    for (let i = 0; i < size; i++) {
      cx += queue[i] % w;
      cy += Math.floor(queue[i] / w);
    }
    let best = Infinity,
      pixel = seed;
    for (let i = 0; i < size; i++) {
      const q = queue[i],
        d = ((q % w) - cx / size) ** 2 + (Math.floor(q / w) - cy / size) ** 2;
      if (d < best) {
        best = d;
        pixel = q;
      }
    }
    regions.push({ size, point: [x + (pixel % w) + 0.5, y + Math.floor(pixel / w) + 0.5] });
  }
  return regions.sort((a, b) => b.size - a.size).map((r) => r.point);
}

function anchor(part: Part, pt: Point, ink: ImageData) {
  const { chosen, weights, distanceSquared, flat } = surfaceAnchor(part, pt);
  const dot = (values: ArrayLike<number>, stride = 1, axis = 0) =>
    chosen.reduce((s, i, k) => s + values[i * stride + axis] * weights[k], 0);
  const at = (values: Float32Array): Point => [dot(values, 2), dot(values, 2, 1)];
  const x = Math.floor(dot(part.mesh.uv, 2) * ink.width),
    y = Math.floor(dot(part.mesh.uv, 2, 1) * ink.height);
  const pixel = y * ink.width + x;
  if (
    distanceSquared > 0 ||
    x < 0 ||
    y < 0 ||
    x >= ink.width ||
    y >= ink.height ||
    ink.data[4 * pixel + 3] < 128
  )
    throw new Error('请在「' + part.layer.name + '」与另一图层实际重叠的实色处选点。');
  return { pixel, dot, at, origin: at(flat) };
}

// A triangle spanning two disconnected strokes cannot carry both
// motions. Bisect its longest edge and the face sharing that edge so
// the neighbouring UVs stay watertight as the drawing bends.
function refine(source: Mesh, edges: Map<number, [number, number]>) {
  const { rest, uv, triangles } = source;
  const mesh: Mesh = { rest: rest.slice(), uv: uv.slice(), triangles: [] };
  const middle = new Map<number, number>();
  for (const [key, [a, b]] of edges) {
    middle.set(key, mesh.rest.length / 2);
    for (let i = 0; i < 2; i++) {
      mesh.rest.push((rest[2 * a + i] + rest[2 * b + i]) / 2);
      mesh.uv.push((uv[2 * a + i] + uv[2 * b + i]) / 2);
    }
  }
  const split = (a: number, b: number, c: number) => {
    for (let j = 0; j < 3; j++) {
      const mid = middle.get(edgeKey(a, b));
      if (mid !== undefined) {
        split(a, mid, c);
        split(mid, b, c);
        return;
      }
      [a, b, c] = [b, c, a];
    }
    mesh.triangles.push(a, b, c);
  };
  for (let i = 0; i < triangles.length; i += 3) split(triangles[i], triangles[i + 1], triangles[i + 2]);
  return mesh;
}
function edgeKey(a: number, b: number) {
  return Math.min(a, b) * 1024 + Math.max(a, b);
}

// The two sides of a loop can meet in one mesh cell but join much
// further along the ink. Share a vertex only when its incident faces
// touch through painted pixels inside that vertex's neighbourhood.
function material(item: Part, ink: ImageData, queue: Uint32Array, labels: Uint32Array) {
  const { width: w, height: h, data } = ink;
  const budget = '独立的笔触太多，请先分开图层再牵引。';
  let source = item.mesh,
    nextRegion = 1;
  for (;;) {
    const { rest, uv, triangles } = source;
    const positions = new Float32Array(rest),
      bisect = new Map<number, [number, number]>();
    const mesh: Mesh = { rest: rest.slice(), uv: uv.slice(), triangles: [] };
    const nearest: number[] = [],
      distance: number[] = [],
      indices: number[] = [];
    const corners = Array.from({ length: rest.length / 2 }, () => [] as number[]);
    triangles.forEach((v, i) => corners[v].push(i));
    for (const [vertex, fan] of corners.entries()) {
      let left = w,
        right = 0,
        top = h,
        bottom = 0;
      for (const i of fan) {
        const start = i - (i % 3);
        for (let j = start; j < start + 3; j++) {
          const p = triangles[j] * 2,
            x = uv[p] * w,
            y = uv[p + 1] * h;
          left = Math.min(left, Math.floor(x));
          right = Math.max(right, Math.ceil(x));
          top = Math.min(top, Math.floor(y));
          bottom = Math.max(bottom, Math.ceil(y));
        }
      }
      const copies = new Map<number, number>();
      for (const i of fan) {
        const start = i - (i % 3),
          tri = triangles.slice(start, start + 3);
        let mixed = false;
        rasterize(
          { mesh: { ...source, triangles: tri }, xy: positions, image: ink },
          item.layer,
          w,
          h,
          (_, p) => {
            let index = copies.get(labels[p]);
            if (index === undefined) {
              const region = nextRegion++;
              index = vertex;
              if (copies.size) {
                index = mesh.rest.length / 2;
                if (index >= 1024) throw new Error(budget);
                mesh.rest.push(rest[2 * vertex], rest[2 * vertex + 1]);
                mesh.uv.push(uv[2 * vertex], uv[2 * vertex + 1]);
              }
              copies.set(region, index);
              labels[p] = region;
              flood(p, w, queue, (q) => {
                const x = q % w,
                  y = Math.floor(q / w);
                if (
                  x < left ||
                  x >= right ||
                  y < top ||
                  y >= bottom ||
                  labels[q] === region ||
                  !data[4 * q + 3]
                )
                  return false;
                labels[q] = region;
                return true;
              });
            }
            if (indices[i] === undefined) indices[i] = index;
            else if (indices[i] !== index) mixed = true;
            const d =
              (uv[2 * vertex] * w - ((p % w) + 0.5)) ** 2 +
              (uv[2 * vertex + 1] * h - (Math.floor(p / w) + 0.5)) ** 2;
            if (d < (distance[index] ?? Infinity)) {
              distance[index] = d;
              nearest[index] = p;
            }
          },
          1,
        );
        if (mixed) {
          let span = 0,
            a = 0,
            b = 0;
          for (let j = 0; j < 3; j++) {
            const v = tri[j],
              u = tri[(j + 1) % 3],
              length = Math.hypot(rest[2 * v] - rest[2 * u], rest[2 * v + 1] - rest[2 * u + 1]);
            if (length > span) {
              a = v;
              b = u;
              span = length;
            }
          }
          bisect.set(edgeKey(a, b), [a, b]);
        }
      }
    }
    // Fully transparent children have no surface to connect or animate.
    mesh.triangles = indices.filter((v) => v !== undefined);
    if (mesh.rest.length / 2 + bisect.size > 1024 || mesh.triangles.length > 6144) throw new Error(budget);
    if (!bisect.size) return { mesh, nearest, distance };
    source = refine(source, bisect);
  }
}

function prepare(item: Part, parts: Part[], pins: readonly FlexPin[], motion: Figure['structure']['motion']) {
  const ink = pixels(item.map),
    queue = new Uint32Array(ink.width * ink.height);
  const field = new Uint32Array(queue.length);
  const { mesh, nearest, distance } = material(item, ink, queue, field);
  const targets = new Map<Part, ImageData>();
  const controls = pins.map(({ target, point }) => {
    const driver = parts.find((p) => p.layer.id === target);
    if (!driver || driver === item) throw new Error('请重新选择牵引图层。');
    if (!targets.has(driver)) targets.set(driver, pixels(driver.map));
    const from = anchor({ ...item, mesh }, point, ink),
      to = anchor(driver, point, targets.get(driver)!);
    // Distances travel through the ink, not across a bend in a cable.
    field.fill(0);
    field[from.pixel] = 1;
    flood(from.pixel, ink.width, queue, (p, prev) => {
      if (field[p] || !ink.data[4 * p + 3]) return false;
      field[p] = field[prev] + 1;
      return true;
    });
    const influence = Float64Array.from({ length: mesh.rest.length / 2 }, (_, v) => {
      const d = field[nearest[v]];
      return d ? 1 / (d + Math.sqrt(distance[v])) : 0;
    });
    return { driver, from, to, influence };
  });
  for (let v = 0; v < mesh.rest.length / 2; v++) {
    let sum = 0;
    for (const c of controls) sum += c.influence[v];
    if (sum) for (const c of controls) c.influence[v] /= sum;
  }
  // Solve the small pin matrix by column elimination. Each point on a
  // triangle should get its own driver's displacement and no other.
  for (const c of controls) {
    const scale = c.from.dot(c.influence);
    if (Math.abs(scale) < 1e-8) throw new Error('牵引点过近，请将它们分开。');
    for (let i = 0; i < c.influence.length; i++) c.influence[i] /= scale;
    for (const other of controls) {
      if (c === other) continue;
      const overlap = c.from.dot(other.influence);
      for (let i = 0; i < c.influence.length; i++) other.influence[i] -= overlap * c.influence[i];
    }
  }
  const solve = (pose: Pose, review?: FlexReview) => {
    const positions = new Map<Part, Float32Array>();
    const result = new Float32Array(mesh.rest);
    for (const { driver, to, influence } of controls) {
      if (!positions.has(driver))
        positions.set(driver, poseMesh(driver.mesh, driver.layer, driver.joint, pose, motion.leftCorrection));
      const [x, y] = to.at(positions.get(driver)!);
      const dx = x - to.origin[0],
        dy = y - to.origin[1];
      for (let i = 0; i < influence.length; i++) {
        result[2 * i] += influence[i] * dx;
        result[2 * i + 1] += influence[i] * dy;
      }
    }
    if (review) {
      if (folded(mesh, result)) throw new Error('动作中出现翻折，请检查牵引方向和位置。');
      for (const { driver, from, to } of controls) {
        const [x, y] = from.at(result),
          [u, v] = to.at(positions.get(driver)!);
        review.separationPx = Math.max(review.separationPx, Math.hypot(x - u, y - v));
        review.travelPx = Math.max(review.travelPx, Math.hypot(x - from.origin[0], y - from.origin[1]));
      }
    }
    return result;
  };
  return { mesh, solve };
}

export function mountFlexible(
  figure: Pick<Figure, 'parts' | 'structure' | 'issues'>,
  itemId: string,
  pins: readonly FlexPin[],
  times: readonly number[],
): FlexReview {
  const report: FlexReview = { separationPx: 0, travelPx: 0 };
  const item = figure.parts.find((p) => p.layer.id === itemId);
  try {
    if (!item) throw new Error('请重新选择柔性物件。');
    item.joint.flexReview = report;
    const { mesh, solve } = prepare(item, figure.parts, pins, figure.structure.motion);
    for (const t of times) solve(sample(figure.structure.motion, t), report);
    if (report.separationPx > 0.01) throw new Error('无法保持接触，请检查牵引点。');
    item.mesh = mesh;
    item.joint.held = solve;
  } catch (e) {
    report.issue = e instanceof Error ? e.message : '无法完成牵引。';
    figure.issues.push('「' + (item?.layer.name ?? itemId) + '」' + report.issue);
  }
  return report;
}
