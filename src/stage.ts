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
import { atTime } from './motion';
import type { Body } from './glb';
import { conflict, type Motion, type Suggestion } from './project';

function setExpressions(vrm: VRM, blink: number, happy: number, aa: number, relaxSmile: boolean) {
  const manager = vrm.expressionManager;
  const smile = relaxSmile ? happy * (1 - blink) * (1 - aa) : happy;
  manager?.setValue('blink', blink);
  manager?.setValue('aa', aa);
  manager?.setValue('happy', smile);
  return smile;
}

function eyelidWeights(vrm: VRM) {
  const eyelids =
    vrm.expressionManager
      ?.getExpression('blink')
      ?.binds.filter((b) => b instanceof VRMExpressionMorphTargetBind) ?? [];
  return eyelids.flatMap((b) => b.primitives.map((mesh) => mesh.morphTargetInfluences?.[b.index] ?? 0));
}

type Overlay = { happy: number; aa: number; relaxSmile: boolean };

export function headEffect(pose: ReturnType<typeof atTime>) {
  if (Math.abs(pose.headAssist) < 0.005) return '';
  const direction = pose.head < 0 ? '抬头' : '低头';
  return `相对躯干实际${direction} ${Math.abs(pose.head).toFixed(2)}°`;
}

// Measure the blink's own contribution, even if a smile uses the same morph target.
function visibleBlink(vrm: VRM, weight: number, overlay: Overlay) {
  const manager = vrm.expressionManager;
  if (!manager) return false;
  const blink = manager.getValue('blink') ?? 0;
  const happy = manager.getValue('happy') ?? 0;
  const aa = manager.getValue('aa') ?? 0;
  try {
    setExpressions(vrm, weight, overlay.happy, overlay.aa, overlay.relaxSmile);
    manager.update();
    const closed = eyelidWeights(vrm);
    manager.setValue('blink', 0);
    manager.update();
    return eyelidWeights(vrm).some((rest, i) => closed[i] > rest);
  } finally {
    setExpressions(vrm, blink, happy, aa, false);
    manager.update();
  }
}

export function reviewChanges(
  vrm: VRM,
  body: Body,
  motion: Motion,
  candidate: Suggestion,
  selected: number[],
  overlay: Overlay,
) {
  const lean = selected.map((i) => candidate.changes[i]).find((op) => op.kind === 'lean')?.value ?? motion.lean;
  return candidate.changes.map((op) => {
    const warning = conflict(motion, candidate, op);
    if (warning) return warning;
    if (op.kind === 'nod') {
      const effect = headEffect(atTime(body, { ...motion, lean, nod: op.value }, motion.enter));
      if (effect) return `为保持注视，${effect}。请调整前倾或目标高度后对照。`;
    }
    const blink =
      op.kind === 'hold' ? motion.blinks.find((b) => b.id === op.id) : op.kind === 'insert' ? op.blink : null;
    if (blink && !visibleBlink(vrm, blink.weight, overlay))
      return '当前预览看不到这次眨眼。请核对力度、笑容和口型，或勾选「眨眼或讲话时减轻笑容」再对照。';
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
  const smile = setExpressions(vrm, frame.blink, happy, aa, relaxSmile);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);
  return { ...frame, smile, blinkMorph: Math.max(0, ...eyelidWeights(vrm)) };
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
  const movesEyelids = vrm?.expressionManager?.getExpression('blink')?.binds.some((bind) => {
    if (!(bind instanceof VRMExpressionMorphTargetBind) || bind.weight <= 0) return false;
    return bind.primitives.some((mesh) => {
      const offsets = mesh.geometry.morphAttributes.position?.[bind.index];
      if (!offsets || offsets.count !== mesh.geometry.getAttribute('position').count) return false;
      for (let i = 0; i < offsets.count; i++) {
        const delta = Math.hypot(offsets.getX(i), offsets.getY(i), offsets.getZ(i));
        if (Number.isFinite(delta) && delta > 0) return true;
      }
      return false;
    });
  });
  if (!vrm || !movesEyelids || !vrm.lookAt) {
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
