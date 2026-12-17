import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareLayers, readRedraws, redrawPage, sameOutline, suggestedLayer } from '../../src/rig/redraw';
import { defaultMotion, type Layer, type Page, type Redraw, skeleton, structure } from '../../src/rig/rig';
import { edit, start } from '../../src/rig/document';

function swatch(red: number, alpha: number) {
  const data = new Uint8ClampedArray([red, 0, 0, alpha, 40, 50, 60, 255]);
  return {
    width: 2,
    height: 1,
    getContext: () => ({ getImageData: () => ({ data }) }),
  } as unknown as HTMLCanvasElement;
}

const sleeve: Layer = { id: 'p0', name: 'sleeve_L', x: 70, y: 30, w: 20, h: 25, texture: swatch(0, 255) };
const arm: Layer = { ...sleeve, id: 'p1', name: 'arm_L', x: 75, y: 40 };
const other: Layer = { ...sleeve, id: 'p2', name: 'sleeve_R', x: 10 };
const project: Page = { w: 100, h: 150, warnings: [], layers: [sleeve, arm, other] };

test('redraw requires unambiguous layer names and compares relative ordering, alpha and position', () => {
  const moved = { ...sleeve, id: 'p5', texture: swatch(35, 120) };
  const donor = { ...project, layers: [arm, moved, other] };
  assert.equal(suggestedLayer(project, donor, sleeve).layer, moved);
  assert.equal(suggestedLayer(project, { ...project, layers: [arm, other] }, sleeve).layer, undefined);
  const duplicate = { ...donor, layers: [...donor.layers, sleeve] };
  assert.equal(suggestedLayer(project, duplicate, sleeve).layer, undefined);
  assert.equal(suggestedLayer(duplicate, project, sleeve).layer, undefined);
  const result = compareLayers(project, donor, sleeve, moved);
  assert.equal(result.replace.id, sleeve.id);
  assert.equal(result.reversed, true);
  assert.equal(result.sameOutline, false);
  assert.equal(sameOutline(sleeve, { ...moved, texture: swatch(15, 255) }), true);
  assert.equal(sameOutline(sleeve, { ...sleeve, x: 55 }), false);
  const double = { ...moved, x: 140, y: 60, w: 40, h: 50 };
  const aligned = compareLayers(
    project,
    { ...donor, w: 200, h: 300, layers: [double, other] },
    sleeve,
    double,
  );
  assert.equal(aligned.reversed, false);
  assert.equal(aligned.rescaled, true);
  assert.deepEqual(aligned.replace, result.replace);
});

const patch: Redraw = {
  kind: 'redraw',
  sourceName: 'sleeve_L',
  generated: true,
  layer: sleeve.id,
  bounds: [65, 32, 25, 30],
  settings: { role: 'sleeve', pivot: [0.33, 0.21], gain: 1.1, attachment: 0.9 },
  keepShade: false,
  png: btoa('x'.repeat(42)),
  digest: 'a'.repeat(64),
};

test('a new sleeve inherits manual binding and latest timing without moving its arm or untinting other layers', async () => {
  const { doc } = await start(new Uint8Array([1]), 'Local', 'svg');
  const bound = edit(doc, { kind: 'bind', layer: sleeve.id, settings: patch.settings });
  const shaded = edit(bound, { kind: 'shade', stain: { shade: 0.7, layers: [sleeve.id, other.id] } });
  const motion = { ...defaultMotion, blinkMs: 305, leftCorrection: -0.4 };
  const latest = edit(shaded, { kind: 'motion', motion });
  const accepted = edit(latest, patch);
  const controls = structure(project, accepted.past);
  const texture = swatch(15, 125);
  const page = redrawPage(project, controls, new Map([[patch.digest, texture]]));
  const after = skeleton(page, controls);
  const before = skeleton(project, structure(project, latest.past));
  assert.deepEqual(controls.motion, motion);
  assert.deepEqual(controls.bindings.get(sleeve.id), patch.settings);
  assert.deepEqual(after.bind(page.layers[0]).pivot, [65 + 25 * 0.33, 32 + 30 * 0.21]);
  assert.deepEqual(after.bind(arm), before.bind(arm));
  assert.deepEqual(after.bind(other), before.bind(other));
  assert.equal(page.layers[0].sourceBounds, sleeve);
  assert.equal(page.layers[0].texture, texture);
  assert.equal(page.layers[1], arm);
  assert.deepEqual(controls.stains[0].layers, [other.id]);
  const undone = edit(accepted, 'undo');
  const prior = structure(project, undone.past);
  assert.deepEqual(prior.stains[0].layers, [sleeve.id, other.id]);
  assert.equal(redrawPage(project, prior, new Map()), project);
  assert.deepEqual(structure(project, edit(undone, 'redo').past), controls);
  const reset = structure(
    project,
    edit(undone, { ...patch, settings: { role: 'sleeve' }, keepShade: true }).past,
  );
  assert.deepEqual(reset.bindings.get(sleeve.id), { role: 'sleeve' });
  assert.deepEqual(reset.stains, prior.stains);
  assert.deepEqual(reset.motion, motion);
});

test('reject missing redraw targets, lost assets and corrupt history before applying the patch', async () => {
  assert.throws(() => structure(project, [{ ...patch, layer: 'p4' }]), /目标已不存在/);
  assert.throws(() => redrawPage(project, structure(project, [patch]), new Map()), /缺少/);
  await assert.rejects(readRedraws(project, [{ ...patch, bounds: [150, 31, 5, 5] }]), /画布不匹配/);
  await assert.rejects(readRedraws(project, [patch]), /内容已损坏/);
});
