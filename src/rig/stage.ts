import type { Basis } from './document';
import { parseGLB } from '../glb';
import * as THREE from 'three';
import { eyelidOffsets, neckGap, sleeveWeights, paintedTriangles, rasterize, type SeamLayer } from './seam';
import { canvas, coversInk, pixels, savedGrid, tint } from './artwork';
import { bottomContact, folded } from './crop';
import { cropBakedSurface } from './frame-clip';
import { appendIdle, hasIdle, idlePose, idleShapes } from './idle';
import { extendMesh } from './extend-mesh';
import { mountFlexible } from './flexible';
import { mountBreeze } from './breeze';
import { sleeveWeightsForTurn } from './sleeve';
import { mountGrips } from './grip';
import { articulateJaw, matchLipPaint, partLips } from './jaw';
import { bindEyeSurfaces } from './eye-surface';
import { bindPupil, lensPaint, verticalReach } from './iris-motion';
import { checkCoveredMotion } from './eye-cover';
import { checkVisibleFeatures } from './visibility';
import {
  type Layer,
  type Box,
  type Page,
  type Pose,
  type Mesh,
  type Joint,
  type Structure,
  blinkReviewTime,
  blinkTiming,
  defaultBlinkCloseMs,
  defaultBlinkOpenMs,
  gripFor,
  openingMs,
  restPose,
  lipTransitionKeys,
  mountAttachments,
  mouthWeight,
  duration,
  poseMesh,
  sample,
  skeleton,
  triangulate,
} from './rig';

type Part = { mesh: Mesh; joint: Joint; layer: Layer; map: HTMLCanvasElement; lens?: Part[] };
export type Figure = {
  parts: Part[];
  matchedLips?: boolean;
  basis: Basis;
  issues: string[];
  neck?: { layers: string[]; ms: number; gap: ReturnType<typeof neckGap> };
  page: Page;
  structure: Structure;
  changed: number;
  missedMasks: Map<string, number>;
};

const drawable = new WeakMap<Mesh, { texture: HTMLCanvasElement; mesh: Mesh }>();
const topology = new WeakMap<Layer, { width: number; mesh: Mesh }>();

// An extracted pair shares its painted smile. Both surfaces fold onto
// that same curve; each triangle spans just two columns so it disappears
// completely when folded, including between the baked animation keys.
function foldMouth(parts: Part[], structure: Structure) {
  const lips = parts.find((p) => p.joint.role === 'lips');
  const open = parts.find((p) => p.joint.role === 'mouth');
  if (structure.jaw.size) {
    const face = parts.find((p) => p.layer === lips?.joint.head);
    if (
      !lips ||
      !open ||
      !face ||
      !structure.jaw.has(lips.layer.id) ||
      !structure.jaw.has(open.layer.id) ||
      [lips, open].some((p) => structure.bindings.get(p.layer.id)?.pivot) ||
      parts.filter((p) => p.joint.role === 'mouth' || p.joint.role === 'lips').length !== 2
    )
      throw new Error('露齿动作需要同一张脸上的一对唇部、口腔图层。');
    articulateJaw(lips, open, face);
    return;
  }
  if (!lips || !open || lips.layer.x !== open.layer.x || lips.layer.w !== open.layer.w) return;
  for (const { layer } of [lips, open]) {
    if (!structure.redraws.get(layer.id)?.fromSelection || structure.bindings.get(layer.id)?.pivot) return;
  }
  const matched = (lips.joint.gain ?? 1) === (open.joint.gain ?? 1) &&
    matchLipPaint(lips.layer, open.layer);
  if (matched && structure.motion.preserveLipShape) {
    partLips(lips, open, matched);
    return true;
  }
  const { data, width, height } = pixels(lips.layer.texture);
  const segments = Math.min(width, 256);
  const centre = new Float32Array(segments + 1);
  for (let i = 0; i <= segments; i++) {
    const x = Math.min(width - 1, Math.floor((i * width) / segments));
    let top = 0,
      bottom = height - 1;
    while (top <= bottom && !data[(top * width + x) * 4 + 3]) top++;
    if (top > bottom) return;
    while (!data[(bottom * width + x) * 4 + 3]) bottom--;
    centre[i] = lips.layer.y + ((top + bottom + 1) * lips.layer.h) / (2 * height);
  }
  // Suppress single-pixel steps in the silhouette, keeping both corners
  // exactly where the artist placed them. Each column has two vertices.
  const line = Float32Array.from({ length: 2 * centre.length }, (_, vertex) => {
    const i = vertex >> 1;
    return i === 0 || i === segments ? centre[i] : (centre[i - 1] + 2 * centre[i] + centre[i + 1]) / 4;
  });
  for (const part of [lips, open]) {
    const { x, y, w, h } = part.layer;
    const mesh: Mesh = { rest: [], uv: [], triangles: [] };
    for (let i = 0; i <= segments; i++) {
      const u = i / segments;
      mesh.rest.push(x + w * u, y, x + w * u, y + h);
      mesh.uv.push(u, 0, u, 1);
      const k = i * 2;
      if (i) mesh.triangles.push(k - 2, k - 1, k, k, k - 1, k + 1);
    }
    part.mesh = mesh;
    part.joint.lipLine = line;
  }
  return !!matched;
}

// SVG antialiasing can move an edge by one texel when the file is reopened.
// Test that footprint without changing the texture or the archived indices.
function touchesInk(mesh: Mesh, image: ImageData) {
  const { width, height, data } = image;
  const support = new Uint8ClampedArray(data.length);
  for (let i = 0; i < width * height; i++) {
    if (!data[4 * i + 3]) continue;
    const x = i % width;
    for (let p = i - width; p <= i + width; p += width) {
      if (p < 0 || p >= width * height) continue;
      support[4 * p + 3] = 1;
      if (x > 0) support[4 * (p - 1) + 3] = 1;
      if (x + 1 < width) support[4 * (p + 1) + 3] = 1;
    }
  }
  return paintedTriangles(mesh, { width, height, data: support }).length === mesh.triangles.length;
}

export function buildFigure(page: Page, structure: Structure, source?: Basis): Figure {
  // Texture bounds can grow without changing shoulder pivots or the
  // inboard seam. Bind in the same coordinates the author approved.
  const frames = page.layers.map((layer) => layer.paintBase ?? layer);
  const { bind, issues, face, body } = skeleton({ ...page, layers: frames }, structure);
  const extensions = new Map<Layer, { base: Mesh; uv: number[] }>();
  let changed = 0;
  const missedMasks = new Map<string, number>();
  const parts: Part[] = page.layers.map((layer, i) => {
    const frame = frames[i];
    const joint: Joint = bind(frame);
    const { texture } = layer;
    const width = joint.width ?? 1;
    const entry = source?.layers[i];
    const saved =
      entry && !structure.additions.has(layer.id) && width === (entry.binding.width ?? 1) && !frame.sourceBounds
        ? entry
        : undefined;
    let shape = saved ? { width, mesh: saved.mesh } : topology.get(frame);
    if (shape?.width !== width) {
      const image = pixels(frame.texture);
      shape = { width, mesh: triangulate(frame, image.data, image.width, image.height, width) };
      topology.set(frame, shape);
    }
    const cached = drawable.get(shape.mesh);
    let mesh = cached?.texture === frame.texture ? cached.mesh : undefined;
    if (!mesh) {
      const image = pixels(frame.texture);
      const grid = saved && savedGrid(saved, image);
      const triangles = paintedTriangles(shape.mesh, image);
      if (!triangles.length) throw new Error('网格未覆盖可见图层 · ' + layer.name);
      mesh = { ...shape.mesh, triangles };
      if (grid) {
        // A full hull can include transparent bridges and collinear faces.
        // Only prune its drawing indices. Preserve the original basis.
        if (triangles.length === shape.mesh.triangles.length || touchesInk(shape.mesh, image)) mesh = shape.mesh;
        else if (!grid.full)
          throw new Error('存档网格与原稿笔触不匹配 · ' + layer.name);
        const { width, height } = image;
        const covered = new Uint8Array(width * height);
        rasterize(
          { mesh, xy: grid.xy, image },
          { x: 0, y: 0, w: width, h: height },
          width,
          height,
          (at) => { covered[at] = 1; },
          1,
        );
        if (folded(mesh, new Float32Array(mesh.rest)) || !coversInk(image, covered))
          throw new Error('存档网格与原稿笔触不匹配 · ' + layer.name);
      }
      const draw = { texture: frame.texture, mesh };
      drawable.set(shape.mesh, draw);
      drawable.set(mesh, draw);
    }
    if (layer.paintBase) {
      const expanded = extendMesh(frame, mesh, layer, width);
      extensions.set(layer, { base: mesh, uv: expanded.localUV });
      mesh = expanded.mesh;
    }
    const stains = structure.stains.filter((s) => s.layers.includes(layer.id));
    let map = texture;
    if (stains.length) {
      map = canvas(texture.width, texture.height);
      const image = pixels(texture);
      for (const stain of stains) {
        const count = tint(image.data, map.width, map.height, layer, page, stain);
        if (!count && (stain.sample || stain.rect)) {
          missedMasks.set(layer.id, (missedMasks.get(layer.id) ?? 0) + 1);
        }
        changed += count;
      }
      map.getContext('2d')!.putImageData(image, 0, 0);
    }
    return { layer, joint, mesh, map };
  });
  const matchedLips = foldMouth(parts, structure);
  if (structure.motion.preserveLipShape && !matchedLips && !structure.jaw.size)
    throw new Error('这两层嘴形的笔触无法对应。请保留当前版本，或先取消「保留原画唇形」。');
  if (face) bindEyeSurfaces(parts, face);
  const lids = new Map<Layer, Float32Array>();
  for (const { joint } of parts) {
    const closed = joint.closed;
    if (!closed || !['eye', 'white', 'lash'].includes(joint.role)) continue;
    if (!lids.has(closed)) {
      const saved = !closed.sourceBounds && source?.layers.find((p) => p.id === closed.id)?.eyelid;
      lids.set(closed, saved ? Float32Array.from(saved) : eyelidOffsets(pixels(closed.texture)));
    }
    joint.eyelid = lids.get(closed);
  }
  const contact =
    face && body
      ? parts
          .filter(
            (p) =>
              p.layer === face ||
              ((p.joint.role === 'body' || p.joint.role === 'collar') && !/shadow/i.test(p.layer.name)),
          )
          .map((p) => ({ ...p, image: pixels(p.layer.texture) }))
      : [];
  if (face && body) {
    const torso = contact.filter((p) => p.layer !== face);
    // A saved seam belongs to its original sleeve and contacting surfaces.
    // Motion and colour edits must not re-sample the SVG alpha threshold.
    const contactsChanged =
      source &&
      parts.some(({ layer, joint }, i) => {
        const prior = source.layers[i]?.binding.role;
        if (!layer.sourceBounds && prior === joint.role) return false;
        return [prior, joint.role].some((r) => r === 'face' || r === 'body' || r === 'collar');
      });
    for (const [i, { joint, layer, mesh }] of parts.entries()) {
      if (joint.role !== 'sleeve') continue;
      const saved = source?.layers[i];
      const extra = extensions.get(layer);
      const retained =
        !contactsChanged &&
        saved?.mesh.rest === (extra?.base ?? mesh).rest &&
        saved.binding.side === joint.side &&
        saved.seam;
      if (retained && !extra) joint.seam = Float32Array.from(retained);
      else {
        const frame = frames[i];
        joint.seam = sleeveWeights(
          { layer: frame, image: pixels(frame.texture) },
          torso,
          extra ? { ...mesh, uv: extra.uv } : mesh,
          joint.dir,
          !!gripFor(structure, layer.id),
        );
        if (retained) joint.seam.set(retained);
      }
    }
  }
  // A recovered rim can span both cheeks. Project each point with the
  // face instead of rotating the whole frame around a single triangle.
  const parent = parts.find((p) => p.layer === face);
  if (structure.motion.yaw && !parent?.joint.cheek)
    issues.push('无法单独转脸，请检查脸部、眼睛和嘴唇的绑定，或将脸部朝向调回零。');
  if (parent && !parent.joint.follow) {
    for (const { layer, joint } of parts) {
      const original = structure.additions.get(layer.id);
      if (
        original?.accessory &&
        original.settings.follow === parent.layer.id &&
        joint.follow === parent.layer.id &&
        joint.role === 'fixed' &&
        !structure.bindings.get(layer.id)?.pivot
      )
        joint.projectedFace = parent.joint;
    }
  }
  // Attach against final geometry, including shoulder contacts. Bind once
  // here so playback, picking, review and GLB all use the same movement.
  if (parts.some((part) => part.joint.follow)) mountAttachments(parts, structure.bindings);
  // Visibility, contacts and rendering use the author's current stack.
  // Basis indices still refer to the unmodified order in the source file.
  const sourceOrder = parts.slice();
  const ranks = new Map(structure.order.map((id, i) => [id, i]));
  parts.sort((a, b) => ranks.get(a.layer.id)! - ranks.get(b.layer.id)!);
  const constrained = parts.filter((p) => p.joint.cut === 'bottom');
  if (constrained.length) {
    const contact = bottomContact({ page, parts });
    const motion = structure.motion;
    for (const part of constrained) {
      const { joint, mesh, layer } = part;
      joint.hem = contact?.targets.get(layer.id);
      if (!joint.hem) {
        issues.push('「' + layer.name + '」已离开画面下缘。请检查画序或取消这层的下缘约束。');
        continue;
      }
      // Never splice between two competing trajectories during playback.
      // Preserve the original movement throughout a conflicting take.
      if (
        bakePart(part, motion).some((ms) =>
          folded(mesh, poseMesh(mesh, layer, joint, sample(motion, ms), motion.leftCorrection)),
        )
      ) {
        delete joint.hem;
        issues.push(
          '「' + layer.name + '」贴齐下缘会翻折，已保留原动作。请减小摆臂或内收，或取消这层的下缘约束。',
        );
      }
    }
  }
  if (parts.some((p) => p.joint.grip))
    mountGrips({ parts, page, structure, issues }, poseTimes(structure.motion));
  let neck: Figure['neck'];
  if (face && body) {
    for (const [name, ms] of [
      ['起始姿态', 0],
      ['眨眼', blinkReviewTime(structure.motion, 'leftCorrection')],
      ['转头', 950],
      ['摆臂', 1460],
      ['收臂', 2200],
    ] as const) {
      const pose = ms === 0 ? restPose(structure.motion) : sample(structure.motion, ms);
      const gap = neckGap(
        face,
        contact.map(({ mesh, joint, layer, image }): SeamLayer => ({
          part: joint.role as SeamLayer['part'],
          mesh,
          image,
          xy: poseMesh(mesh, layer, joint, pose, structure.motion.leftCorrection),
        })),
        pose,
      );
      if (gap.rows <= 1) continue;
      if (gap.confirmed || !neck || gap.rows > neck.gap.rows)
        neck = { ms, gap, layers: contact.map((p) => p.layer.id) };
      // A profile can leave the side of the test strip open. Keep the
      // measurement for inspection and check the rest of the motion.
      if (!gap.confirmed) continue;
      const label = ms ? name + ' · ' + ms + ' ms' : name;
      issues.push(label + '时下颌与躯干间有空隙，请检查颈部搭接');
      break;
    }
  }
  const basis: Basis = source ?? {
    motion: structure.motion,
    layers: sourceOrder.map(({ layer, mesh, joint }) => {
      const { id, name, x, y, w, h } = layer;
      const eyelid = lids.get(layer);
      return {
        id,
        name,
        bounds: [x, y, w, h],
        mesh,
        binding: structure.bindings.get(id)!,
        ...(joint.seam && { seam: Array.from(joint.seam) }),
        ...(eyelid && { eyelid: Array.from(eyelid) }),
      };
    }),
  };
  // Keep the source topology in the basis. Pin the working mesh only
  // after the hands and their followers have their final movement.
  for (const { joint, layer } of parts) {
    if (joint.flex)
      mountFlexible({ parts, structure, issues }, layer.id, joint.flex, poseTimes(structure.motion));
  }
  for (const part of parts)
    if (part.joint.breeze) mountBreeze({ parts, structure, issues }, part, part.joint.breeze);
  for (const part of parts) {
    const { layer, mesh, joint } = part;
    if (!joint.sleeveFollow) continue;
    const weight = sleeveWeightsForTurn(parts, part, page.w);
    if (!weight.some(Boolean)) {
      issues.push('「' + layer.name + '」没有能独立起伏的布料。');
      continue;
    }
    const { motion } = structure;
    joint.sleeveSpring = { base: { ...joint }, weight };
    if (bakePart(part, motion).some((ms) =>
      folded(mesh, poseMesh(mesh, layer, joint, sample(motion, ms), motion.leftCorrection)),
    )) {
      delete joint.sleeveSpring;
      issues.push('「' + layer.name + '」随转身起伏时会翻折，请减小跟随幅度。');
    }
  }
  // A lens is one surface in the delivery mesh. Clip the pupil and
  // highlights against the sclera before warping that surface.
  const merged = new Set<Part>();
  for (const part of parts) {
    if (part.joint.role !== 'white') continue;
    const children = parts.filter(
      (p) => (p.joint.role === 'iris' || p.joint.role === 'light') && p.joint.white === part.layer,
    );
    if (!children.length) continue;
    for (const child of children) merged.add(child);
    part.lens = children;
    const hasIris = children.some((c) => c.joint.role === 'iris');
    if (structure.motion.centerGaze && hasIris) {
      const inferred = structure.redraws.get(part.layer.id)?.fromSelection;
      const map = lensPaint(part.layer, part.map, children, true, inferred);
      const bound = bindPupil({ ...part, map });
      if (bound) {
        part.map = map;
        part.mesh = bound.mesh;
        part.joint.pupil = bound.pupil;
      }
    }
    if (!part.joint.pupil) part.map = lensPaint(part.layer, part.map, children, false);
    if (hasIris) part.joint.verticalReach = verticalReach(part);
  }
  const figure: Figure = {
    page,
    matchedLips,
    basis,
    parts: parts.filter((p) => !merged.has(p)),
    structure,
    issues,
    neck,
    changed,
    missedMasks,
  };
  const cover = face && structure.bindings.get(face.id)?.coveredEye;
  if (cover && !issues.length) {
    try {
      const shared = gripKeys(figure);
      checkCoveredMotion(figure, cover, (p) => shared.get(p.layer.id) ?? bakePart(p, structure.motion));
      checkVisibleFeatures(figure);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : '无法核对眼部遮挡。');
    }
  }
  return figure;
}

type SurfaceSource = Pick<Figure, 'page' | 'structure'>;

function positions({ mesh, layer, joint }: Part, figure: SurfaceSource, pose: Pose, z: number) {
  const xy = poseMesh(mesh, layer, joint, pose, figure.structure.motion.leftCorrection);
  const result = new Float32Array((xy.length / 2) * 3);
  const { w, h } = figure.page;
  for (let i = 0, j = 0; i < xy.length; i += 2, j += 3) {
    result[j] = (xy[i] * 2 - w) / h;
    result[j + 1] = 1 - (xy[i + 1] * 2) / h;
    result[j + 2] = z;
  }
  return result;
}

function makeMesh(part: Part, figure: SurfaceSource, z: number) {
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(part.mesh.triangles);
  geometry.setAttribute(
    'position',
    new THREE.BufferAttribute(positions(part, figure, restPose(figure.structure.motion), z), 3),
  );
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(part.mesh.uv, 2));
  const map = new THREE.CanvasTexture(part.map);
  map.colorSpace = THREE.SRGBColorSpace;
  map.flipY = false;
  const material = new THREE.MeshBasicMaterial({
    map,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  material.forceSinglePass = true;
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = part.layer.id;
  mesh.frustumCulled = false;
  mesh.renderOrder = z;
  return mesh;
}

type Surface = ReturnType<typeof makeMesh>;
function release(mesh: Surface) {
  mesh.geometry.dispose();
  mesh.material.map?.dispose();
  mesh.material.dispose();
}
const depth = (index: number, n: number) => ((index + 1) * 0.1) / n;

// Compute a stable whole-take framing from the same pose samples as GLB export.
// Keep authored coordinates intact and let the camera include motion beyond the artboard.
export function wholeTakeSpan(figure: Pick<Figure, 'page' | 'parts' | 'structure'>) {
  const {
    page,
    structure: { motion },
  } = figure;
  let span = 1;
  const times = new Set(poseTimes(motion));
  for (const { joint } of figure.parts) if (joint.breezeReview) times.add(joint.breezeReview.peakMs);
  const poses = [...times].map((ms) => sample(motion, ms));
  if (hasIdle(motion)) for (const t of [1570, 1750, 2440]) poses.push(idlePose(motion, t));
  for (const pose of poses) {
    for (const { mesh, layer, joint } of figure.parts) {
      const xy = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
      for (let i = 0; i < xy.length; i += 2) {
        span = Math.max(span, Math.abs((2 * xy[i]) / page.w - 1), Math.abs((2 * xy[i + 1]) / page.h - 1));
      }
    }
  }
  return span > 1 ? span * 1.01 : 1;
}

export class Stage {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 5);
  private meshes: Surface[] = [];
  private outlines: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>[] = [];
  private figure?: Figure;
  private overlay: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;

  constructor(private viewport: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas: viewport, alpha: true, antialias: true });
    this.camera.position.z = 2;
    this.overlay = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({
        color: 0x14dfaf,
        wireframe: true,
        transparent: true,
        opacity: 0.8,
        depthTest: false,
      }),
    );
    this.overlay.frustumCulled = false;
    this.overlay.renderOrder = 2;
  }

  load(figure: Figure, maxEdge = 4096) {
    this.scene.clear();
    this.meshes.forEach(release);
    this.outlines.forEach((m) => m.material.dispose());
    this.figure = figure;
    const { w, h } = figure.page;
    const scale = Math.min(2, Math.min(maxEdge, 4096) / Math.max(w, h));
    this.renderer.setSize(Math.round(w * scale), Math.round(h * scale), false);
    this.viewport.style.aspectRatio = w + '/' + h;
    this.camera.left = -w / h;
    this.camera.right = w / h;
    this.camera.updateProjectionMatrix();
    this.meshes = figure.parts.map((p, i) => makeMesh(p, figure, depth(i, figure.parts.length)));
    // This editing overlay follows the actual animated silhouette. It never
    // modifies the texture, the underlying mesh or the exported scene.
    this.outlines = this.meshes.map((mesh) => {
      const material = new THREE.ShaderMaterial({
        side: THREE.DoubleSide,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        uniforms: { paint: { value: mesh.material.map }, scale: { value: 1 } },
        vertexShader: `varying vec2 st;
          void main(){ st=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
        fragmentShader: `varying vec2 st;
          uniform sampler2D paint;
          uniform float scale;
          float a(vec2 p){return any(lessThan(p,vec2(0.))) || any(greaterThan(p,vec2(1.))) ? 0. : texture2D(paint,p).a;}
          void main(){
            vec2 x=dFdx(st)*scale, y=dFdy(st)*scale;
            if(a(st)<.18 || min(min(a(st+x),a(st-x)),min(a(st+y),a(st-y)))>.18) discard;
            gl_FragColor=vec4(.4,1.,.84,1.);
          }`,
      });
      const outline = new THREE.Mesh(mesh.geometry, material);
      outline.renderOrder = 1;
      outline.frustumCulled = false;
      return outline;
    });
    this.scene.add(...this.meshes, ...this.outlines, this.overlay);
  }

  // Keep the texture resolution and zoom the camera for small contact
  // areas. Selection remains in normalized, unposed author coordinates.
  view = { x: 0, y: 0, span: 1 };
  focus(target: string | Box) {
    if (!this.figure) return;
    const { page, parts } = this.figure;
    const face = parts.find((p) => p.joint.role === 'face')?.layer;
    const body = parts.find((p) => p.joint.role === 'body')?.layer;
    const selection =
      typeof target === 'object' ? target : target === 'face' ? face : target === 'chest' ? body : undefined;
    const span = selection
      ? Math.min(1, Math.max((selection.w / page.w) * 1.7, (selection.h / page.h) * 1.25))
      : target === 'page'
        ? 1
        : wholeTakeSpan(this.figure);
    const origin = (c: number) =>
      selection ? Math.max(0, Math.min(1 - span, c - span / 2)) : (1 - span) / 2;
    const x = origin(selection ? (selection.x + selection.w / 2) / page.w : 0.5);
    const y = origin(selection ? (selection.y + selection.h / 2) / page.h : 0.5);
    this.frame({ x, y, span });
  }

  frame({ x, y, span }: Stage['view']) {
    if (!this.figure) return;
    const { page } = this.figure;
    this.view = { x, y, span };
    this.camera.position.set(((2 * x + span - 1) * page.w) / page.h, 1 - 2 * y - span, 2);
    this.camera.zoom = 1 / span;
    this.camera.updateProjectionMatrix();
  }

  pick(x: number, y: number) {
    if (!this.figure) return;
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(x * 2 - 1, 1 - y * 2), this.camera);
    let backing: string | undefined;
    for (const { object, uv } of ray.intersectObjects<Surface>(this.meshes)) {
      if (backing && object.name !== backing) return backing;
      if (!object.visible || !uv) continue;
      const { layer, map, lens, joint } = this.figure.parts[this.meshes.indexOf(object)];
      const hit = (image: HTMLCanvasElement, u: number, v: number) =>
        image.getContext('2d')!.getImageData(Math.floor(u * image.width), Math.floor(v * image.height), 1, 1)
          .data[3] > 30;
      if (!hit(map, uv.x, uv.y)) continue;
      if (joint.pupil && uv.y < 0.5) {
        backing = object.name;
        continue;
      }
      const v = joint.pupil ? 1 - ((1 - uv.y) * map.height) / layer.texture.height : uv.y;
      const child = lens
        ?.slice()
        .reverse()
        .find((p) =>
          hit(
            p.map,
            (layer.x + uv.x * layer.w - p.layer.x) / p.layer.w,
            (layer.y + v * layer.h - p.layer.y) / p.layer.h,
          ),
        );
      return child?.layer.id ?? object.name;
    }
    return backing;
  }

  draw(pose: Pose, wire?: string, solo?: string, selected?: ReadonlySet<string>) {
    const f = this.figure;
    if (!f) return;
    this.overlay.visible = false;
    this.meshes.forEach((mesh, i) => {
      const part = f.parts[i];
      const attr = mesh.geometry.getAttribute('position');
      attr.array.set(positions(part, f, pose, mesh.renderOrder));
      attr.needsUpdate = true;
      mesh.geometry.boundingSphere = null;
      mesh.visible = !solo || mesh.name === solo;
      const outline = this.outlines[i];
      outline.visible = mesh.visible && !!selected?.has(mesh.name);
      if (outline.visible)
        outline.material.uniforms.scale.value =
          (1.8 * this.viewport.width) / Math.max(1, this.viewport.clientWidth);
      if (wire === mesh.name) {
        this.overlay.visible = true;
        this.overlay.geometry = mesh.geometry;
      }
    });
    this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.meshes.forEach(release);
    this.outlines.forEach((m) => m.material.dispose());
    this.overlay.material.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}

function poseTimes(clip: Structure['motion']) {
  const { closed, end } = blinkTiming(clip);
  return [
    ...new Set([
      0,
      60,
      150,
      260,
      370,
      510,
      600,
      700,
      ...(clip.closedAtRest
        ? [openingMs, closed - defaultBlinkCloseMs, closed - Math.floor(defaultBlinkCloseMs / 2), closed, duration - openingMs]
        : []),
      755,
      790,
      817,
      842,
      860,
      910,
      1030,
      end,
      end + 22,
      end + 50,
      end + 85,
      end + 130,
      end + defaultBlinkOpenMs,
      1100,
      1190,
      1270,
      1380,
      1500,
      1670,
      1780,
      1980,
      2140,
      2250,
      2370,
      2480,
      2660,
      2810,
      3010,
      duration,
    ]),
  ].sort((a, b) => a - b);
}

// Different parts have different motion extrema. Refine only intervals
// whose LINEAR reconstruction drifts more than a fraction of an artboard
// pixel. Probe between the keys too, including both sides of an inflection.
export function bakePart(part: Pick<Part, 'mesh' | 'layer' | 'joint'>, motion: Structure['motion']) {
  // Bound the sampled distance in document space to one fifth of a pixel.
  const axisTolerance = 0.2 / Math.SQRT2;
  const at = (ms: number) =>
    poseMesh(part.mesh, part.layer, part.joint, sample(motion, ms), motion.leftCorrection);
  const times = poseTimes(motion);
  // Change only the eye tracks. Other parts must keep their original
  // interpolation, even when a short blink falls between two samples.
  const timing = blinkTiming(motion);
  const retimedEye = timing.retimed && ['eye', 'white', 'iris', 'light', 'lash', 'blink'].includes(part.joint.role);
  if (retimedEye) {
    const { start, closeMs, end, openMs, opened } = timing;
    if (closeMs !== defaultBlinkCloseMs && !times.includes(start)) times.push(start);
    if (openMs !== defaultBlinkOpenMs && !times.includes(opened)) times.push(opened);
    times.sort((a, b) => a - b);
  }
  const { breeze, breezeReview } = part.joint;
  if (breeze && breezeReview && !breezeReview.issue) {
    for (const ms of [breeze.startMs, breezeReview.peakMs, breeze.endMs])
      if (!times.includes(ms)) times.push(ms);
    times.sort((a, b) => a - b);
  }
  if (motion.reduceLipOverlap && !part.joint.jaw && (part.joint.role === 'mouth' || part.joint.role === 'lips')) {
    for (const key of lipTransitionKeys(motion)) if (!times.includes(key)) times.push(key);
    times.sort((a, b) => a - b);
  }
  const result = [times[0]];
  function visit(start: number, end: number, a: Float32Array, b: Float32Array) {
    // GLB time is continuous. A one-ms transition still has a moving
    // lash and an aperture between the two integer inspection frames.
    const transition = retimedEye && (
      (timing.closeMs !== defaultBlinkCloseMs && start >= timing.start && end <= timing.closed) ||
      (timing.openMs !== defaultBlinkOpenMs && start >= timing.end && end <= timing.opened)
    );
    const midTime = (start + end) / 2;
    const middle = transition ? midTime : Math.floor(midTime);
    if (Math.fround(start / 1000) < Math.fround(middle / 1000) &&
        Math.fround(middle / 1000) < Math.fround(end / 1000)) {
      const early = (start + middle) / 2, late = (middle + end) / 2;
      for (const t of [middle, transition ? early : Math.floor(early), transition ? late : Math.ceil(late)]) {
        if (t === start || t === end) continue;
        const p = at(t),
          fraction = (t - start) / (end - start);
        if (p.some((value, i) => Math.abs(value - a[i] - (b[i] - a[i]) * fraction) > axisTolerance)) {
          const mid = t === middle ? p : at(middle);
          visit(start, middle, a, mid);
          visit(middle, end, mid, b);
          return;
        }
      }
    }
    result.push(end);
  }
  let last = at(0);
  for (let i = 1; i < times.length; i++) {
    const next = at(times[i]);
    visit(times[i - 1], times[i], last, next);
    last = next;
  }
  return result;
}

// All sides of a contact need the same LINEAR interpolation times.
// A ribbon may touch several hands or a layer following a held object.
export function gripKeys({ parts, structure }: Figure) {
  const groups: Set<string>[] = [];
  for (const { layer, joint } of parts) {
    if (!joint.grip && !joint.flex) continue;
    const ids = new Set(
      joint.grip?.flatMap(({ hand, cuff }) => [hand, cuff]) ?? joint.flex?.map((pin) => pin.target),
    );
    if (joint.role !== 'stationary') ids.add(layer.id);
    for (const id of ids) {
      const parent = structure.bindings.get(id)?.follow;
      if (parent) ids.add(parent);
    }
    for (let i = groups.length - 1; i >= 0; i--) {
      const other = groups[i];
      if (![...ids].some((id) => other.has(id))) continue;
      for (const id of other) ids.add(id);
      groups.splice(i, 1);
    }
    groups.push(ids);
  }
  const keys = new Map<string, number[]>();
  for (const ids of groups) {
    // A loose fold needs extra keys only on its own sleeve. Keep the
    // original shared trajectory of the wrist, hand and held item.
    const times = parts
      .filter((p) => ids.has(p.layer.id))
      .flatMap((p) => bakePart(p.joint.sleeveSpring ? { ...p, joint: p.joint.sleeveSpring.base } : p, structure.motion));
    const shared = [...new Set(times)].sort((a, b) => a - b);
    for (const id of ids) keys.set(id, shared);
  }
  return keys;
}

// An independently simplified track can leave the silhouette while the
// cheek follows an intermediate key. Give the eyes and fitted accessories
// the face's keys without changing the motion of the face itself.
export function surfaceKeys(figure: Figure) {
  const keys = gripKeys(figure);
  const { motion } = figure.structure;
  for (const part of figure.parts) {
    if (!part.joint.eyeSurface && !part.joint.projectedFace) continue;
    const face = figure.parts.find((p) => p.layer === part.joint.head);
    if (!face) throw new Error('缺少对应的脸部图层，请检查绑定。');
    const times = keys.get(face.layer.id) ?? bakePart(face, motion);
    keys.set(face.layer.id, times);
    const combined = new Set([...bakePart(part, motion), ...times]);
    keys.set(part.layer.id, [...combined].sort((a, b) => a - b));
  }
  return keys;
}

// Keep the named speech shape independent of the authored performance.
// Closed lips are present at rest, so their reference geometry is the
// flattened surface and the default mouthClose weight must be one.
export function bakeSurface(
  part: Part,
  f: SurfaceSource,
  z: number,
  keys?: number[],
) {
  const motion = f.structure.motion;
  // Keep the approved piecewise-linear track. New keys must add
  // just the loose material's displacement, including at the two ends.
  const calm = part.joint.sleeveSpring
    ? { ...part, joint: part.joint.sleeveSpring.base }
    : part.joint.breeze
      ? { ...part, joint: { ...part.joint, breeze: undefined, held: undefined } }
      : undefined;
  const prior = calm && (keys ?? bakePart(calm, motion));
  let times = !calm && keys ? keys : bakePart(part, motion);
  if (prior) times = [...new Set([...times, ...prior])].sort((a, b) => a - b);
  const mesh = makeMesh(part, f, z);
  const geometry = mesh.geometry;
  geometry.morphTargetsRelative = true;
  const base = geometry.getAttribute('position').array;
  const role = part.joint.role;
  const { retimed, start, closed, end, opened } = blinkTiming(motion);
  if (retimed && motion.blink === 1 && (role === 'white' || role === 'eye')) {
    // A head key close to the hold can round a slowly moving aperture
    // completely flat in Float32. Such a key would extend the hold.
    // Let LINEAR interpolate to the first distinct shape on either side.
    const vertices = part.mesh.triangles;
    times = times.filter((ms) => {
      if (!(ms > start && ms < closed) && !(ms > end && ms < opened)) return true;
      const xyz = positions(part, f, sample(motion, ms), z);
      return vertices.some((v) => xyz[v * 3 + 1] !== xyz[vertices[0] * 3 + 1]);
    });
  }
  // Both edges of an already open smile follow jawOpen. A second,
  // independently timed mouthClose would tear them apart during speech.
  const speech = part.joint.jaw ? 'mouth' : role === 'lips' || role === 'mouth' ? role : null;
  let delta: Float32Array | undefined;
  if (speech) {
    const open = positions(part, f, { ...restPose(motion), mouth: 1 }, z);
    delta = new Float32Array(base.length);
    for (let i = 0; i < base.length; i++) {
      delta[i] = speech === 'lips' ? base[i] - open[i] : open[i] - base[i];
      if (speech === 'lips') base[i] = open[i];
    }
  }
  const count = times.length - 2;
  const stride = count + Number(!!speech);
  const weights = new Float32Array(times.length * stride);
  const targets: THREE.BufferAttribute[] = [];
  for (const [frame, ms] of times.entries()) {
    const pose = sample(motion, ms);
    const amount = part.joint.jaw ? pose.mouth : speech ? mouthWeight(speech, pose) : 0;
    if (speech) weights[frame * stride + count] = amount;
    if (frame === 0 || frame === times.length - 1) continue;
    weights[frame * stride + frame - 1] = 1;
    const p = positions(part, f, pose, z);
    if (calm && prior && !prior.includes(ms)) {
      const i = prior.findIndex((t) => t > ms);
      const a = prior[i - 1],
        b = prior[i];
      const start = positions(calm, f, sample(motion, a), z);
      const end = positions(calm, f, sample(motion, b), z);
      const raw = positions(calm, f, pose, z);
      const u = (ms - a) / (b - a);
      for (let k = 0; k < p.length; k++) p[k] += start[k] + (end[k] - start[k]) * u - raw[k];
    }
    // Listening adds the exact per-layer aperture back during interpolation.
    for (let k = 0; k < p.length; k++) p[k] -= base[k] + (delta ? delta[k] * amount : 0);
    const attr = new THREE.BufferAttribute(p, 3);
    attr.name = 't' + ms;
    targets.push(attr);
  }
  if (delta) {
    const attr = new THREE.BufferAttribute(delta, 3);
    attr.name = speech === 'lips' ? 'mouthClose' : 'jawOpen';
    targets.push(attr);
  }
  geometry.morphAttributes.position = targets;
  mesh.updateMorphTargets();
  if (speech) mesh.morphTargetInfluences![count] = mouthWeight(speech, restPose(motion));
  const track = new THREE.NumberKeyframeTrack(
    mesh.name + '.morphTargetInfluences',
    times.map((t) => t / 1000),
    weights,
  );
  return { mesh, track };
}

// Rasterize the finished surfaces at rest, independent of selection, camera
// and playback. Sample twice the output size to keep narrow strokes legible.
function cover(f: Figure) {
  const size = 1024;
  const side = Math.max(f.page.w, f.page.h);
  const frame = { x: (f.page.w - side) / 2, y: (f.page.h - side) / 2, w: side, h: side };
  const painted = new Uint16Array(size * size);
  const result = new ImageData(size, size);
  const dest = result.data;
  const pose = restPose(f.structure.motion);
  for (const [i, part] of f.parts.entries()) {
    const { mesh, layer, joint, map } = part;
    const xy = poseMesh(mesh, layer, joint, pose, f.structure.motion.leftCorrection);
    const image = pixels(map);
    const src = image.data;
    rasterize(
      { mesh, xy, image },
      frame,
      size,
      size,
      (index, source) => {
        // Shared triangle edges paint once per surface. A moving iris and
        // its backing have distinct surfaces in the same draw call.
        const pupil = joint.pupil && source >= (image.height - layer.texture.height) * image.width;
        const surface = 2 * i + (pupil ? 2 : 1);
        if (painted[index] === surface) return;
        painted[index] = surface;
        const d = 4 * index,
          s = 4 * source;
        const alpha = src[s + 3],
          behind = dest[d + 3] * (1 - alpha / 255);
        for (let c = 0; c < 3; c++)
          dest[d + c] = (src[s + c] * alpha + dest[d + c] * behind) / (alpha + behind);
        dest[d + 3] = alpha + behind;
      },
      1,
    );
  }
  const full = canvas(size, size),
    small = canvas(size / 2, size / 2);
  // Keep both sides of the thumbnail downscale on the CPU. GPU rounding
  // can change the exported GLB digest even when the artwork is identical.
  full.getContext('2d', { willReadFrequently: true })!.putImageData(result, 0, 0);
  small.getContext('2d', { willReadFrequently: true })!.drawImage(full, 0, 0, small.width, small.height);
  return Uint8Array.from(atob(small.toDataURL('image/png').split(',')[1]), (c) => c.charCodeAt(0));
}

const glbLimit = 64 * 1024 * 1024;

export function deliveryTracks(f: Figure, scene: THREE.Scene, cropToPage: boolean) {
  const keys = surfaceKeys(f);
  const idle: THREE.NumberKeyframeTrack[] = [];
  let remaining = glbLimit;
  const tracks = f.parts.map((part, i) => {
    const z = depth(i, f.parts.length);
    const { mesh, track } = bakeSurface(part, f, z, keys.get(part.layer.id));
    scene.add(mesh);
    const active = hasIdle(f.structure.motion);
    const eye = ['eye', 'white', 'iris', 'light', 'lash', 'blink'].includes(part.joint.role);
    const shapes = active
      ? idleShapes(f.structure.motion, eye, f.page.h, (pose) => positions(part, f, pose, z))
      : [];
    if (cropToPage) remaining -= cropBakedSurface(mesh, track, f.page, remaining, shapes);
    if (active) {
      const extra = appendIdle(mesh, track, shapes);
      remaining -= extra.values.byteLength + extra.times.byteLength +
        shapes.length * (mesh.geometry.attributes.position.array.byteLength + 4 * track.times.length);
      if (remaining < 0) throw new Error('含待机动作的文件超出 64 MiB，请缩小原画后再导出。');
      idle.push(extra);
    }
    return track;
  });
  const clips = [new THREE.AnimationClip('Listening', duration / 1000, tracks)];
  if (idle.length) clips.push(new THREE.AnimationClip('Idle', -1, idle));
  return clips;
}

export async function exportGLB(f: Figure, { cropToPage = false } = {}) {
  if (f.issues.length) throw new Error('请先修复绑定后再交付：' + f.issues.join('、'));
  const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js');
  const scene = new THREE.Scene();
  try {
    const animations = deliveryTracks(f, scene, cropToPage);
    const result = await new GLTFExporter().parseAsync(scene, { binary: true, animations });
    if (!(result instanceof ArrayBuffer)) throw new Error('无法生成独立 GLB');
    return finishTextures(result, cover(f));
  } finally {
    for (const child of scene.children) release(child as Surface);
  }
}

// GLTFExporter appends its PNG buffers in callback completion order, so
// identical takes can otherwise acquire different content hashes. Keep the
// mesh data intact and write textures in image order, excluding padding
// after IEND from each view length.
export function finishTextures(result: ArrayBuffer, thumbnail: Uint8Array) {
  const bytes = new Uint8Array(result);
  const doc = parseGLB(bytes) as {
    images: { bufferView: number; mimeType: string; name?: string }[];
    buffers: { byteLength: number }[];
    bufferViews: { buffer: number; byteOffset: number; byteLength: number }[];
  };
  const jsonLength = new DataView(result).getUint32(12, true);
  const dataStart = 28 + jsonLength;
  const first = doc.bufferViews.length - doc.images.length;
  const images = doc.images.map((img) => {
    if (img.bufferView < first) throw new Error('纹理布局与网格重叠');
    const view = doc.bufferViews[img.bufferView];
    const png = new DataView(result, dataStart + view.byteOffset, view.byteLength);
    let length = view.byteLength;
    while (length > view.byteLength - 3 && !png.getUint8(length - 1)) length--;
    if (png.getUint32(length - 8) !== 0x49454e44 || png.getUint32(length - 4) !== 0xae426082)
      throw new Error('纹理编码不完整');
    return { view, content: bytes.subarray(png.byteOffset, png.byteOffset + length) };
  });
  const meshLength = doc.bufferViews[first].byteOffset;
  let offset = meshLength;
  for (const [i, { view, content }] of images.entries()) {
    doc.images[i].bufferView = first + i;
    doc.bufferViews[first + i] = { ...view, byteOffset: offset, byteLength: content.length };
    offset += Math.ceil(content.length / 4) * 4;
  }
  if (dataStart + offset !== bytes.length) throw new Error('纹理数据与文件长度不符');
  const thumbnailOffset = offset;
  doc.images.push({ name: 'thumbnail', mimeType: 'image/png', bufferView: doc.bufferViews.length });
  doc.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: thumbnail.length });
  offset += Math.ceil(thumbnail.length / 4) * 4;
  doc.buffers[0].byteLength = offset;
  const json = new TextEncoder().encode(JSON.stringify(doc));
  const padded = Math.ceil(json.length / 4) * 4;
  if (28 + padded + offset > glbLimit)
    throw new Error('含封面的 GLB 超过 64 MiB，请缩小原画后再导出。');
  const aligned = new Uint8Array(28 + padded + offset);
  aligned.set(bytes.subarray(0, 20));
  const header = new DataView(aligned.buffer);
  header.setUint32(8, aligned.length, true);
  header.setUint32(12, padded, true);
  aligned.fill(0x20, 20, 20 + padded);
  aligned.set(json, 20);
  aligned.set(bytes.subarray(dataStart - 8, dataStart + meshLength), 20 + padded);
  header.setUint32(20 + padded, offset, true);
  for (const [i, { content }] of images.entries())
    aligned.set(content, 28 + padded + doc.bufferViews[first + i].byteOffset);
  aligned.set(thumbnail, 28 + padded + thumbnailOffset);
  return aligned.buffer;
}
