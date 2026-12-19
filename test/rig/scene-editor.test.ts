import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canTrimPiece, eraseOutline } from '../../src/rig/scene-editor';
import { structure, type Layer, type Point, type Redraw } from '../../src/rig/rig';

const insert: Redraw = {
  kind: 'redraw',
  layer: 'p1',
  sourceName: '静物',
  generated: true,
  keepShade: true,
  bounds: [6, 8, 12, 6],
  digest: 'a'.repeat(64),
  png: 'AQID',
  insert: { position: 'back', anchor: 'p0' },
  settings: { role: 'stationary' },
  scenePiece: true,
};

test('only an extracted prop still bound to the scene can be trimmed, including after a second edit', () => {
  const layer = { id: 'p0', name: '静物', x: 0, y: 0, w: 16, h: 16, texture: {} as HTMLCanvasElement };
  const page = { layers: [layer], w: 20, h: 20, warnings: [] };
  const source = { kind: 'bind', layer: 'p0', settings: { role: 'stationary' } } as const;
  const adjusted = { ...insert, insert: undefined, scenePiece: undefined, digest: 'b'.repeat(64) };
  const controls = structure(page, [source, insert, adjusted]);
  assert.equal(canTrimPiece(controls, 'p1'), true);
  assert.equal(canTrimPiece(controls, 'p0'), false);
  const background = structure(page, [{ ...insert, scenePiece: undefined }]);
  assert.equal(canTrimPiece(background, 'p1'), false);
  const moving = structure(page, [insert, { kind: 'bind', layer: 'p1', settings: { role: 'arm' } }]);
  assert.equal(canTrimPiece(moving, 'p1'), false);
});

test('overlapping eraser strokes have consistent winding in the scaled layer’s document coordinates', () => {
  const target: Layer = {
    id: 'p4',
    name: '石凳',
    x: 7,
    y: 9,
    w: 12,
    h: 30,
    texture: { width: 24, height: 10 } as HTMLCanvasElement,
  };
  const a: Point[] = [
    [0, 0],
    [12, 0],
    [12, 6],
    [0, 6],
  ];
  const b: Point[] = [
    [6, 3],
    [24, 3],
    [24, 10],
    [6, 10],
  ];
  const reversed = b.slice().reverse();
  assert.equal(eraseOutline(target, [a, reversed]), eraseOutline(target, [a, b]));
  assert.equal(eraseOutline(target, [a]), 'M7 9L13 9L13 27L7 27Z');
  assert.deepEqual(reversed, b.slice().reverse());
});
