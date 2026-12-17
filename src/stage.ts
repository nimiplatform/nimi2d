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
import type { Motion } from './project';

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
  const manager = vrm.expressionManager;
  manager?.setValue('blink', frame.blink);
  manager?.setValue('aa', aa);
  const smile = relaxSmile ? happy * (1 - frame.blink) * (1 - aa) : happy;
  manager?.setValue('happy', smile);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);
  const eyelids =
    manager?.getExpression('blink')?.binds.filter((b) => b instanceof VRMExpressionMorphTargetBind) ?? [];
  const weights = eyelids.flatMap((b) => b.primitives.map((mesh) => mesh.morphTargetInfluences?.[b.index] ?? 0));
  return { ...frame, smile, blinkMorph: Math.max(0, ...weights) };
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
