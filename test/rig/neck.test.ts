import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  defaultMotion,
  poseMesh,
  sample,
  structure,
  type Layer,
  type Page,
  type Pose,
} from '../../src/rig/rig';
import { neckGap } from '../../src/rig/seam';
import { buildFigure } from '../../src/rig/stage';
import { reviewFigure } from '../../src/rig/visibility';

function layer(name: string, ink: (x: number, y: number) => boolean, height = 160): Layer {
  const width = 120;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) if (ink(i % width, Math.floor(i / width))) data[4 * i + 3] = 255;
  const texture = {
    width,
    height,
    getContext: () => ({ getImageData: () => ({ data, width, height }) }),
  } as unknown as HTMLCanvasElement;
  return { id: name, name, x: 0, y: 0, w: width, h: height, texture };
}

function scene(...layers: Layer[]) {
  const page: Page = { w: 120, h: 210, layers, warnings: [] };
  return buildFigure(page, structure(page, []));
}

function gapAt({ parts }: ReturnType<typeof scene>, head: Layer, pose: Pose) {
  return neckGap(
    head,
    parts.map(({ joint, mesh, layer }) => ({
      part: layer === head ? 'face' : 'body',
      mesh,
      xy: poseMesh(mesh, layer, joint, pose, 0),
      image: layer.texture.getContext('2d')!.getImageData(0, 0, layer.w, layer.h),
    })),
    pose,
  );
}

test('a profile with the neck on the face layer keeps the opening below the projecting chin', () => {
  for (const mirror of [true, false]) {
    const u = (x: number) => (mirror ? 119 - x : x);
    const head = layer('face_base', (x, y) => y < 126 || u(x) < 59);
    const body = layer('body', (x, y) => y >= 93 && (y < 122 || u(x) < 59 + (y - 126) / 10), 210);
    const figure = scene(body, head);
    for (const turn of [-1, 1]) {
      for (const ms of [0, 807, 950, 1460, 2200, 3200]) {
        const pose = sample({ ...defaultMotion, turn }, ms);
        const gap = gapAt(figure, head, pose);
        assert.ok(gap.rows > 1, 'the measured opening must remain available for review');
        assert.equal(gap.confirmed, false, `${turn} at ${ms}`);
      }
    }
  }
});

test('an enclosed hole is confirmed even with a larger exterior opening in view', () => {
  const head = layer('face_base', (_, y) => y < 128);
  const hole = layer('body', (x, y) => x < 66 && y > 102 && !(x >= 60 && x <= 64 && y >= 127 && y < 140));
  const gap = scene(hole, head).neck!.gap;
  assert.equal(gap.confirmed, true);
  assert.ok(gap.pixels >= 10 && gap.pixels <= 14);
});

test('a later break takes priority over a side opening at rest', () => {
  const head = layer('face_base', (x, y) => y < 120 || x >= 66);
  const body = layer('body', (_, y) => y >= 132, 210);
  const figure = scene(body, head);
  const atRest = gapAt(figure, head, sample(figure.structure.motion, 0));
  assert.ok(atRest.rows > 1 && !atRest.confirmed);
  assert.ok(figure.neck && figure.neck.ms > 0);
  assert.equal(figure.neck.gap.confirmed, true);
});

test('a disconnected upper strip or floating collar cannot cover a transverse break', () => {
  const head = layer('face_base', (_, y) => y < 128);
  const split = layer('body', (_, y) => y >= 142 || (y < 122 && y > 100));
  const collar = layer('collar', (_, y) => y > 110 && y < 126);
  assert.equal(scene(split, head, collar).neck!.gap.confirmed, true);
});

test('no visible lower bound requests review without claiming the entire window is a break', () => {
  const head = layer('face_base', (_, y) => y < 128);
  const body = layer('body', (_, y) => y >= 202, 210);
  const gap = scene(body, head).neck!.gap;
  assert.ok(gap.rows > 1);
  assert.equal(gap.confirmed, false);
});

test('hair covering the subject cannot bridge a break or hide the drawing-order warning', () => {
  const head = layer('face_base', (_, y) => y < 128);
  const body = layer('body', (_, y) => y >= 138);
  const hair = layer('back_hair', () => true);
  assert.equal(scene(hair, body, head).neck!.gap.confirmed, true);
  const front = scene(body, head, hair);
  assert.equal(front.neck!.gap.confirmed, true);
  assert.ok(reviewFigure(front).some((s) => s.includes('脸部') && s.includes('画序')));
});
