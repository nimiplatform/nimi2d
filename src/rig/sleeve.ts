import { pixels } from './artwork';
import { gridStep, surfaceAnchor, type Operation, type Point } from './rig';
import { rasterize } from './seam';
import type { Figure } from './stage';

type Part = Figure['parts'][number];

// With the arms at rest, clothFlow on its own can multiply zero.
// A common control must never flatten separately authored sleeve weights.
export function turnSleeves(figure: Figure) {
  if (figure.structure.motion.arm) return;
  const ids = figure.parts
    .filter(p => p.joint.role === 'sleeve' && canFollowTurn(figure, p.layer.id))
    .map(p => p.layer.id);
  if (!ids.length) return;
  const controls = ids.map(id => figure.structure.bindings.get(id)!);
  const strength = controls[0].sleeveFollow ?? 0;
  if (controls.some(b => (b.sleeveFollow ?? 0) !== strength)) return;
  return {
    ids,
    strength,
    change: (next: number) => controls.map((binding, i): Operation => {
      const settings = { ...binding };
      if (next) settings.sleeveFollow = next;
      else delete settings.sleeveFollow;
      return { kind: 'bind', layer: ids[i], settings };
    }),
  };
}

export function canFollowTurn({ parts, structure, page }: Pick<Figure, 'parts' | 'structure' | 'page'>, id: string) {
  const p = parts.find((p) => p.layer.id === id);
  const { turn, drag, clothFlow } = structure.motion;
  if (!p || p.joint.role !== 'sleeve' || p.joint.follow || p.joint.gain === 0) return false;
  if (!turn || !drag || clothFlow === 0) return false;
  return !!p.joint.sleeveSpring || sleeveWeightsForTurn(parts, p, page.w).some(Boolean);
}

export function sleeveWeightsForTurn(parts: Part[], part: Part, pageWidth: number) {
  const { layer, joint, mesh } = part;
  const image = pixels(layer.texture);
  const { data, width, height } = image;
  const step = gridStep(width, height, joint.width ?? 1);
  const weight = new Float32Array(mesh.rest.length / 2);
  // Keep the shoulder, cuff and any hand or attached object on the
  // original track. The middle of the loose cloth carries the most lag.
  const contacts = parts.filter((p) => p.joint.role === 'arm' || p.joint.follow === layer.id);
  const dx = (step * layer.w * (joint.width ?? 1)) / width, dy = (step * layer.h) / height;
  for (const i of new Set(mesh.triangles)) {
    const v = mesh.uv[2 * i + 1];
    if (Math.min(v, 1 - v) * height <= step) continue;
    const x = mesh.rest[2 * i], y = mesh.rest[2 * i + 1];
    // A cropped sleeve can end at either side of the illustration.
    // Keep its last mesh cell attached to the existing cut.
    if ((layer.x <= 0 && x <= dx) || (layer.x + layer.w >= pageWidth && x >= pageWidth - dx)) continue;
    if (contacts.some(({ layer: l }) =>
      x >= l.x - dx && x <= l.x + l.w + dx && y >= l.y - dy && y <= l.y + l.h + dy)) continue;
    weight[i] = Math.sin(v * Math.PI) ** 2 * (1 - (joint.seam?.[i] ?? 0));
  }
  // A sleeve may narrow, have holes or meet the torso again below
  // the shoulder seam. Pin the triangles carrying its inboard ink.
  const xy = Float32Array.from(mesh.uv, (v, i) => v * (i % 2 ? height : width));
  const box = { x: 0, y: 0, w: width, h: height };
  for (let i = 0; i < mesh.triangles.length; i += 3) {
    const tri = mesh.triangles.slice(i, i + 3);
    if (!tri.some((v) => weight[v])) continue;
    let locked = false;
    rasterize({ mesh: { ...mesh, triangles: tri }, xy, image }, box, width, height, (_, pixel) => {
      const next = pixel % width - joint.dir;
      if (next < 0 || next >= width || !data[4 * (pixel - joint.dir) + 3]) locked = true;
    }, 1);
    if (locked) for (const v of tri) weight[v] = 0;
  }
  const pin = (point: Point) => {
    for (const v of surfaceAnchor(part, point).chosen) weight[v] = 0;
  };
  for (const { joint: j } of parts) {
    for (const grip of j.grip ?? []) if (grip.cuff === layer.id) pin(grip.wrist);
    for (const p of j.flex ?? []) if (p.target === layer.id) pin(p.point);
    if (j.breeze?.root.target === layer.id) pin(j.breeze.root.point);
    if (j.follow === layer.id) pin(j.pivot);
  }
  return weight;
}
