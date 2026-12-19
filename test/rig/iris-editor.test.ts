import { test } from 'node:test';
import assert from 'node:assert/strict';
import { irisPixels, irisSource } from '../../src/rig/iris-editor';
import { sourceReview } from '../../src/rig/project';
import type { Active } from '../../src/rig/project';

test('reopened iris calibration uses the approved opening, excluding later edits and the other eye', () => {
  // A single horizontal scan. Each integer stands for one opaque texel.
  const face = { x: 0, y: 0, w: 6, h: 1, id: 'p1', texture: [1, 1, 1, 1, 1, 1] };
  const eye = {
    layer: { id: 'p2' },
    joint: { role: 'white', dir: -1 },
    lens: [{ layer: { id: 'p3' } }, { layer: { id: 'p4' } }],
  };
  const parts = [
    { layer: face, joint: { role: 'face' } },
    eye,
    { layer: { id: 'p5' }, joint: { role: 'lash', dir: -1 } },
    { layer: { id: 'p6' }, joint: { role: 'lash', dir: 1 } },
  ];
  const textures = new Map<string, number[]>();
  const paint = (layer: string, digest: string, x: number, ink: number[]) => {
    textures.set(digest, ink);
    return { kind: 'redraw', layer, digest, bounds: [x, 0, ink.length, 1], fromSelection: true };
  };
  const changes = [
    paint('p2', 'white', 1, [2, 2, 2, 2]),
    paint('p3', 'pupil', 2, [3, 3]),
    paint('p4', 'glint', 3, [4]),
    paint('p5', 'lash', 1, [5]),
    paint('p6', 'other', 5, [6]),
  ];
  const motion = { closedAtRest: true };
  const original = [1, 7, 7, 7, 7, 1];
  const work = {
    figure: { parts, structure: { motion } },
    original: { page: { layers: [{ ...face, texture: original }] } },
    page: { w: 6, h: 1 },
    doc: {
      past: [
        { kind: 'group', changes: [...changes, { kind: 'motion', motion: { closedAtRest: true } }] },
        paint('p3', 'recalibrated', 2, [8, 8]),
      ],
    },
    textures,
  } as unknown as Active;
  const line = new Uint8Array(6);
  const drawImage = (ink: number[], x: number) => line.set(ink, x);
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => ({ getContext: () => ({ drawImage }) }) },
  });
  try {
    const selected = work.figure.parts[1];
    const png = { width: 6, height: 1 } as HTMLCanvasElement;
    assert.notEqual(irisSource(work, selected, png), png);
    assert.match(sourceReview(work).join(' '), /眼形和瞳色/);
    irisSource(work, selected);
    assert.deepEqual([...line], [1, 5, 3, 4, 2, 1]);
    motion.closedAtRest = false;
    assert.match(sourceReview(work).join(' '), /眼形和瞳色/);
    irisSource(work, selected);
    assert.deepEqual([...line], [1, 5, 3, 4, 2, 1]);
    textures.delete('pupil');
    assert.throws(() => irisSource(work, selected), /睁眼笔触/);
    // Starting an existing open-eyed drawing at rest with a blink
    // does not turn the original iris into a newly painted one.
    motion.closedAtRest = true;
    const created = work.doc.past[0];
    if (created.kind === 'group') created.changes.pop();
    assert.deepEqual(sourceReview(work), []);
    irisSource(work, selected);
    assert.deepEqual([...line], original);
    assert.equal(irisSource(work, selected, png), png);
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
});

test('a manual iris cut keeps the exact pixel edges across keyboard steps and pointer drags', () => {
  const box = { x: 37, y: 56, w: 4, h: 5 };
  assert.deepEqual(irisPixels(box), box);
  assert.deepEqual(irisPixels({ ...box, x: 38 }), { ...box, x: 38 });
  assert.deepEqual(irisPixels({ x: 37.2, y: 56.4, w: 3.7, h: 4.2 }), box);
});
