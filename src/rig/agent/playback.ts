import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { parseGLB } from '../../glb';
import { canvas, pixels } from '../artwork';
import { blinkTiming, duration, eyeTimes, mouthReviewTime, openingMs, poseMesh, sample, supportsSway, type Motion } from '../rig';
import type { Figure } from '../stage';
import { hasIdle, idleDuration } from '../idle';
import { compositionStrip } from './contacts';

const cell = 384,
  bodyHeight = 318,
  faceHeight = 216,
  rowHeight = 560,
  pixelTolerance = 0.001;
export const referenceWindow = { width: cell, height: 640 };

// The delivered surfaces have independent LINEAR morph tracks. A vertex
// can be furthest from its initial position only at one of its own keys.
export function measureMotion(
  scene: THREE.Group,
  clip: THREE.AnimationClip,
  meshes: THREE.Mesh[],
  height: number,
  name: 'Listening' | 'Idle' = 'Listening',
) {
  const idle = name === 'Idle';
  if (!clip || clip.name !== name || Math.abs(clip.duration * 1000 - (idle ? idleDuration : duration)) > 0.01)
    throw new Error(idle ? '缺少完整的待机动画。' : '缺少完整的倾听动画。');
  const tracks = new Map(clip.tracks.map((track) => [track.name, track]));
  if (tracks.size !== meshes.length || clip.tracks.length !== meshes.length)
    throw new Error('交付的动画轨道与图层数量不符。');
  const keys = meshes.map((mesh) => {
    const track = tracks.get(mesh.name + '.morphTargetInfluences');
    if (
      !track ||
      !mesh.morphTargetInfluences ||
      track.getValueSize() !== mesh.morphTargetInfluences.length ||
      track.getInterpolation() !== THREE.InterpolateLinear ||
      track.times[0] !== 0 ||
      track.times.at(-1) !== Math.fround(clip.duration) ||
      (idle && mesh.morphTargetInfluences.some((weight, i) => track.values[i] !== weight)) ||
      !track.validate()
    )
      throw new Error('图层的动画轨道不完整。');
    return track.times;
  });
  const mixer = new THREE.AnimationMixer(scene);
  const action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  const seek = (seconds: number) => {
    if (!action.isScheduled()) action.play();
    action.paused = false;
    mixer.setTime(seconds);
    scene.updateMatrixWorld(true);
  };
  let maxTravelPx = 0,
    returnErrorPx = 0;
  const bounds = meshes.map((mesh, index) => {
    const box = new THREE.Box3();
    const point = new THREE.Vector3();
    // The authoring mesh keeps some unused vertices around holes.
    const vertices = mesh.geometry.index
      ? [...new Set(mesh.geometry.index.array)]
      : Array.from({ length: mesh.geometry.attributes.position.count }, (_, i) => i);
    const start = new Float64Array(vertices.length * 2);
    for (const time of keys[index]) {
      seek(time);
      for (let i = 0; i < start.length / 2; ++i) {
        mesh.getVertexPosition(vertices[i], point).applyMatrix4(mesh.matrixWorld);
        box.expandByPoint(point);
        if (time === 0) {
          start[i * 2] = point.x;
          start[i * 2 + 1] = point.y;
          continue;
        }
        const shift = (Math.hypot(point.x - start[i * 2], point.y - start[i * 2 + 1]) * height) / 2;
        maxTravelPx = Math.max(maxTravelPx, shift);
        if (time === Math.fround(clip.duration)) returnErrorPx = Math.max(returnErrorPx, shift);
      }
    }
    return box;
  });
  if (!Number.isFinite(maxTravelPx) || maxTravelPx === 0) throw new Error('交付的网格没有有效位移。');
  if (returnErrorPx > pixelTolerance)
    throw new Error(idle ? '待机循环末尾没有回正。' : '倾听动画结束时没有回到开始姿态。');
  return { seek, bounds, maxTravelPx, returnErrorPx, stop: () => mixer.stopAllAction() };
}

// A blink setting alone cannot establish that either lid closes. Check
// the reopened LINEAR track at each key in the hold and on both sides.
// When all its vertices share a height at adjacent keys the aperture also
// stays flat between them. Require an actual visible lid in the face crop.
export function deliveredBlinkHold(
  figure: Figure,
  clip: THREE.AnimationClip,
  layers: { id: string; pixels: number[]; mesh: THREE.Mesh }[],
  seek: (seconds: number) => void,
): number | null {
  const { motion } = figure.structure;
  if (motion.blink !== 1) return null;
  const { closed: start, end } = blinkTiming(motion);
  const open = motion.closedAtRest ? eyeTimes(motion).indexOf(openingMs) : 0,
    closed = motion.closedAtRest ? 3 : 2;
  const eyes = figure.parts.filter(({ joint }) => joint.role === 'white' || joint.role === 'eye');
  if (!eyes.length) return null;
  const point = new THREE.Vector3();
  for (const { layer, joint } of eyes) {
    const eye = layers.find((p) => p.id === layer.id);
    const lid = layers.find((p) => p.id === joint.closed?.id);
    if (!eye || !lid || !eye.pixels[open] || eye.pixels[closed] !== 0 || !lid.pixels[closed]) return null;
    const { mesh } = eye;
    const times = clip.tracks.find((t) => t.name === mesh.name + '.morphTargetInfluences')?.times;
    if (!times || !mesh.geometry.index) return null;
    const first = times.indexOf(Math.fround(start / 1000));
    const last = times.indexOf(Math.fround(end / 1000));
    if (first < 1 || last <= first || last + 1 >= times.length) return null;
    const vertices = [...new Set(mesh.geometry.index.array)];
    let closedHeight = 0,
      adjacentHeight = Infinity;
    for (let k = first - 1; k <= last + 1; k++) {
      seek(times[k]);
      let top = Infinity,
        bottom = -Infinity;
      for (const v of vertices) {
        mesh.getVertexPosition(v, point).applyMatrix4(mesh.matrixWorld);
        top = Math.min(top, point.y);
        bottom = Math.max(bottom, point.y);
      }
      const height = ((bottom - top) * figure.page.h) / 2;
      if (!Number.isFinite(height)) return null;
      if (k >= first && k <= last) closedHeight = Math.max(closedHeight, height);
      else adjacentHeight = Math.min(adjacentHeight, height);
    }
    // The next baked key can be just 1 ms away. Its first small opening
    // must be distinct from the flat keys, even below a screen pixel.
    if (closedHeight > pixelTolerance || adjacentHeight <= closedHeight) return null;
  }
  return end - start;
}

function frameCamera(bounds: THREE.Box3, detail: boolean, height = detail ? faceHeight : bodyHeight) {
  const mid = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  const scale = (detail ? 0.7 : 0.54) * Math.max(size.x / cell, size.y / height);
  const w = cell * scale,
    h = height * scale;
  const camera = new THREE.OrthographicCamera(-w, w, h, -h, 0.1, 5);
  camera.position.set(mid.x, mid.y, 2);
  return camera;
}

// The two painted layers can both become very thin between the blink
// frames. Projected triangle area only locates a frame to inspect. It
// includes transparent texels and cannot measure an opening or its quality.
export function deliveredMouthTimes(
  motion: Motion,
  clip: THREE.AnimationClip,
  meshes: THREE.Mesh[],
  seek: (seconds: number) => void,
) {
  if (!motion.mouth || !meshes.length) return;
  const review = mouthReviewTime(motion);
  const keys = new Set([review]);
  const surfaces = meshes.map((mesh) => {
    const track = clip.tracks.find((t) => t.name === mesh.name + '.morphTargetInfluences')!;
    for (const t of track.times) keys.add(Math.round(t * 1000));
    const points = Array.from({ length: mesh.geometry.attributes.position.count }, () => new THREE.Vector3());
    return { mesh, points, indices: mesh.geometry.index!.array };
  });
  function area(ms: number) {
    seek(ms / 1000);
    let sum = 0;
    for (const { mesh, points, indices } of surfaces) {
      points.forEach((point, i) => mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld));
      for (let i = 0; i < indices.length; i += 3) {
        const a = points[indices[i]],
          b = points[indices[i + 1]],
          c = points[indices[i + 2]];
        sum += Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
      }
    }
    return sum;
  }
  const frames = [...keys].sort((a, b) => a - b).map((ms) => ({ ms, drive: sample(motion, ms).mouth }));
  const peak = frames.reduce((best, f) => (f.drive > best.drive ? f : best));
  const rising = frames.filter((f) => f.ms < peak.ms && f.drive > 0);
  const falling = frames.filter((f, i) => f.ms > peak.ms && f.drive > 0 && f.drive < frames[i - 1].drive);
  if (!rising.length || !falling.length) return;
  const nearest = (list: typeof frames, target: number) =>
    list.reduce((best, f) => (Math.abs(f.drive - target) < Math.abs(best.drive - target) ? f : best));
  let opening = rising.find((f) => f.ms === review) ?? nearest(rising, peak.drive / 2);
  let smallest = Math.min(area(0), area(peak.ms));
  for (const frame of rising) {
    const size = area(frame.ms);
    if (size < smallest) {
      smallest = size;
      opening = frame;
    }
  }
  return [0, opening.ms, peak.ms, nearest(falling, opening.drive).ms];
}

function checkLayer(mesh: THREE.Mesh, part: Figure['parts'][number]) {
  const {
    index,
    attributes: { position, uv },
  } = mesh.geometry;
  if (!(mesh.material instanceof THREE.MeshBasicMaterial)) throw new Error('交付的图层材质无法播放。');
  const image = mesh.material.map?.image;
  if (
    mesh.name !== part.layer.id ||
    !position ||
    position.count * 2 !== part.mesh.rest.length ||
    index?.count !== part.mesh.triangles.length ||
    index.array.some((n, i) => n !== part.mesh.triangles[i]) ||
    uv?.count !== position.count ||
    uv.array.some((n, i) => n !== Math.fround(part.mesh.uv[i]))
  )
    throw new Error('交付的图层或网格与工程不一致。');
  if (
    !(image instanceof ImageBitmap || image instanceof HTMLImageElement) ||
    image.width !== part.map.width ||
    image.height !== part.map.height
  )
    throw new Error('交付的贴图缺失或尺寸不符。');
  const decoded = canvas(image.width, image.height);
  decoded.getContext('2d')!.drawImage(image, 0, 0);
  const a = pixels(decoded).data,
    b = pixels(part.map).data;
  for (let i = 0; i < a.length; i += 4) {
    // Compare premultiplied channels to one code value after PNG decoding.
    const delta = Math.max(
      Math.abs(a[i] - b[i]),
      Math.abs(a[i + 1] - b[i + 1]),
      Math.abs(a[i + 2] - b[i + 2]),
    );
    if (a[i + 3] !== b[i + 3] || delta * a[i + 3] > 255) throw new Error('交付的贴图与图层笔触不一致。');
  }
  mesh.frustumCulled = false;
  mesh.material.depthWrite = false;
  mesh.material.forceSinglePass = true;
}

export async function openDelivery(figure: Figure, bytes: Uint8Array<ArrayBuffer>) {
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
  let animation: GLTF;
  try {
    // Reject external buffers and images before the loader can resolve them.
    parseGLB(bytes);
    const data =
      bytes.length === bytes.buffer.byteLength
        ? bytes.buffer
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
    animation = await new GLTFLoader().parseAsync(data, '');
  } catch {
    throw new Error('请检查动画和贴图是否完整保存在同一个 GLB 中。');
  }
  const {
    scene,
    animations: [clip],
  } = animation;
  const meshes: THREE.Mesh[] = [];
  scene.traverse((obj) => {
    if (obj instanceof THREE.Mesh) meshes.push(obj);
  });
  const dispose = () => {
    for (const mesh of meshes) {
      mesh.geometry.dispose();
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if (m instanceof THREE.MeshBasicMaterial) {
          if (m.map?.image instanceof ImageBitmap) m.map.image.close();
          m.map?.dispose();
        }
        m.dispose();
      }
    }
  };
  try {
    const waiting = hasIdle(figure.structure.motion);
    if (animation.animations.length !== (waiting ? 2 : 1))
      throw new Error('交付的动作与当前工程不一致。');
    if (!meshes.length || meshes.length !== figure.parts.length)
      throw new Error('交付的图层数量与工程不一致。');
    meshes.forEach((mesh, i) => {
      checkLayer(mesh, figure.parts[i]);
      mesh.renderOrder = i;
    });
    const idle = waiting
      ? measureMotion(scene, animation.animations[1], meshes, figure.page.h, 'Idle')
      : undefined;
    idle?.stop();
    return { scene, clip, meshes, dispose, idle, ...measureMotion(scene, clip, meshes, figure.page.h) };
  } catch (error) {
    dispose();
    throw error;
  }
}

// Compare the free swing with the same gesture and still fabric at the
// exported keys. A larger difference between two takes says nothing about
// which tip moved later. Masked parts still need a visual check.
export function firstSwingAtKeys(
  figure: Pick<Figure, 'page' | 'parts' | 'structure'>,
  take: Pick<Awaited<ReturnType<typeof openDelivery>>, 'meshes' | 'clip' | 'seek'>,
  id: string,
) {
  const part = figure.parts.find((p) => p.layer.id === id);
  if (!part || !supportsSway(part.joint)) return;
  const { joint, mesh, layer } = part;
  const m = take.meshes.find((item) => item.name === id)!;
  const times = take.clip.tracks.find((t) => t.name === id + '.morphTargetInfluences')!.times;
  const vertices = new Set(mesh.triangles);
  const { w, h } = figure.page;
  const motion = figure.structure.motion;
  const point = new THREE.Vector3();
  let peakPx = 0,
    peakMs = 0;
  let turnPx = 0, turnMs = 0;
  for (const time of times) {
    const ms = Math.round(time * 1000);
    if (ms > duration / 2) break;
    const pose = sample(motion, ms);
    const withoutTurn = joint.sleeveFollow
      ? poseMesh(mesh, layer, { ...joint, sleeveFollow: 0 }, pose, motion.leftCorrection)
      : undefined;
    if (joint.role === 'hair') pose.hairFlow = 0;
    else pose.clothFlow = 0;
    const calm = poseMesh(mesh, layer, joint, pose, motion.leftCorrection);
    take.seek(time);
    for (const v of vertices) {
      m.getVertexPosition(v, point).applyMatrix4(m.matrixWorld);
      const x = (w + point.x * h) / 2,
        y = ((1 - point.y) * h) / 2;
      const gap = Math.hypot(x - calm[v * 2], y - calm[v * 2 + 1]);
      if (withoutTurn) {
        const difference = Math.hypot(x - withoutTurn[v * 2], y - withoutTurn[v * 2 + 1]);
        if (difference > turnPx) {
          turnPx = difference;
          turnMs = ms;
        }
      }
      if (gap > peakPx) {
        peakPx = gap;
        peakMs = ms;
      }
    }
  }
  return {
    delayMs: joint.swayDelayMs ?? 0, peakPx, peakMs,
    ...(joint.sleeveFollow && { sleeveTurnPx: Number(turnPx.toFixed(3)), sleeveTurnMs: turnMs }),
  };
}

function composition(
  { page }: Figure,
  reference: HTMLCanvasElement,
  player: THREE.WebGLRenderer,
  scene: THREE.Group,
  seek: (seconds: number) => void,
  ms: number,
) {
  const aspect = page.w / page.h;
  const camera = new THREE.OrthographicCamera(-aspect, aspect, 1, -1, 0.1, 5);
  camera.position.z = 2;
  return compositionStrip(page, reference, '导出', ms, (at, width, height) => {
    if (at === 0) player.setSize(width * 2, height * 2, false);
    seek(at / 1000);
    player.render(scene, camera);
    return player.domElement;
  });
}

export async function deliveryPlayback(figure: Figure, bytes: Uint8Array<ArrayBuffer>, reference?: HTMLCanvasElement) {
  const { scene, clip, meshes, dispose, seek, stop, idle, bounds, maxTravelPx, returnErrorPx } =
    await openDelivery(figure, bytes);
  let renderer: THREE.WebGLRenderer | undefined;
  try {
    const body = new THREE.Box3(),
      face = new THREE.Box3(),
      lips = new THREE.Box3();
    const layers = figure.parts.flatMap(({ layer, joint }, i) => {
      body.union(bounds[i]);
      if (!['white', 'eye', 'lash', 'blink', 'lips', 'mouth'].includes(joint.role)) return [];
      face.union(bounds[i]);
      if (joint.role === 'mouth' || joint.role === 'lips') lips.union(bounds[i]);
      return [{ id: layer.id, role: joint.role, pixels: [] as number[], mesh: meshes[i] }];
    });
    if (face.isEmpty()) throw new Error('未找到可复核的眼口图层。');
    const sheet = canvas(cell * 3, rowHeight * 2);
    const g = sheet.getContext('2d')!;
    g.fillStyle = '#202933';
    g.fillRect(0, 0, sheet.width, sheet.height);
    g.fillStyle = 'white';
    g.textAlign = 'center';
    g.font = '600 16px sans-serif';
    const timesMs = eyeTimes(figure.structure.motion);
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      throw new Error('无法启动动画回放，请检查图形加速。');
    }
    const player = renderer;
    player.debug.onShaderError = () => {
      throw new Error('无法显示动画材质。');
    };
    const gl = player.getContext();
    const read = () => {
      const { drawingBufferWidth: w, drawingBufferHeight: h } = gl;
      const out = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
      return new Uint32Array(out.buffer);
    };
    function differing(a: Uint32Array, b: Uint32Array) {
      let changed = 0;
      for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) changed++;
      return changed;
    }
    let first: Uint32Array | undefined;
    const changedFullPixelsFromStart: number[] = [];
    for (const detail of [false, true]) {
      const height = detail ? faceHeight : bodyHeight;
      const camera = frameCamera(detail ? face : body, detail);
      const scale = detail ? 1 : 2;
      player.setSize(cell * scale, height * scale, false);
      for (const [i, ms] of timesMs.entries()) {
        const x = (i % 3) * cell,
          y = Math.floor(i / 3) * rowHeight;
        seek(ms === duration ? clip.duration : ms / 1000);
        player.render(scene, camera);
        const full = read();
        if (!detail) {
          if (!full.some(Boolean)) throw new Error('动画在 ' + ms + ' 毫秒时没有可见画面。');
          first ??= full;
          changedFullPixelsFromStart.push(differing(first, full));
          g.fillText(ms + ' ms', x + cell / 2, y + 19);
          g.drawImage(player.domElement, x, y + 26, cell, height);
          continue;
        }
        const top = y + rowHeight - faceHeight;
        g.fillStyle = '#eee9df';
        g.fillRect(x + 2, top, cell - 4, faceHeight);
        g.drawImage(player.domElement, 2, 0, cell - 4, faceHeight, x + 2, top, cell - 4, faceHeight);
        // Change in the rendered face crop when a single layer is omitted.
        // These counts do not identify a successful expression.
        for (const { mesh, pixels } of layers) {
          mesh.visible = false;
          player.render(scene, camera);
          mesh.visible = true;
          pixels.push(differing(full, read()));
        }
      }
    }
    const speech = layers.filter(({ role }) => role === 'mouth' || role === 'lips');
    const mouthTimesMs = speech.some((l) => l.role === 'mouth') && speech.some((l) => l.pixels.some(Boolean))
      ? deliveredMouthTimes(figure.structure.motion, clip, speech.map((l) => l.mesh), seek)
      : undefined;
    let mouthStrip: HTMLCanvasElement | undefined;
    if (mouthTimesMs) {
      // Keep one camera for the entire gesture. Render the complete GLB so
      // the face, foreground occlusions and moving lips remain composited.
      const camera = frameCamera(lips, true);
      const w = sheet.width / mouthTimesMs.length,
        h = Math.round((w * faceHeight) / cell);
      mouthStrip = canvas(sheet.width, 2 * h + 52);
      const ctx = mouthStrip.getContext('2d')!;
      ctx.fillStyle = '#202933';
      ctx.fillRect(0, 0, mouthStrip.width, mouthStrip.height);
      ctx.fillStyle = 'white';
      ctx.font = '600 16px sans-serif';
      ctx.textAlign = 'center';
      for (const [i, ms] of mouthTimesMs.entries()) {
        seek(ms / 1000);
        player.render(scene, camera);
        ctx.fillText(ms + ' ms', (i + 0.5) * w, 19);
        ctx.drawImage(player.domElement, i * w, 26, w, h);
      }
      // Show the same exported frames at desktop scale. Keep a single
      // crop and the full scene, so occlusion and head movement survive.
      const { width, height } = referenceWindow;
      const desk = frameCamera(body, false, height);
      desk.updateMatrixWorld();
      const mid = lips.getCenter(new THREE.Vector3()).project(desk);
      const x = THREE.MathUtils.clamp(Math.round((1 + mid.x) * width / 2 - w / 2), 0, width - w);
      const y = THREE.MathUtils.clamp(Math.round((1 - mid.y) * height / 2 - h * 0.66), 0, height - h);
      player.setSize(width, height, false);
      for (const [i, ms] of mouthTimesMs.entries()) {
        seek(ms / 1000);
        player.render(scene, desk);
        ctx.fillText(ms + ' ms · ' + width + ' × ' + height, (i + 0.5) * w, h + 45);
        ctx.drawImage(player.domElement, x, y, w, h, i * w, h + 52, w, h);
      }
    }
    const motionFrame = changedFullPixelsFromStart.reduce(
      (peak, delta, i, changes) => i < changes.length - 1 && delta > changes[peak] ? i : peak,
      1,
    );
    const overview = reference && composition(figure, reference, player, scene, seek, timesMs[motionFrame]);
    if (gl.isContextLost()) throw new Error('动画回放中断，请重新检查。');
    const measurements = {
      ...(overview && {
        compositionMs: timesMs[motionFrame],
        firstSwingAtKeys: figure.parts.flatMap(({ layer }) => {
          const swing = firstSwingAtKeys(figure, { meshes, clip, seek }, layer.id);
          return swing ? [{ id: layer.id, ...swing, peakPx: Number(swing.peakPx.toFixed(3)) }] : [];
        }),
      }),
      durationMs: Math.round(clip.duration * 1000),
      blinkHoldMs: deliveredBlinkHold(figure, clip, layers, seek),
      timesMs,
      mouthTimesMs,
      maxTravelPx,
      returnErrorPx,
      changedFullPixelsFromStart,
      changedFacePixelsWhenHidden: layers.map(({ id, role, pixels }) => ({ id, role, pixels })),
    };
    if (!idle) return { sheet, measurements, overview, mouthStrip };
    stop();
    const times = [0, 1750, 2440, 3720];
    const idleStrip = canvas(sheet.width, bodyHeight + 24);
    const ctx = idleStrip.getContext('2d')!;
    ctx.fillStyle = '#202933';
    ctx.fillRect(0, 0, idleStrip.width, idleStrip.height);
    ctx.fillStyle = 'white';
    ctx.font = '600 16px sans-serif';
    const w = sheet.width / times.length;
    const camera = frameCamera(body, false);
    player.setSize(cell, bodyHeight, false);
    const changedPixels: number[] = [];
    let still: Uint32Array | undefined;
    for (const [i, ms] of times.entries()) {
      idle.seek(ms / 1000);
      player.render(scene, camera);
      const frame = read();
      if (!frame.some(Boolean)) throw new Error('待机动画在 ' + ms + ' 毫秒时没有可见画面。');
      still ??= frame;
      changedPixels.push(differing(still, frame));
      ctx.fillText('待机  ' + ms + ' ms', i * w + 10, 18);
      const scale = Math.min(w / cell, 1);
      ctx.drawImage(player.domElement, i * w, 24, cell * scale, bodyHeight * scale);
    }
    idle.stop();
    if (gl.isContextLost()) throw new Error('待机回放中断，请重新检查。');
    return {
      sheet, overview, mouthStrip, idleStrip,
      measurements: {
        ...measurements,
        idle: { times, changedPixels, maxTravelPx: idle.maxTravelPx, returnErrorPx: idle.returnErrorPx },
      },
    };
  } finally {
    renderer?.dispose();
    renderer?.forceContextLoss();
    dispose();
  }
}
