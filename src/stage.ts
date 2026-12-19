import {
  WebGLRenderer,
  Scene,
  PerspectiveCamera,
  DirectionalLight,
  HemisphereLight,
  MathUtils,
  LoadingManager,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRM, VRMExpressionMorphTargetBind, VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import {
  atTime,
  expressionAt,
  expressionOverlap,
  unavailableExpression,
  type ExpressionSupport,
} from './motion';
import type { Body } from './glb';
import {
  conflict,
  endOf,
  expressionEnd,
  faceLabel,
  proposedBlink,
  type Blink,
  type Expression,
  type Motion,
  type Suggestion,
  type Preset,
} from './project';

type Overlay = { happy: number; aa: number; relaxSmile: boolean };
type Weights = Record<'blink' | Preset, number>;

function mix(frame: Weights, overlay: Overlay): Weights {
  const aa = Math.max(frame.aa, overlay.aa);
  const happy = overlay.relaxSmile ? overlay.happy * (1 - frame.blink) * (1 - aa) : overlay.happy;
  return { blink: frame.blink, aa, happy: Math.max(frame.happy, happy) };
}

function setExpressions(vrm: VRM, values: Weights) {
  const manager = vrm.expressionManager;
  for (const preset of ['blink', 'aa', 'happy'] as const) manager?.setValue(preset, values[preset]);
}
function expressionWeights(vrm: VRM, preset: keyof Weights) {
  const bindings = vrm.expressionManager?.getExpression(preset)?.binds ?? [];
  return bindings.flatMap((bind) =>
    bind instanceof VRMExpressionMorphTargetBind
      ? bind.primitives.map((mesh) => mesh.morphTargetInfluences?.[bind.index] ?? 0)
      : [],
  );
}

const headPrecision = 0.005;
export function headEffect(pose: ReturnType<typeof atTime>) {
  if (Math.abs(pose.headAssist) < headPrecision) return '';
  const direction = pose.head < 0 ? '抬头' : '低头';
  return `相对躯干实际${direction} ${Math.abs(pose.head).toFixed(2)}°`;
}

export function lockedGaze(frame: ReturnType<typeof atTime>) {
  const effect = headEffect(frame);
  const error = Math.abs(frame.error);
  return {
    warning: !!effect || error > 0.1,
    text: `已锁定 · 此刻偏离目标 ${error.toFixed(2)}°` + (effect ? ' · ' + effect : ''),
  };
}

// Isolate the selected preset's own contribution, even when more than
// one expression participates in the same physical morph.
function contributes(vrm: VRM, preset: keyof Weights, weights: Weights) {
  const manager = vrm.expressionManager;
  if (!manager) return false;
  const before = {
    blink: manager.getValue('blink') ?? 0,
    happy: manager.getValue('happy') ?? 0,
    aa: manager.getValue('aa') ?? 0,
  };
  try {
    setExpressions(vrm, weights);
    manager.update();
    const applied = expressionWeights(vrm, preset);
    manager.setValue(preset, 0);
    manager.update();
    return expressionWeights(vrm, preset).some((rest, i) => applied[i] > rest);
  } finally {
    setExpressions(vrm, before);
    manager.update();
  }
}

// A VRM may declare no override and still move the same eyelid or lip
// vertices twice. Compare offsets on the same primitive, not preset names.
function smileMoves(vrm: VRM, target: 'blink' | 'aa') {
  const binds = (key: keyof Weights) =>
    (vrm.expressionManager?.getExpression(key)?.binds ?? []).filter(
      (bind): bind is VRMExpressionMorphTargetBind =>
        bind instanceof VRMExpressionMorphTargetBind && bind.weight > 0,
    );
  const smile = binds('happy');
  for (const part of binds(target)) {
    for (const mesh of part.primitives) {
      const offsets = mesh.geometry.morphAttributes.position;
      const a = offsets?.[part.index];
      if (!a) continue;
      for (const joy of smile) {
        const b = offsets[joy.index];
        if (!b || !joy.primitives.includes(mesh)) continue;
        for (let i = 0; i < a.count; i++) {
          // VRM offsets are in metres. Ignore numerical noise below 0.1 mm.
          if (
            Math.hypot(a.getX(i), a.getY(i), a.getZ(i)) * part.weight > 0.0001 &&
            Math.hypot(b.getX(i), b.getY(i), b.getZ(i)) * joy.weight > 0.0001
          )
            return true;
        }
      }
    }
  }
  return false;
}

// A preset can move vertices alone and disappear entirely in a mix.
// Probe the actual contribution in the authored holds before auto-approval.
function visibleHold(vrm: VRM, body: Body, motion: Motion, e: Expression) {
  const start = e.start + e.enter, end = start + e.hold;
  const visible = (t: number) => {
    const frame = expressionAt(body, motion, t);
    return frame[e.preset] > 0 && contributes(vrm, e.preset, frame);
  };
  if (visible(start) || visible(end) || visible((start + end) / 2)) return true;
  // The three probes can all coincide with different blinks. Also look
  // between strokes before concluding that the hold disappeared.
  const times = new Set([start, end]);
  for (const b of motion.blinks) {
    for (const t of [b.start, b.start + b.close, endOf(b) - b.open, endOf(b)])
      if (t > start && t < end) times.add(t);
  }
  for (const c of motion.expressions ?? []) {
    for (const t of [c.start, c.start + c.enter, expressionEnd(c) - c.leave, expressionEnd(c)])
      if (t > start && t < end) times.add(t);
  }
  const ordered = [...times].sort((a, b) => a - b);
  return ordered.some((t, i) => i && (visible(t) || visible((ordered[i - 1] + t) / 2)));
}
function hiddenHold(e: Expression) {
  return e.start + ' ms 的' + faceLabel[e.preset] + '保持段未测到有效形变，请核对强度与重叠。';
}

export function expressionReview(vrm: VRM, body: Body, motion: Motion) {
  if (!motion.expressions?.length) return '';
  const unavailable = unavailableExpression(body, motion, expressionSupport(vrm));
  const hidden = !unavailable && motion.expressions.find((e) => !visibleHold(vrm, body, motion, e));
  const issue = hidden ? hiddenHold(hidden) : unavailable;
  return issue + expressionOverlap(body, motion, (target) => smileMoves(vrm, target));
}
export function reviewChanges(
  vrm: VRM,
  body: Body,
  motion: Motion,
  candidate: Suggestion,
  selected: number[],
  overlay: Overlay,
) {
  const missing = motion.expressions?.length ? unavailableExpression(body, motion, expressionSupport(vrm)) : '';
  const choices = selected.map((i) => candidate.changes[i]);
  const lean = choices.find((op) => op.kind === 'lean')?.value ?? motion.lean;
  const blinks = new Map(motion.blinks.map((b) => [b.id, b]));
  for (const choice of choices) {
    const blink = proposedBlink(motion, choice);
    if (blink) blinks.set(blink.id, blink);
  }
  const checked = { ...motion, blinks: [...blinks.values()] };
  const replace = (id: string, blink?: Blink) => {
    const next = new Map(blinks);
    if (blink) next.set(id, blink);
    else next.delete(id);
    return { ...motion, blinks: [...next.values()] };
  };
  const hidden = (m: Motion) => m.expressions?.filter((e) => !visibleHold(vrm, body, m, e)) ?? [];
  const suppressed = missing ? [] : hidden(checked);
  return candidate.changes.map((op, i) => {
    const warning = conflict(motion, candidate, op, choices);
    if (warning || missing) return warning || missing;
    const proposed = proposedBlink(motion, op);
    const m = proposed && !selected.includes(i) ? replace(proposed.id, proposed) : checked;
    const muted = m === checked ? suppressed : hidden(m);
    if (proposed && muted.length) {
      // Keep the other choices fixed to attribute a lost hold to this blink.
      // An unchecked item still needs its own warning before selection.
      const before = m === checked
        ? replace(proposed.id, motion.blinks.find((b) => b.id === proposed.id))
        : checked;
      const lost = muted.find((e) => visibleHold(vrm, body, before, e));
      if (lost) return `这次眨眼可能盖住 ${lost.start} ms 的${faceLabel[lost.preset]}，请先对照。`;
    }
    const unresolved = muted.find((e) => !visibleHold(vrm, body, motion, e));
    if (unresolved) return hiddenHold(unresolved);
    if (op.kind === 'nod') {
      const effect = headEffect(atTime(body, { ...motion, lean, nod: op.value }, motion.enter));
      if (effect) return `为保持注视，${effect}。请调整前倾或目标高度后对照。`;
    }
    if (
      op.kind === 'lean' &&
      (motion.nod !== candidate.base.motion.nod || motion.targetCm !== candidate.base.motion.targetCm) &&
      !choices.some((c) => c.kind === 'nod' && c.value !== motion.nod)
    ) {
      const before = atTime(body, motion, motion.enter);
      const after = atTime(body, { ...motion, lean: op.value }, motion.enter);
      if (Math.abs(after.headAssist) - Math.abs(before.headAssist) >= headPrecision)
        return `这次前倾会改变你刚调过的姿态。为保持注视，${headEffect(after)}。请先对照。`;
    }
    if (proposed) {
      const start = proposed.start + proposed.close,
        end = start + proposed.hold;
      const times = new Set([start, (start + end) / 2, end]);
      for (const e of m.expressions ?? []) {
        for (const t of [e.start + e.enter, e.start + e.enter + e.hold])
          if (t > start && t < end) times.add(t);
      }
      for (const t of times) {
        const frame = expressionAt(body, m, t);
        const weights = mix(frame, overlay);
        if (!contributes(vrm, 'blink', weights))
          return '当前预览看不到这次眨眼。请核对力度、笑容和口型，或减轻笑容后再对照。';
        if (!weights.happy || !contributes(vrm, 'happy', weights)) continue;
        if (body.preset?.happy?.overrideBlink === 'blend')
          return '笑容在这次眨眼期间会减弱闭眼效果，请确认重叠区间或开启补偿。';
        if (smileMoves(vrm, 'blink')) return '笑容也会牵动眼皮。请检查这次眨眼，或在闭眼时减弱笑容。';
      }
    }
    return null;
  });
}

export function poseModel(
  vrm: VRM,
  body: Body,
  m: Motion,
  ms: number,
  happy: number,
  aa: number,
  relaxSmile: boolean,
) {
  const frame = atTime(body, m, ms);
  const h = vrm.humanoid;
  h.getNormalizedBoneNode('spine')!.rotation.x = MathUtils.degToRad(frame.spine);
  h.getNormalizedBoneNode('head')!.rotation.x = MathUtils.degToRad(frame.head);
  h.getNormalizedBoneNode('leftUpperArm')!.rotation.z = -1.24;
  h.getNormalizedBoneNode('rightUpperArm')!.rotation.z = 1.24;
  if (vrm.lookAt) {
    vrm.lookAt.autoUpdate = false;
    vrm.lookAt.pitch = frame.input;
  }
  const combined = mix(frame, { happy, aa, relaxSmile });
  setExpressions(vrm, combined);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);
  return {
    ...frame,
    smile: combined.happy,
    happyMorph: Math.max(0, ...expressionWeights(vrm, 'happy')),
    aaMorph: Math.max(0, ...expressionWeights(vrm, 'aa')),
    blinkMorph: Math.max(0, ...expressionWeights(vrm, 'blink')),
  };
}

function hasDisplacement(vrm: VRM, preset: 'blink' | 'happy' | 'aa') {
  return !!vrm.expressionManager?.getExpression(preset)?.binds.some((bind) => {
    if (!(bind instanceof VRMExpressionMorphTargetBind) || bind.weight <= 0) return false;
    return bind.primitives.some((mesh) => {
      const offsets = mesh.geometry.morphAttributes.position?.[bind.index];
      if (!offsets || offsets.count !== mesh.geometry.getAttribute('position').count) return false;
      for (let i = 0; i < offsets.count; i++) {
        const d = Math.hypot(offsets.getX(i), offsets.getY(i), offsets.getZ(i));
        if (Number.isFinite(d) && d > 0) return true;
      }
      return false;
    });
  });
}

export function expressionSupport(vrm: VRM): ExpressionSupport {
  const moves = (preset: Preset) =>
    hasDisplacement(vrm, preset) && contributes(vrm, preset, { blink: 0, happy: 0, aa: 0, [preset]: 1 });
  return { happy: moves('happy'), aa: moves('aa') };
}

export async function loadModel(bytes: Uint8Array<ArrayBuffer>) {
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (!url.startsWith('blob:')) throw new Error('仅能使用模型内嵌的资源。');
    return url;
  });
  const loader = new GLTFLoader(manager).register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.parseAsync(bytes.buffer, '');
  const vrm = gltf.userData.vrm as VRM | undefined;
  if (!vrm || !hasDisplacement(vrm, 'blink') || !vrm.lookAt) {
    VRMUtils.deepDispose(gltf.scene);
    throw new Error('无法加载有实际位移的眨眼绑定或注视控制。');
  }
  return vrm;
}

export class Stage {
  readonly renderer = new WebGLRenderer({ alpha: true, antialias: true });
  private scene = new Scene();
  private camera = new PerspectiveCamera(30, 1, 0.01, 30);
  private observer: ResizeObserver;
  private vrm?: VRM;
  private body?: Body;
  private state?: {
    baseline?: Motion;
    motion: Motion;
    ms: number;
    happy: number;
    aa: number;
    relaxSmile: boolean;
  };
  private distance = 1.35;
  private yaw = 0;
  private height = 0;
  constructor(private mount: HTMLElement) {
    const canvas = this.renderer.domElement;
    const light = new DirectionalLight(0xfff7ed, 1.6);
    light.position.set(1, 2, 3);
    this.scene.add(new HemisphereLight(0xfff9f4, 0xe5e7ff, 1.2), light);
    canvas.setAttribute('aria-label', '角色动作预览');
    mount.append(canvas);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.observer = new ResizeObserver(() => {
      if (!mount.clientWidth || !mount.clientHeight) return;
      this.renderer.setSize(mount.clientWidth, mount.clientHeight);
      this.render();
    });
    this.observer.observe(mount);
    canvas.addEventListener('pointerdown', (e) => canvas.setPointerCapture(e.pointerId));
    canvas.addEventListener('pointermove', (e) => {
      if (!canvas.hasPointerCapture(e.pointerId)) return;
      this.yaw -= e.movementX * 0.008;
      this.height = MathUtils.clamp(this.height + e.movementY * 0.001, -1.5, 0.4);
      this.render();
    });
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.distance = MathUtils.clamp(this.distance * Math.exp(e.deltaY * 0.002), 0.45, 5);
        this.render();
      },
      { passive: false },
    );
  }
  set(vrm: VRM, body: Body) {
    this.clear();
    this.vrm = vrm;
    this.body = body;
    this.scene.add(vrm.scene);
    this.reset();
  }
  reset() {
    this.distance = 1.35;
    this.yaw = 0;
    this.height = 0;
    this.render();
  }
  show(motion: Motion, ms: number, happy: number, aa: number, relaxSmile: boolean, baseline?: Motion) {
    this.state = { motion, ms, happy, aa, relaxSmile, baseline };
    return this.render();
  }
  private render() {
    if (!this.vrm || !this.body || !this.state) return;
    const { motion, ms, happy, aa, relaxSmile, baseline } = this.state;
    const width = this.mount.clientWidth,
      height = this.mount.clientHeight;
    if (!width || !height) return;
    const half = baseline ? Math.floor(width / 2) : 0;
    const aspect = (width - half) / height;
    if (this.camera.aspect !== aspect) {
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
    }
    const y = (this.body.eye ?? this.body.head).y + this.height - 0.1;
    this.camera.position.set(Math.sin(this.yaw) * this.distance, y, Math.cos(this.yaw) * this.distance);
    this.camera.lookAt(0, y, 0);
    this.renderer.setScissorTest(!!baseline);
    if (baseline) {
      poseModel(this.vrm, this.body, baseline, Math.min(ms, baseline.duration), happy, aa, relaxSmile);
      this.renderer.setViewport(0, 0, half, height);
      this.renderer.setScissor(0, 0, half, height);
      this.renderer.render(this.scene, this.camera);
    }
    const frame = poseModel(this.vrm, this.body, motion, ms, happy, aa, relaxSmile);
    this.renderer.setViewport(half, 0, width - half, height);
    this.renderer.setScissor(half, 0, width - half, height);
    this.renderer.render(this.scene, this.camera);
    this.renderer.setScissorTest(false);
    return frame;
  }
  clear() {
    if (this.vrm) {
      this.scene.remove(this.vrm.scene);
      VRMUtils.deepDispose(this.vrm.scene);
    }
    this.vrm = undefined;
    this.body = undefined;
    this.state = undefined;
    this.renderer.clear();
  }
  close() {
    this.observer.disconnect();
    this.clear();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
