import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { faceWindow, featureBox, lastMarks } from '../../src/rig/agent/portrait';

test('the selection uses crop coordinates and retains all pixels at both edges', () => {
  const rect = faceWindow({ x: -1.2, y: 10.7, w: 51.2, h: 39.45 }, 60, 48);
  assert.deepEqual(rect, { x: 0, y: 10, w: 50, h: 38 });
  assert.deepEqual(featureBox(rect, [0, 0, 1000, 1000]), rect);
  assert.deepEqual(featureBox(rect, [100, 100, 200, 350]), { x: 5, y: 13, w: 13, h: 5 });
  assert.throws(() => featureBox(rect, [100, 300, 350, 200]));
  assert.throws(() => featureBox(rect, [100, 0, 1200, 230]));
});

test('resuming a face edit recovers just valid boxes from the matching segmentation', () => {
  const boxes = {
    viewerLeft: [200, 100, 310, 430],
    viewerRight: [217, 530, 327, 817],
    mouth: [602, 350, 685, 672],
  };
  const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const action = (name: string, params: object = {}) => ({
    model: [
      {
        role: 'assistant',
        api: 'nimi',
        provider: 'local',
        model: 'fixture',
        usage: { ...empty, totalTokens: 0, cost: { ...empty, total: 0 } },
        stopReason: 'toolUse',
        timestamp: 1,
        content: [{ type: 'toolCall', id: 'one', name, arguments: { ...params, reason: 'private notes' } }],
      } satisfies AssistantMessage,
    ],
  });
  const first = action('mark_features', boxes);
  const eye = { ...boxes, viewerRightIris: [228, 602, 309, 699] };
  assert.deepEqual(lastMarks([action('mark_features', eye), first]), eye);
  const covered = { ...eye, covered: { side: 'viewerLeft', layer: 'p2' } };
  assert.deepEqual(lastMarks([action('mark_features', covered)]), covered);
  const profile = { ...eye, covered: { side: 'viewerLeft', profile: true } };
  assert.deepEqual(lastMarks([action('mark_features', profile)]), profile);
  for (const change of [
    { viewerLeftIris: [210, 222, 300, 320] },
    { covered: { side: 'viewerLeft' } },
    { covered: { ...profile.covered, profile: false } },
    { covered: { ...profile.covered, layer: 'p2' } },
    { covered: { side: 'viewerRight', layer: 'p2' } },
    { covered: { side: 'viewerLeft', layer: 'hat' } },
    { covered: { side: 'left', layer: 'p2' } },
  ]) {
    assert.equal(lastMarks([action('mark_features', { ...covered, ...change }), first]), undefined);
  }
  const smile = { ...boxes, mouthGap: [641, 510] };
  const split = { ...boxes, splitLipLine: true };
  assert.deepEqual(lastMarks([action('mark_features', split)]), split);
  for (const extra of [{ mouthGap: [641, 510] }, { teethBand: [641, 510] }, { splitLipLine: 'yes' }])
    assert.equal(lastMarks([action('mark_features', { ...split, ...extra })]), undefined);
  assert.deepEqual(lastMarks([action('mark_features', smile), first]), smile);
  const band = { ...boxes, teethBand: [625, 510] };
  assert.deepEqual(lastMarks([action('mark_features', band), first]), band);
  assert.equal(lastMarks([action('mark_features', { ...smile, ...band }), first]), undefined);
  for (const mouthGap of [[620], [-1, 300], [1001, 400], [601.3, 505], [620, 501, 550]]) {
    assert.equal(lastMarks([action('mark_features', { ...boxes, mouthGap }), first]), undefined);
    assert.equal(lastMarks([action('mark_features', { ...boxes, teethBand: mouthGap }), first]), undefined);
  }
  assert.equal(
    lastMarks([action('mark_features', { ...eye, viewerLeftIris: [100, 400, 50, 410] })]),
    undefined,
  );
  assert.deepEqual(lastMarks([action('finish_take'), first, action('assign_regions')]), boxes);
  assert.equal(lastMarks([action('assign_regions'), first]), undefined);
  assert.equal(lastMarks([action('paint_open_eyes'), first]), undefined);
  const lids = { viewerLeft: boxes.viewerLeft, viewerRight: boxes.viewerRight };
  assert.deepEqual(lastMarks([action('finish_take'), action('paint_open_eyes', lids), first]), lids);
  assert.equal(lastMarks([action('assign_regions'), action('paint_open_eyes', lids)]), undefined);
  assert.equal(
    lastMarks([action('paint_open_eyes', { ...lids, viewerRight: [200, 100, 199, 300] }), first]),
    undefined,
  );
  assert.equal(
    lastMarks([action('mark_features', { ...boxes, mouth: [100, 0, 1200, 230] }), first]),
    undefined,
  );
});
