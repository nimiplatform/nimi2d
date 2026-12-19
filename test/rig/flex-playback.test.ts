import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnimationClip, AnimationMixer, LoopOnce, type Mesh, Scene, Vector3 } from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { edit, matchBasis, pack, start, unpack } from '../../src/rig/document';
import { gripBinding } from '../../src/rig/grip';
import {
  duration,
  structure,
  surfaceAnchor,
  type Edit,
  type FlexPin,
  type Layer,
  type Page,
} from '../../src/rig/rig';
import { bakeSurface, buildFigure, surfaceKeys, type Figure } from '../../src/rig/stage';

function layer(id: string, name: string, x: number, y: number, w: number, h: number): Layer {
  const image = { width: w, height: h, data: new Uint8ClampedArray(4 * w * h).fill(255) };
  // Two strips in one mesh row force the working mesh to split.
  if (name === 'film') {
    image.data.fill(0);
    for (const row of [4, 6]) image.data.fill(255, row * w * 4, (row + 1) * w * 4);
  }
  const texture = { ...image, getContext: () => ({ getImageData: () => image }) };
  return { id, name, x, y, w, h, texture: texture as unknown as HTMLCanvasElement };
}

const page: Page = {
  w: 180,
  h: 190,
  warnings: [],
  layers: [
    layer('p0', 'face', 68, 12, 44, 46),
    layer('p1', 'body', 41, 49, 98, 129),
    layer('p2', 'arm_R', 13, 66, 44, 88),
    layer('p3', 'arm_L', 124, 60, 43, 94),
    layer('p4', 'support', 56, 105, 76, 53),
    layer('p5', 'hand_R', 42, 116, 34, 28),
    layer('p6', 'hand_L', 107, 113, 34, 29),
    layer('p7', 'film', 60, 118, 63, 9),
  ],
};

// Node lacks canvas encoders. Send the baked geometry and animation alone
// through Three's GLB writer and loader, with Blob as the binary reader.
async function readTracks(f: Figure) {
  const scene = new Scene();
  const keys = surfaceKeys(f);
  const tracks = f.parts.map((part) => {
    const { mesh, track } = bakeSurface(part, f, 0, keys.get(part.layer.id));
    mesh.material.map?.dispose();
    mesh.material.map = null;
    scene.add(mesh);
    return track;
  });
  const clip = new AnimationClip('Listening', duration / 1000, tracks);
  const { FileReader } = globalThis;
  class Reader {
    result?: ArrayBuffer;
    onloadend?: () => void;
    async readAsArrayBuffer(blob: Blob) {
      this.result = await blob.arrayBuffer();
      this.onloadend?.();
    }
  }
  try {
    Object.assign(globalThis, { FileReader: Reader });
    const bytes = await new GLTFExporter().parseAsync(scene, { binary: true, animations: [clip] });
    assert.ok(bytes instanceof ArrayBuffer);
    return new GLTFLoader().parseAsync(bytes, '');
  } finally {
    Object.assign(globalThis, { FileReader });
  }
}

test('film stays on a held hand, a support and a following hand between exported GLB keys', async () => {
  const work = await start(new Uint8Array([1, 2, 3]), 'film', 'psd');
  const original = buildFigure(page, structure(page, []));
  const base: Edit[] = [
    { kind: 'bind', layer: 'p4', settings: { role: 'stationary' } },
    { kind: 'bind', layer: 'p5', settings: { role: 'arm', side: 'right' } },
    { kind: 'bind', layer: 'p6', settings: { role: 'fixed', follow: 'p3' } },
  ];
  const grip = gripBinding(buildFigure(page, structure(page, base)), 'p4', [{ hand: 'p5', cuff: 'p2' }]);
  const flex: FlexPin[] = [
    { target: 'p5', point: [65.5, 122.5] },
    { target: 'p4', point: [92.5, 122.5] },
    { target: 'p6', point: [118.5, 122.5] },
  ];
  const edits: Edit[] = [
    ...base,
    { kind: 'bind', layer: 'p4', settings: grip },
    { kind: 'bind', layer: 'p7', settings: { role: 'fixed', flex } },
  ];
  const doc = edits.reduce((d, op) => edit(d, op), work.doc);
  const source = structuredClone(original.basis.layers[7].mesh);
  const bound = buildFigure(page, structure(page, edits));
  assert.deepEqual(bound.basis.layers[7].mesh, source);
  const saved = await unpack(pack({ ...work, doc, basis: original.basis }));
  const settings = structure(page, saved.doc.past, matchBasis(page, saved.basis));
  const f = buildFigure(page, settings, saved.basis);
  const part = (id: string) => f.parts.find((p) => p.layer.id === id)!;
  assert.equal(part('p4').joint.gripReview!.issue, undefined);
  assert.ok(part('p5').joint.held);
  assert.deepEqual(part('p7').joint.flex, flex);
  const review = part('p7').joint.flexReview!;
  assert.equal(review.issue, undefined);
  assert.deepEqual(f.basis.layers[7].mesh, source);
  assert.ok(part('p7').mesh.rest.length > source.rest.length);
  const { scene, animations } = await readTracks(f);
  const [clip] = animations;
  const mixer = new AnimationMixer(scene);
  const action = mixer.clipAction(clip).setLoop(LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  const times = (id: string) => clip.tracks.find((track) => track.name.startsWith(id + '.'))!.times;
  for (const id of ['p2', 'p3', 'p4', 'p5', 'p6']) assert.deepEqual(times(id), times('p7'));
  function at(id: string, point: FlexPin['point']) {
    const { chosen, weights } = surfaceAnchor(part(id), point);
    const mesh = scene.getObjectByName(id) as Mesh;
    return () => {
      const xyz = new Vector3();
      chosen.forEach((vertex, i) =>
        xyz.addScaledVector(mesh.getVertexPosition(vertex, new Vector3()), weights[i]),
      );
      return [(xyz.x * page.h + page.w) / 2, ((1 - xyz.y) * page.h) / 2];
    };
  }
  const anchors = flex.map(({ target, point }) => ({
    film: at('p7', point),
    driver: at(target, point),
    target,
    point,
  }));
  let travel = 0;
  for (let ms = 0; ms <= duration; ms += 16) {
    mixer.setTime(ms / 1000);
    for (const { film, driver, target, point } of anchors) {
      const [x, y] = film();
      const [u, v] = driver();
      assert.ok(Math.hypot(x - u, y - v) < 0.001, 'detached at ' + ms + ' ms');
      const distance = Math.hypot(x - point[0], y - point[1]);
      if (target === 'p4' || !ms || ms === duration) assert.ok(distance < 0.001);
      travel = Math.max(travel, distance);
    }
  }
  assert.ok(travel > 1);
});
