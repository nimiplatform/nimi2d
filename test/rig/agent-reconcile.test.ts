import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyChoices, propose } from '../../src/rig/agent/reconcile';
import { considered, directionContext, markAccepted, pastDirections } from '../../src/rig/agent/direction';
import type { Receipt } from '../../src/rig/agent/record';
import { edit, matchBasis, pack, start, unpack } from '../../src/rig/document';
import { revise, buildRevision, type Active } from '../../src/rig/project';
import { gripBinding } from '../../src/rig/grip';
import { buildFigure } from '../../src/rig/stage';
import {
  poseMesh,
  sample,
  structure,
  type Motion,
  type Layer,
  type Page,
  type Binding,
  type Operation,
  type FlexPin,
  type Redraw,
} from '../../src/rig/rig';

function layer(id: string, name: string, x: number, y: number, w: number, h: number): Layer {
  const image = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) };
  const texture = {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ ...image, data: image.data.slice() }) }),
  } as unknown as HTMLCanvasElement;
  return { id, name, x, y, w, h, texture };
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
    layer('p4', 'film', 42, 110, 99, 28),
  ],
};
const bind = (layer: string, settings: Binding): Operation => ({ kind: 'bind', layer, settings });
const motion = (w: Active, changes: Partial<Motion>): Operation => ({
  kind: 'motion',
  motion: { ...w.figure.structure.motion, ...changes },
});
const draft = (w: Active) => ({ ...w, doc: { ...w.doc, id: crypto.randomUUID() } });
async function drawing(source = page) {
  const file = await start(Uint8Array.of(1, 2, 3), '放映员', 'psd');
  const original = buildFigure(source, structure(source, []));
  return revise({ ...file, page: source, original, figure: original, basis: original.basis, textures: new Map() }, [
    bind('p4', { role: 'stationary' }),
    bind('p2', { role: 'arm', gain: 0.8 }),
  ]);
}
async function reopen(w: Active): Promise<Active> {
  const file = await unpack(pack(w));
  const page = w.original.page;
  const original = buildFigure(page, structure(page, [], matchBasis(page, file.basis)), file.basis);
  const figure = buildRevision(original, file.doc.past, w.textures);
  return { ...file, original, figure, page: figure.page, textures: w.textures };
}
const pins: FlexPin[] = [
  { target: 'p2', point: [49.5, 122.5] },
  { target: 'p3', point: [131.5, 122.5] },
];

test('review a resting change separately from the gesture and protect a newly closed resting pose', async () => {
  const author = await drawing();
  const next = await revise(draft(author), [motion(author, { breath: 0.6, idleBlink: true })]);
  const latest = await revise(author, [motion(author, { turn: -0.7, closedAtRest: true })]);
  const proposed = propose(author, next, latest).choices;
  const blink = proposed.find(c => c.id === 'motion.idleBlink')!;
  assert.equal(blink.conflict, true);
  assert.match(blink.blocked!, /闭眼/);
  await assert.rejects(applyChoices(author, next, latest, [blink.id]), /闭眼/);
  const breath = proposed.find(c => c.id === 'motion.breath')!;
  assert.equal(breath.conflict, false);
  const kept = await applyChoices(author, next, latest, [breath.id]);
  const saved = await reopen(kept);
  assert.deepEqual(saved.figure.structure.motion, { ...latest.figure.structure.motion, breath: 0.6 });
  const undo = edit(saved.doc, 'undo');
  assert.deepEqual(buildRevision(saved.original, undo.past, saved.textures).structure.motion,
    latest.figure.structure.motion);
});

test('an accepted short answer keeps its meaning through reopen, undo and redo', async () => {
  const author = await drawing();
  const dialogue = [{ request: '能自然些吗？', response: '是慢一点还是动得大一点？' }];
  const turn = {
    id: crypto.randomUUID(),
    intent: '第一种',
    result: '放慢了眨眼。',
    editBase: { project: author.doc.id, original: author.doc.original, dialogue },
  } as Receipt;
  const next = await revise(author, [
    { kind: 'motion', motion: { ...author.figure.structure.motion, blinkCloseMs: 175 } },
  ]);
  const accepted = await reopen(markAccepted(author, next, turn));
  assert.deepEqual(pastDirections(accepted).at(-1)?.dialogue, dialogue);
  assert.equal(pastDirections(accepted).at(-1)?.request, '第一种');
  const undone = await reopen({ ...accepted, doc: edit(accepted.doc, 'undo') });
  assert.deepEqual(directionContext(undone), directionContext(author));
  const redone = await reopen({ ...undone, doc: edit(undone.doc, 'redo') });
  assert.deepEqual(directionContext(redone).at(-1)?.dialogue, dialogue);
});

test('an accepted request and only its chosen effects travel with the project', async () => {
  let current = await drawing();
  const before = current;
  const rounds = [
    ['眼睛睁小一点。', { openEyes: 0.72 }],
    ['头发再自然一点，衣服少动些。', { hairFlow: 1.15, clothFlow: 0.62 }],
    ['衣服用上一版。', { clothFlow: 1 }],
  ] as const;
  for (const [intent, changes] of rounds) {
    const job = {
      id: crypto.randomUUID(),
      intent,
      result: '已调整。',
      editBase: { project: current.doc.id, original: current.doc.original },
    } as Receipt;
    const proposal = await revise(draft(current), [motion(current, changes)]);
    const next = await applyChoices(
      current,
      proposal,
      current,
      propose(current, proposal, current).choices.map((c) => c.id),
    );
    assert.throws(
      () => markAccepted({ ...current, doc: { ...current.doc, id: crypto.randomUUID() } }, next, job),
      /工程/,
    );
    current = await reopen(markAccepted(current, next, job));
    assert.equal(considered(current, job), true);
  }
  const values = current.figure.structure.motion;
  assert.equal(values.openEyes, 0.72);
  assert.equal(values.hairFlow, 1.15);
  assert.equal(values.clothFlow, 1);
  assert.deepEqual(
    pastDirections(current).map((d) => d.request),
    rounds.map(([text]) => text),
  );
  assert.deepEqual(directionContext(current).at(-1)?.changes, { clothFlow: [0.62, 1] });
  assert.equal(current.doc.revision, before.doc.revision + 3);
  const undo = await reopen({ ...current, doc: edit(current.doc, 'undo') });
  assert.equal(undo.figure.structure.motion.clothFlow, 0.62);
  assert.equal(pastDirections(undo).length, 2);
  const again = await reopen({ ...undo, doc: edit(undo.doc, 'redo') });
  assert.deepEqual(directionContext(again), directionContext(current));
});

test('a late change to eye direction protects the latest look and allows an independent edit', async () => {
  const base = await drawing();
  for (const [mine, theirs] of [
    [{ gaze: 0.4 }, { centerGaze: 1 }],
    [{ centerGaze: 1 }, { gaze: 0.4 }],
    [{ gazeY: -0.35 }, { gaze: 0.4 }],
    [{ centerGaze: 1 }, { gazeY: 0.5 }],
  ]) {
    const current = await reopen(await revise(base, [motion(base, mine)]));
    const proposal = await revise(draft(base), [motion(base, { ...theirs, hairFlow: 0.2 })]);
    const { choices } = propose(base, proposal, current);
    assert.deepEqual(choices.filter((c) => c.conflict).map((c) => c.id), ['motion.' + Object.keys(theirs)[0]]);
    const next = await applyChoices(base, proposal, current, choices.filter((c) => !c.conflict).map((c) => c.id));
    assert.deepEqual(next.figure.structure.motion, { ...current.figure.structure.motion, hairFlow: 0.2 });
  }
});

test('face direction can be accepted without the proposed gaze, then reopened, undone and replayed', async () => {
  const base = await drawing({
    ...page,
    layers: [
      ...page.layers,
      layer('p5', 'eye_L_sclera', 96, 28, 9, 5),
      layer('p6', 'eye_R_sclera', 75, 28, 9, 5),
      layer('p7', 'mouth_closed', 84, 43, 12, 2),
      layer('p8', 'mouth_open', 84, 43, 12, 5),
    ],
  });
  const proposal = await reopen(await revise(draft(base), [motion(base, { yaw: 0.75, gaze: 0.25, hairFlow: 0.4 })]));
  const current = await reopen(await revise(base, [motion(base, { gazeY: -0.35 })]));
  const { choices } = propose(base, proposal, current);
  assert.deepEqual(choices.filter((c) => c.conflict).map((c) => c.id).sort(), ['motion.gaze', 'motion.yaw']);
  const face = choices.find((c) => c.id === 'motion.yaw')!;
  assert.equal(face.label, '脸部朝向');
  assert.equal(face.before, '0');
  const next = await reopen(await applyChoices(base, proposal, current, [face.id]));
  assert.deepEqual(next.figure.structure.motion, { ...current.figure.structure.motion, yaw: 0.75 });
  assert.deepEqual(directionContext(next).at(-1)?.changes, { yaw: [0, 0.75] });
  const at = (w: Active) => {
    const { layer, joint, mesh } = w.figure.parts.find((p) => p.joint.role === 'face')!;
    return poseMesh(mesh, layer, joint, sample(w.figure.structure.motion, 1460), 0);
  };
  assert.notDeepEqual(at(next), at(current));
  const undo = await reopen({ ...next, doc: edit(next.doc, 'undo') });
  assert.deepEqual(at(undo), at(current));
  assert.deepEqual(at(await reopen({ ...undo, doc: edit(undo.doc, 'redo') })), at(next));
  for (const change of [{ turn: -0.2 }, { gaze: 0.7 }, { centerGaze: 1 }]) {
    const later = await revise(draft(current), [motion(current, change)]);
    assert.equal(propose(current, later, next).choices[0].conflict, true);
  }
});

test('late edits retain the latest author controls and replay as one undoable change', async () => {
  const base = await drawing();
  const suggestion = await reopen(
    await revise(draft(base), [
      motion(base, { hairFlow: 0.45, clothFlow: 0.32, openEyes: 0.61 }),
      bind('p2', { role: 'arm', gain: 0.52 }),
      bind('p4', { role: 'fixed', flex: pins }),
    ]),
  );
  const current = await reopen(
    await revise(base, [
      motion(base, { hairFlow: 0.7, gaze: 0.4, blinkMs: 200 }),
      bind('p2', { role: 'arm', gain: 0.8, pivot: [0.42, 0.14] }),
    ]),
  );
  const { choices } = propose(base, suggestion, current);
  assert.deepEqual(
    choices.filter((c) => c.conflict).map((c) => c.id),
    ['motion.hairFlow'],
  );
  const selected = choices.filter((c) => !c.conflict).map((c) => c.id);
  const next = await applyChoices(base, suggestion, current, selected);
  assert.equal(next.doc.id, current.doc.id);
  assert.equal(next.bytes, current.bytes);
  assert.equal(next.doc.revision, current.doc.revision + 1);
  assert.deepEqual(next.figure.structure.motion, {
    ...current.figure.structure.motion,
    clothFlow: 0.32,
    openEyes: 0.61,
  });
  assert.deepEqual(next.figure.structure.bindings.get('p2'), {
    role: 'arm',
    gain: 0.52,
    pivot: [0.42, 0.14],
  });
  assert.equal(await applyChoices(base, suggestion, next, selected), next);
  const saved = await reopen(next);
  const film = saved.figure.parts.find((p) => p.layer.id === 'p4')!;
  assert.deepEqual(film.joint.flex, pins);
  const at = (ms: number) =>
    poseMesh(film.mesh, film.layer, film.joint, sample(saved.figure.structure.motion, ms), 0);
  assert.notDeepEqual(at(1450), at(0));
  const undo = await reopen({ ...saved, doc: edit(saved.doc, 'undo') });
  assert.deepEqual(undo.doc.past, current.doc.past);
  const redo = await reopen({ ...undo, doc: edit(undo.doc, 'redo') });
  assert.deepEqual(redo.figure.structure.bindings, saved.figure.structure.bindings);
  const accepted = await applyChoices(base, suggestion, redo, ['motion.hairFlow']);
  assert.deepEqual(accepted.figure.structure.motion, { ...saved.figure.structure.motion, hairFlow: 0.45 });
  assert.deepEqual(propose(base, suggestion, accepted).choices, []);
});

test('returning to a previous value protects that choice while a separate change remains selectable', async () => {
  const base = await drawing();
  const first = await revise(base, [
    motion(base, { openEyes: 0.4 }),
    bind('p2', { role: 'arm', gain: 0.32 }),
  ]);
  const latest = await revise(first, [motion(base, { gaze: 0.25 }), bind('p2', { role: 'arm', gain: 0.8 })]);
  const candidate = await revise(draft(base), [
    motion(base, { openEyes: 0.7, clothFlow: 0.5 }),
    bind('p2', { role: 'arm', gain: 0.5 }),
  ]);
  const choices = propose(base, candidate, latest).choices;
  const undone = await reopen({ ...first, doc: edit(first.doc, 'undo') });
  assert.deepEqual(
    propose(base, candidate, undone).choices.map((c) => c.conflict),
    choices.map((c) => c.conflict),
  );
  assert.deepEqual(
    choices
      .filter((c) => c.conflict)
      .map((c) => c.id)
      .sort(),
    ['motion.openEyes', 'p2.gain'],
  );
  const only = await applyChoices(base, candidate, latest, ['motion.clothFlow']);
  assert.deepEqual(only.figure.structure.motion, { ...latest.figure.structure.motion, clothFlow: 0.5 });
  const restore = await revise(draft(only), [motion(only, { clothFlow: undefined })]);
  const final = await applyChoices(only, restore, only, ['motion.clothFlow']);
  assert.deepEqual(final.figure.structure.motion, latest.figure.structure.motion);
});

test('different artwork, changed binding basis and a rewritten candidate history cannot be applied', async () => {
  const base = await drawing();
  const candidate = await revise(draft(base), [motion(base, { turn: 0.35 })]);
  const other = await start(Uint8Array.of(9, 8, 7), 'other', 'psd');
  assert.throws(() => propose(base, candidate, { ...base, ...other }), /原稿/);
  const changed = { ...base, basis: { ...base.basis, motion: { ...base.basis.motion, gaze: 0 } } };
  assert.throws(() => propose(base, changed, base), /绑定/);
  const old = { ...candidate, doc: edit(edit(candidate.doc, 'undo'), 'undo') };
  await assert.rejects(applyChoices(base, old, base, ['motion.turn']), /版本/);
  assert.equal(await applyChoices(base, candidate, base, []), base);
});

function tintCanvas(t: TestContext) {
  // The Node fixture only needs a destination for the editor's tinted pixels.
  Object.assign(globalThis, {
    document: { createElement: () => ({ getContext: () => ({ putImageData() {} }) }) },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document');
  });
}

test('a local delay keeps the author’s tint, other timings and motion through partial acceptance and undo', async (t) => {
  tintCanvas(t);
  const base = await revise(await drawing(), [bind('p4', { role: 'skirt' }), bind('p3', { role: 'sleeve' })]);
  const candidate = await reopen(
    await revise(draft(base), [
      bind('p4', { role: 'skirt', swayDelayMs: 130 }),
      bind('p3', { role: 'sleeve', swayDelayMs: 90 }),
    ]),
  );
  const author = await revise(base, [
    motion(base, { gaze: 0.32, arm: 0.8 }),
    bind('p3', { role: 'sleeve', swayDelayMs: 60 }),
    bind('p4', { role: 'skirt', gain: 0.8 }),
    { kind: 'shade', stain: { layers: ['p4'], shade: 0.89 } },
  ]);
  const items = propose(base, candidate, author).choices;
  const delay = items.find((c) => c.id === 'p4.swayDelayMs')!;
  assert.deepEqual(delay, {
    id: 'p4.swayDelayMs',
    label: 'film · 摆动延后',
    before: '不延后',
    current: '不延后',
    proposed: '130 毫秒',
    conflict: false,
  });
  const sleeve = items.find((c) => c.id === 'p3.swayDelayMs')!;
  assert.ok(sleeve.conflict);
  assert.equal(sleeve.current, '60 毫秒');
  const next = await applyChoices(base, candidate, author, [delay.id]);
  const receipt = {
    id: crypto.randomUUID(),
    intent: '下摆和袖摆晚一点。',
    editBase: { project: base.doc.id, original: base.doc.original },
  } as Receipt;
  const saved = await reopen(markAccepted(author, next, receipt, [delay.label]));
  assert.equal(pastDirections(saved).at(-1)?.response, '采用了「film · 摆动延后」。');
  const state = saved.figure.structure;
  assert.deepEqual(state.stains, author.figure.structure.stains);
  assert.deepEqual(state.motion, author.figure.structure.motion);
  assert.deepEqual(state.bindings.get('p4'), { role: 'skirt', gain: 0.8, swayDelayMs: 130 });
  assert.deepEqual(state.bindings.get('p3'), author.figure.structure.bindings.get('p3'));
  assert.deepEqual(directionContext(saved).at(-1)?.adjustments, [
    { layer: 'p4', field: 'swayDelayMs', before: 0, after: 130 },
  ]);
  const at = (work: Active, id: string) => {
    const p = work.figure.parts.find((part) => part.layer.id === id)!;
    return poseMesh(p.mesh, p.layer, p.joint, sample(work.figure.structure.motion, 720), 0);
  };
  assert.notDeepEqual(at(saved, 'p4'), at(author, 'p4'));
  for (const id of ['p0', 'p2', 'p3']) assert.deepEqual(at(saved, id), at(author, id));
  assert.equal(await applyChoices(base, candidate, saved, [delay.id]), saved);
  const undo = await reopen({ ...saved, doc: edit(saved.doc, 'undo') });
  assert.deepEqual(directionContext(undo), directionContext(author));
  assert.ok(propose(base, candidate, undo).choices.find((c) => c.id === delay.id)?.conflict);
  const redo = await reopen({ ...undo, doc: edit(undo.doc, 'redo') });
  assert.deepEqual(at(redo, 'p4'), at(saved, 'p4'));
  const restore = await revise(draft(redo), [bind('p4', { role: 'skirt', gain: 0.8 })]);
  const [reset] = propose(redo, restore, redo).choices;
  assert.equal(reset.proposed, '不延后');
  const cleared = await applyChoices(redo, restore, redo, [reset.id]);
  assert.deepEqual(directionContext(cleared).at(-1)?.adjustments, [
    { layer: 'p4', field: 'swayDelayMs', before: 130, after: 0 },
  ]);
  assert.deepEqual(at(cleared, 'p4'), at(author, 'p4'));
});

test('changing a bound sleeve keeps its lost side and turn response in the same author decision', async () => {
  const garment = { role: 'sleeve', side: 'right', sleeveFollow: 0.5 } as const;
  const base = await revise(await drawing(), [bind('p2', garment)]);
  const reassigned = await revise(draft(base), [bind('p2', { role: 'skirt' })]);
  const proposal = propose(base, reassigned, base);
  assert.equal(proposal.choices.length, 1);
  const [choice] = proposal.choices;
  assert.equal(choice.rebind, true);
  assert.match(choice.current, /衣袖.*右侧.*50%/);
  assert.match(choice.proposed, /裙摆.*默认.*关闭/);
  assert.equal(await applyChoices(base, reassigned, base, []), base);
  const accepted = await reopen(await applyChoices(base, reassigned, base, [choice.id]));
  assert.deepEqual(accepted.figure.structure.bindings.get('p2'), { role: 'skirt' });
  const tuned = await revise(base, [bind('p2', { ...garment, sleeveFollow: 0.8 })]);
  assert.equal(propose(base, reassigned, tuned).choices[0].conflict, true);
  const changed = await revise(draft(base), [bind('p2', { ...garment, sleeveFollow: 0.7 })]);
  const stale = propose(base, changed, accepted).choices[0];
  assert.ok(stale.conflict && stale.blocked);
  await assert.rejects(applyChoices(base, changed, accepted, [stale.id]), /绑定/);
  const keepFace = await revise(base, [motion(base, { openEyes: 0.7 })]);
  const [independent] = propose(base, changed, keepFace).choices;
  assert.equal(independent.conflict, false);
  const applied = await reopen(await applyChoices(base, changed, keepFace, [independent.id]));
  assert.equal(applied.figure.structure.motion.openEyes, 0.7);
  assert.deepEqual(applied.figure.structure.bindings.get('p2'), { ...garment, sleeveFollow: 0.7 });
});

test('a parent or role change cannot leave a delay on a layer that no longer swings', async () => {
  const base = await revise(await drawing(), [bind('p4', { role: 'skirt' })]);
  const delay = bind('p4', { role: 'skirt', swayDelayMs: 100 });
  const candidate = await revise(draft(base), [delay]);
  const changed = await revise(base, [bind('p4', { role: 'hair' })]);
  assert.ok(propose(base, candidate, changed).choices[0].conflict);
  const late = await revise(base, [delay]);
  for (const setting of [{ role: 'body' }, { role: 'skirt', follow: 'p1' }] as const) {
    const rebind = bind('p4', setting);
    const author = await revise(base, [rebind]);
    const [stale] = propose(base, candidate, author).choices;
    assert.ok(stale.conflict && stale.blocked);
    await assert.rejects(applyChoices(base, candidate, author, [stale.id]), /绑定/);
    for (const from of [base, late]) {
      const switched = await revise(draft(from), [rebind]);
      const items = propose(from, switched, late).choices;
      assert.equal(items.length, 1);
      const [item] = items;
      assert.equal(item.conflict, from === base);
      assert.match(item.current, /100 毫秒/);
      assert.match(item.proposed, /不延后/);
      const next = await reopen(await applyChoices(from, switched, late, [item.id]));
      assert.deepEqual(next.figure.structure.bindings.get('p4'), setting);
      assert.equal(propose(from, switched, next).choices.length, 0);
    }
    const independent = await revise(draft(author), [delay]);
    const choices = propose(author, independent, author).choices;
    assert.equal(choices.length, 1);
    const result = await applyChoices(author, independent, author, [choices[0].id]);
    assert.deepEqual(result.figure.structure.bindings.get('p4'), late.figure.structure.bindings.get('p4'));
  }
});

test('revising one brightness setting restores the source colours before each trial', async (t) => {
  tintCanvas(t);
  const author: Operation = {
    kind: 'shade', stain: { layers: ['p2', 'p3'], rect: [0, 0, 1, 1], shade: 0.8 },
  };
  const base = await revise(await drawing(), [author]);
  const light = (layer: string, shade: number, adjustment = 'a'.repeat(64)): Operation => ({
    kind: 'shade', adjustment, stain: { layers: [layer], shade },
  });
  const first = await revise(draft(base), [light('p2', 0.4), light('p3', 0.7)]);
  const second = await reopen(await revise(first, [light('p2', 0.56)]));
  assert.deepEqual(second.figure.structure.stains, [
    author.stain, { layers: ['p2'], shade: 0.56 }, { layers: ['p3'], shade: 0.7 },
  ]);
  const previous = await reopen({ ...second, doc: edit(second.doc, 'undo') });
  assert.deepEqual(previous.figure.structure.stains, first.figure.structure.stains);
  const undoLight = await revise(second, [light('p2', 1)]);
  assert.deepEqual(propose(base, undoLight, base).choices.map(c => c.id), ['art.p3']);
  const newer = await revise(base, [light('p3', 1.1, 'f'.repeat(64))]);
  const options = propose(base, second, newer).choices;
  assert.deepEqual(Object.fromEntries(options.map(c => [c.id, c.conflict])), { 'art.p2': false, 'art.p3': true });
  const chosen = await reopen(await applyChoices(base, second, newer, ['art.p2']));
  assert.deepEqual(chosen.figure.structure.stains, [
    author.stain, { layers: ['p3'], shade: 1.1 }, { layers: ['p2'], shade: 0.56 },
  ]);
  assert.equal(await applyChoices(base, second, chosen, ['art.p2']), chosen);
  const third = await revise(chosen, [light('p2', 0.9, 'b'.repeat(64))]);
  assert.equal(third.figure.structure.stains.length, 4);
  assert.throws(() => edit(base.doc, { ...author, adjustment: 'a'.repeat(64) }), /单独一层/);
});

test('a tint applies once over an existing mask and cannot miss its selection or erase another layer', async (t) => {
  tintCanvas(t);
  const base = await drawing();
  const author = await revise(base, [{ kind: 'shade', stain: { layers: ['p2', 'p3'], shade: 0.89 } }]);
  const candidate = await revise(draft(base), [
    { kind: 'shade', stain: { layers: ['p2'], shade: 0.7 } },
    { kind: 'shade', stain: { layers: ['p1'], shade: 0.95 } },
  ]);
  const [choice, independent] = propose(base, candidate, author).choices;
  assert.ok(choice.conflict);
  assert.equal(independent.conflict, false);
  const accepted = await applyChoices(base, candidate, author, [choice.id]);
  const saved = await reopen(accepted);
  assert.deepEqual(saved.figure.structure.stains, [
    { layers: ['p2', 'p3'], shade: 0.89 },
    { layers: ['p2'], shade: 0.7 },
  ]);
  assert.equal(await applyChoices(base, candidate, saved, [choice.id]), saved);
  const miss = await revise(draft(base), [
    { kind: 'shade', stain: { layers: ['p2'], shade: 0.7, rect: [0.8, 0.8, 1, 1] } },
  ]);
  await assert.rejects(applyChoices(base, miss, base, [choice.id]), /选区/);
  const patch: Operation = {
    kind: 'redraw',
    layer: 'p2',
    sourceName: 'arm_R',
    generated: true,
    settings: base.figure.structure.bindings.get('p2')!,
    png: 'AQID',
    digest: 'f'.repeat(64),
    bounds: [13, 66, 44, 88],
    keepShade: false,
  };
  // A valid in-memory preview must not be used to bypass payload verification.
  const doc = edit(draft(base).doc, patch);
  const figure = buildRevision(base.original, doc.past, new Map([[patch.digest, page.layers[2].texture]]));
  const broken = { ...base, figure, doc };
  const [ink] = propose(base, broken, author).choices;
  assert.match(ink.blocked!, /调色/);
  await assert.rejects(applyChoices(base, broken, author, [ink.id]), /调色/);
  await assert.rejects(applyChoices(base, broken, base, [ink.id]), /损坏/);
});

test('a later tint only splits its own edge decision, while a shared gap stays together', async (t) => {
  tintCanvas(t);
  const base = await drawing();
  const cleanup = (kind: 'edge' | 'paper' | 'outline') => {
    const textures = new Map<string, HTMLCanvasElement>();
    const changes = page.layers.slice(1, 4).map((item, i): Redraw => {
      const digest = String(i + 1).repeat(64);
      textures.set(digest, item.texture);
      return {
        kind: 'redraw', layer: item.id, sourceName: item.name,
        ...(kind === 'outline' ? (i === 1 ? { outlineFrom: 'p1' } : {}) : { cleanup: kind }),
        generated: true, settings: base.figure.structure.bindings.get(item.id)!,
        png: 'AQID', digest, bounds: [item.x, item.y, item.w, item.h], keepShade: true,
      };
    });
    const doc = edit(draft(base).doc, { kind: 'group', changes });
    const figure = buildRevision(base.original, doc.past, textures);
    return { ...base, figure, doc, page: figure.page, textures };
  };
  const edges = cleanup('edge');
  const [all] = propose(base, edges, base).choices;
  assert.deepEqual(all.edgeIds, ['p1', 'p2', 'p3']);
  assert.equal(all.proposed, '淡化亮边');
  const latest = await revise(base, [{ kind: 'shade', stain: { layers: ['p2'], shade: 0.8 } }]);
  const items = propose(base, edges, latest).choices;
  assert.deepEqual(items.map(x => [x.edgeIds, x.conflict]), [[['p1', 'p3'], false], [['p2'], true]]);
  const gap = propose(base, cleanup('paper'), latest).choices;
  assert.equal(gap.length, 1);
  assert.equal(gap[0].proposed, '清理底色');
  assert.equal(gap[0].conflict, true);
  const move = cleanup('outline');
  const [transfer] = propose(base, move, base).choices;
  assert.ok(transfer.rebind && !transfer.conflict);
  assert.match(transfer.proposed, /轮廓随「右臂」移动/);
  const reviewed = propose(base, move, latest).choices;
  assert.equal(reviewed.length, 1);
  assert.ok(reviewed[0].rebind && reviewed[0].conflict);
});

test('review a new support with its hand and cuff, independently of the original back layer', async (t) => {
  tintCanvas(t);
  const art = { ...page, layers: [...page.layers, layer('p5', '手套', 30, 123, 42, 39)] };
  const original = buildFigure(art, structure(art, []));
  const base = await revise(
    {
      ...(await start(Uint8Array.of(8, 9), '桌边', 'psd')),
      original,
      figure: original,
      basis: original.basis,
      page: art,
      textures: new Map(),
    },
    [bind('p4', { role: 'stationary' }), bind('p5', { role: 'fixed', follow: 'p2' })],
  );
  const added: Redraw = {
    kind: 'redraw',
    layer: 'p6',
    sourceName: '柜台',
    generated: true,
    scenePiece: true,
    settings: { role: 'stationary' },
    keepShade: true,
    insert: { anchor: 'p0', position: 'back' },
    bounds: [22, 147, 57, 30],
    digest: 'e'.repeat(64),
    png: 'AQID',
  };
  const textures = new Map([[added.digest, layer('p6', '柜台', ...added.bounds).texture]]);
  const proposed = (changes: Operation[]) => {
    const doc = edit(draft(base).doc, { kind: 'group', changes: [added, ...changes] });
    const figure = buildRevision(original, doc.past, textures);
    return { ...base, doc, figure, page: figure.page, textures };
  };
  const timing = motion(base, { blinkMs: 220 });
  const pairs = [{ hand: 'p5', cuff: 'p2' }];
  const grip = gripBinding(proposed([timing]).figure, added.layer, pairs);
  const repair = { ...added, settings: grip, insert: undefined, scenePiece: undefined };
  const next = proposed([bind(added.layer, grip), repair, timing]);
  assert.deepEqual(next.figure.issues, base.figure.issues);
  const item = (w: Active) => propose(base, next, w).choices.find((c) => c.id.startsWith('art.'))!;
  const slot = item(base);
  assert.doesNotMatch(slot.label, /face/);
  assert.match(slot.label, /柜台.*支撑.*手套.*右臂/);
  const withTint = proposed([
    bind(added.layer, grip),
    repair,
    { kind: 'shade', stain: { layers: ['p0'], shade: 1.1 } },
  ]);
  const independent = propose(base, withTint, base).choices;
  assert.equal(independent.length, 2);
  assert.ok(independent.some((choice) => choice.id === slot.id));
  const backdrop = independent.find((choice) => choice.id !== slot.id)!;
  assert.match(backdrop.label, /face.*调色/);
  const justTint = await applyChoices(base, withTint, base, [backdrop.id]);
  assert.equal(justTint.figure.structure.additions.size, 0);
  assert.equal(item(justTint).conflict, false);
  const tint = (id: string) => revise(base, [{ kind: 'shade', stain: { layers: [id], shade: 0.7 } }]);
  assert.equal(item(await tint('p0')).conflict, false);
  assert.equal(item(await tint('p3')).conflict, false);
  assert.equal(item(await tint('p2')).conflict, true);
  assert.equal(item(await tint('p5')).conflict, true);
  const arm = await revise(base, [motion(base, { arm: 0.2 })]);
  assert.equal(item(arm).conflict, true);
  assert.equal(item(await revise(base, [motion(base, { rightInward: 0.01 })])).conflict, true);
  assert.equal(item(await revise(base, [motion(base, { leftInward: 0.01 })])).conflict, false);
  const reordered = await revise(base, [{ kind: 'stack', layer: 'p0', inFrontOf: 'p1' }]);
  assert.equal(item(reordered).conflict, true);
  const altered = await revise(base, [bind('p5', { role: 'fixed', follow: 'p2', pivot: [0.1, 0.2] })]);
  assert.ok(item(altered).conflict);
  const partial = await applyChoices(base, next, altered, ['motion.blinkMs']);
  assert.equal(partial.figure.structure.motion.blinkMs, 220);
  assert.ok(!partial.figure.structure.additions.size);
  assert.ok(item(partial).conflict);
  assert.equal(item(next), undefined);
  const busy = await revise(base, [bind('p4', gripBinding(base.figure, 'p4', pairs))]);
  assert.ok(item(busy).blocked);
  await assert.rejects(applyChoices(base, next, busy, [slot.id]), /支撑|握持/);
  const previous = propose(base, busy, altered).choices[0];
  assert.match(previous.label, /film.*支撑/);
  assert.ok(previous.conflict);
  assert.ok(!previous.blocked);
  assert.equal(propose(base, busy, await tint('p0')).choices[0].conflict, false);
  assert.equal(propose(base, busy, await tint('p4')).choices[0].conflict, true);
  const kept = await applyChoices(base, busy, altered, [previous.id]);
  assert.deepEqual(kept.figure.structure.bindings.get('p5'), altered.figure.structure.bindings.get('p5'));
  assert.deepEqual(
    kept.figure.structure.bindings.get('p4')?.grip,
    busy.figure.structure.bindings.get('p4')?.grip,
  );
  const edited = await revise(next, [bind('p6', { role: 'stationary' })]);
  assert.ok(item(edited).blocked);
  const extra = {
    ...added,
    layer: 'p7',
    sourceName: '椅子',
    insert: { anchor: 'p6', position: 'back' as const },
  };
  const doc = edit(next.doc, extra);
  const figure = buildRevision(original, doc.past, textures);
  const later = { ...next, doc, figure, page: figure.page };
  const [stale] = propose(next, later, base).choices;
  assert.match(stale.blocked!, /图层/);
  await assert.rejects(applyChoices(next, later, base, [stale.id]), /图层/);
});
