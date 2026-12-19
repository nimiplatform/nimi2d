import { pixels } from './artwork';
import type { Active } from './project';
import { poseMesh, sample, skeleton } from './rig';
import { rasterize } from './seam';
import type { Figure } from './stage';

// Visibility alone misses a detached leg or boot that is still on screen.
// Compare the same pieces in the source drawing and the edited poses. A
// skirt may carry the contact, while a prop crossing the gap cannot.
export function contactLoss({ original, figure }: Active): string[] {
  const { parts, structure, page } = figure;
  const lower = parts.filter(({ joint }) => joint.role === 'leg' || joint.role === 'skirt');
  if (!lower.length) return [];
  const prior = new Map(original.parts.map((p) => [p.layer.id, p]));
  const edited = parts.some(({ layer, joint, mesh }) => {
    if (!['leg', 'body', 'skirt'].includes(joint.role)) return false;
    const source = prior.get(layer.id);
    return source && source.mesh !== mesh;
  });
  if (!edited) return [];
  const torso = skeleton(page, structure).body;
  if (!torso || !prior.has(torso.id)) return [];

  const { w, h } = page;
  const area = { x: 0, y: 0, w, h };
  const support = new Uint8Array(w * h),
    front = new Uint8Array(w * h),
    queue = new Uint32Array(w * h);
  const free = 1,
    connected = 2,
    cropped = 4;
  function inspect(frame: Figure, ms: number) {
    const m = frame.structure.motion,
      pose = sample(m, ms);
    let end = 0;
    front.fill(0);
    support.fill(0);
    for (const [index, { mesh, joint, layer, map }] of frame.parts.entries()) {
      // A raw PSD may only get its semantic roles during initial binding.
      const role = structure.bindings.get(layer.id)?.role;
      const limb = role === 'leg' || role === 'skirt';
      const xy = poseMesh(mesh, layer, joint, pose, m.leftCorrection);
      rasterize(
        { mesh, xy, image: pixels(map) },
        area,
        w,
        h,
        (i) => {
          front[i] = limb ? index + 1 : 0;
          if (layer.id === torso.id && support[i] !== connected) {
            support[i] = connected;
            queue[end++] = i;
          } else if ((limb || role === 'body') && !support[i]) support[i] = free;
        },
        128,
      );
    }
    // Keep contact through opaque overlap and diagonal outline pixels.
    for (let k = 0; k < end; k++) {
      const p = queue[k],
        x = p % w;
      for (let row = p - w; row <= p + w; row += w)
        for (let i = row - Number(x > 0); i <= row + Number(x + 1 < w); i++)
          if (support[i] === free) {
            support[i] = connected;
            queue[end++] = i;
          }
    }
    const state = new Uint8Array(frame.parts.length + 1);
    for (let i = 0; i < front.length; i++) {
      const id = front[i];
      if (!id) continue;
      state[id] |= support[i];
      if (i < w || i >= front.length - w || !(i % w) || i % w === w - 1) state[id] |= cropped;
    }
    return new Map(frame.parts.map((p, i) => [p.layer.id, state[i + 1]]));
  }
  // Existing breaks, frame cuts, invisible pieces and temporary movement
  // do not establish a new loss of contact.
  let detached = lower;
  for (const ms of [0, 650, 1460, 2200]) {
    const state = inspect(figure, ms);
    detached = detached.filter((p) => state.get(p.layer.id) === free);
    if (!detached.length) return [];
  }
  const source = inspect(original, 0);
  return detached
    .filter((p) => source.get(p.layer.id) === connected)
    .map(({ layer }) => '「' + layer.name + '」原先与躯干相连，修改后试放时已分开，请检查位置和轮廓');
}
