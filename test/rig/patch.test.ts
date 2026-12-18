import { test } from 'node:test';
import assert from 'node:assert/strict';
import { brushSource, PatchIssue } from '../../src/rig/agent/patch';
import type { Layer } from '../../src/rig/rig';

function tile(id: string): Layer {
  return {
    id,
    name: 'silk',
    x: 4,
    y: 7,
    w: 20,
    h: 20,
    texture: { width: 40, height: 10 } as HTMLCanvasElement,
  };
}

test('cloning reads a snapshot of the chosen sleeve at the native pixel spacing', () => {
  const other = tile('p5'),
    source = tile('p2'),
    edited = tile('p2');
  const donor = brushSource(edited, [other, source], { mode: 'over', sampleOffset: { x: 2.4, y: -1.8 } });
  assert.notEqual(typeof donor, 'string');
  if (typeof donor === 'string') assert.fail('expected texture');
  assert.deepEqual([donor.x, donor.y], [1.5, 9]);
  assert.equal(donor.texture, edited.texture);
  assert.deepEqual([edited.x, edited.y], [4, 7]);
  assert.notEqual(donor.texture, other.texture);
  assert.notEqual(donor.texture, source.texture);
});

test('a local restoration uses only the original layer with the same identity', () => {
  const other = tile('p5'),
    source = tile('p2'),
    edited = { ...tile('p2'), x: 13, w: 11 };
  assert.equal(brushSource(edited, [other, source], { mode: 'restore' }), source);
  assert.throws(() => brushSource(edited, [other], { mode: 'restore' }), PatchIssue);
  assert.throws(() => brushSource(source, [source], { mode: 'restore' }), PatchIssue);
});

test('missing, conflicting, and sub-texel sampling requests never silently paint a solid colour', () => {
  const layer = tile('p1');
  const sampleOffset = { x: 1, y: 0 },
    color = '#a89abb';
  assert.equal(brushSource(layer, [], { mode: 'behind', color }), color);
  assert.throws(() => brushSource(layer, [], { mode: 'over' }), PatchIssue);
  assert.throws(() => brushSource(layer, [], { mode: 'erase', sampleOffset }), PatchIssue);
  assert.throws(() => brushSource(layer, [], { mode: 'restore', color }), PatchIssue);
  assert.throws(() => brushSource(layer, [], { mode: 'behind', sampleOffset, color }), PatchIssue);
  assert.throws(
    () => brushSource(layer, [], { mode: 'behind', sampleOffset: { x: 0.1, y: 0.5 } }),
    PatchIssue,
  );
});
