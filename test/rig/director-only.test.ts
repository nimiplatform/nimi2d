import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { initializeCanvas, writePsd } from 'ag-psd';
import { sha256 } from '../../src/glb';
import { choices, produce } from '../../src/rig/agent/run';
import { Production } from '../../src/rig/agent/record';
import { available, productionTools } from '../../src/rig/agent/tools';
import { belongsTo, briefing, considered, recentFeedback, unanswered } from '../../src/rig/agent/direction';
import { applyChoices, propose } from '../../src/rig/agent/reconcile';
import { edit, start, unpack } from '../../src/rig/document';
import { prepare, revise, type Active } from '../../src/rig/project';
import { structure, type Motion } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

const noop = () => {};
const file = new File(['source'], '原画.png');
const limits = { maxCalls: 6, maxDrawings: 0 };
const paid = ['separate_ink', 'draw_layers', 'paint_open_eyes', 'restore_hidden'];
const source = { width: 80, height: 80 } as HTMLCanvasElement;

// Only the Canvas readback is supplied by the test. The real PSD, NRIG
// and production archive are written and decoded across independent jobs.
function image(width: number, height: number) {
  return { width, height, data: new Uint8ClampedArray(4 * width * height).fill(255) } as ImageData;
}
function surface(width = 0, height = 0) {
  let paint: ImageData;
  const ctx = {
    putImageData(value: ImageData) {
      paint = value;
    },
    getImageData() {
      return paint;
    },
    drawImage(src: HTMLCanvasElement) {
      paint = src.getContext('2d')!.getImageData(0, 0, src.width, src.height);
    },
  };
  return { width, height, getContext: () => ctx } as unknown as HTMLCanvasElement;
}

test('changing the model carries both the author baseline and the later proposal into a new review', async (t) => {
  initializeCanvas(surface, image);
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => surface() },
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const { scope, files, state } = local();
  const config = await choices(scope, false);
  const changed = { director: { provider: '新看图模型', revision: 'v2' } };
  const bytes = new Uint8Array(
    writePsd({
      width: 80,
      height: 80,
      imageData: image(80, 80),
      children: ['face', 'body'].map((name, i) => ({
        name,
        left: 16,
        top: 16 + i * 8,
        imageData: image(10, 10),
      })),
    }),
  );
  const doc = await start(bytes, '双层', 'psd');
  const base = await prepare(doc);
  const alter = (w: Active, values: Partial<Motion>) =>
    revise(w, [{ kind: 'motion', motion: { ...w.figure.structure.motion, ...values } }]);
  const current = await alter(base, { blinkMs: 260 });
  const moved = await alter(current, { turn: 1 });
  const author = await prepare({ ...moved, doc: edit(moved.doc, 'undo') });
  const job = await Production.start(scope, file, '缩短眨眼停顿', config, limits, noop, {
    take: author,
    feedback: { stageReference: true, at: 817, idleAt: 12800 },
  });
  const original = job.current.editBase!;
  const first = (await job.draft())!;
  const unchanged = await job.reviewFrom('candidate', changed, noop);
  assert.equal(unchanged.current.editBase?.idleAt, 12800);
  assert.equal(unchanged.current.editBase!.digest, unchanged.current.candidate!.digest);
  assert.equal(unchanged.current.editBase!.project, author.doc.id);

  await job.checkpoint(await alter(first, { blinkMs: 120 }), true, { undoable: true });
  await job.update({ status: 'paused', dismissed: true });
  const snapshots = structuredClone(job.current);
  const revision = await job.reviewFrom('candidate', changed, noop);
  const reopened = await Production.read(scope, revision.current.id, noop);
  assert.deepEqual(job.current, snapshots);
  assert.equal(reopened.current.dismissed, undefined);
  assert.equal(reopened.current.undoable, undefined);
  assert.equal(reopened.current.editBase?.at, 817);
  assert.equal(reopened.current.editBase?.idleAt, 12800);
  assert.equal(reopened.current.editBase?.stageReference, true);
  assert.equal(belongsTo(author, reopened.current), true);
  assert.equal(belongsTo(first, reopened.current), false);
  const a = await reopened.editSource(),
    b = (await reopened.draft())!;
  assert.notEqual(a.doc.id, first.doc.id);
  assert.equal(a.doc.id, b.doc.id);
  assert.deepEqual({ ...a.doc, id: author.doc.id }, author.doc);
  assert.deepEqual(a.bytes, author.bytes);
  assert.deepEqual(a.basis, author.basis);
  const latest = await alter(author, { gaze: 0.65 });
  const changes = propose(a, b, latest).choices;
  assert.deepEqual(
    changes.map((c) => [c.id, c.conflict]),
    [['motion.blinkMs', false]],
  );
  const result = await applyChoices(a, b, latest, ['motion.blinkMs']);
  assert.equal(result.figure.structure.motion.gaze, 0.65);
  assert.equal(result.figure.structure.motion.blinkMs, 120);

  await reopened.update({ dismissed: true });
  await reopened.checkpoint(await alter(b, { blinkMs: 180 }), true);
  assert.equal((await Production.read(scope, reopened.current.id, noop)).current.dismissed, undefined);
  const again = await reopened.reviewFrom('candidate', config, noop);
  assert.equal((await again.editSource()).figure.structure.motion.blinkMs, 260);
  assert.equal((await again.draft())!.figure.structure.motion.blinkMs, 180);
  assert.equal(again.current.editBase?.project, author.doc.id);

  // A broken baseline cannot be replaced with an intact working copy.
  const path = 'rig/production/' + job.current.id + '/take-' + original.number + '.nrig';
  files.get(path)![0] ^= 1;
  const before = [...files.keys()];
  await assert.rejects(job.reviewFrom('candidate', changed, noop), /开始修改时/);
  assert.deepEqual([...files.keys()], before);
  assert.equal((await reopened.editSource()).figure.structure.motion.blinkMs, 260);
  assert.equal(state.requests, 0);
});

function local() {
  const reads: string[] = [];
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const state = { drawing: false, vision: true, requests: 0 };
  const denied = () => {
    state.requests++;
    throw Error('unexpected AI request');
  };
  const inputRoles = [
    { role: 'reference', mediaKind: 'image', carrierMode: 'artifact_only', acceptedMimeTypes: ['image/png'] },
  ];
  const toolUse = {
    supportsSync: true,
    supportsSingleCall: true,
    supportsToolResultRoundTrip: true,
    supportedToolSpecKinds: ['function'],
    supportedToolChoiceModes: ['required'],
  };
  const assets = {
    async list({ prefix }: { prefix: string }) {
      return {
        assets: [...files.keys()]
          .filter((p) => !prefix || p === prefix || (prefix.endsWith('/') && p.startsWith(prefix)))
          .map((relativePath) => ({ relativePath, updatedAt: '2026' })),
      };
    },
    async write({ relativePath, body }: { relativePath: string; body: Uint8Array<ArrayBuffer> }) {
      files.set(relativePath, body.slice());
      return { sha256: 'sha256:' + (await sha256(body)) };
    },
    async read({ relativePath }: { relativePath: string }) {
      const data = files.get(relativePath)!;
      return { body: [data], asset: { sizeBytes: data.length, sha256: 'sha256:' + (await sha256(data)) } };
    },
  };
  const scope = {
    signal: new AbortController().signal,
    client: {
      storage: { assets },
      ai: { artifacts: { uploadStream: denied }, scenarioJobs: { submit: denied, lookupSubmission: denied } },
      aiConfig: {
        async get({ slotId }: { slotId: string }) {
          reads.push(slotId);
          const text = slotId === 'director';
          if (!text && slotId !== 'illustrate') throw new Error(slotId);
          const selection = {
            capabilityContract: text ? 'text.generate' : 'image.generate',
            state: 'ready',
            resource: {
              oneofKind: 'local',
              local: { label: slotId, loadoutRef: slotId, configuredFeatures: ['input.image'] },
            },
            capabilityProfile: {
              inputRoles,
              detail: text
                ? { oneofKind: 'text', text: { toolUse } }
                : {
                    oneofKind: 'image',
                    image: { supportedOutputFormats: ['png', 'svg'], supportedSizes: [] },
                  },
            },
          };
          return {
            revision: text ? 'v1' : 'i1',
            effectiveSelections: (text ? state.vision : state.drawing) ? [selection] : [],
          };
        },
      },
    },
  } as unknown as NimiAppScope;
  return { scope, reads, files, state };
}

async function take(): Promise<Active> {
  const texture = {
    width: 10,
    height: 10,
    getContext: () => ({
      getImageData: () => ({ width: 10, height: 10, data: new Uint8ClampedArray(400).fill(255) }),
    }),
  } as unknown as HTMLCanvasElement;
  const layers = ['face', 'body'].map((name, i) => ({
    id: 'p' + i,
    name,
    x: 16,
    y: 16 + 8 * i,
    w: 10,
    h: 10,
    texture,
  }));
  const page = { w: 80, h: 80, layers, warnings: [] };
  const figure = buildFigure(page, structure(page, []));
  return {
    ...(await start(Uint8Array.of(1, 2, 3), '作品', 'svg')),
    page,
    figure,
    original: figure,
    basis: figure.basis,
    textures: new Map(),
  };
}

test('only a confirmed unavailable action allows a new decision on the saved take', async (t) => {
  // The actual director, durable submissions and allowance use a local
  // image decoder and a transport that refuses the proposed operation.
  class Decoded {
    naturalWidth = 80;
    naturalHeight = 80;
    async decode() {}
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: Decoded });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: () => ({ getContext: () => ({ drawImage: noop }), toDataURL: () => 'data:image/png;base64,AQ==' }) },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'Image');
    Reflect.deleteProperty(globalThis, 'document');
  });
  for (const kind of ['declined', 'uncertain', 'pause', 'budget', 'timeout', 'other']) {
    const { scope, state } = local();
    state.drawing = true;
    const config = await choices(scope);
    const job = await Production.start(scope, file, '保留原来的眼神', config, { maxCalls: 6, maxDrawings: 1 }, noop);
    const work = await take();
    await job.checkpoint(work, true, { needsFace: true, originalEyes: 'open' });
    const before = job.current.candidate?.digest;
    job.draft = async () => work;
    if (kind === 'budget') await job.update({ calls: 5 });
    const calls = job.current.calls;
    const prompts: string[] = [];
    Object.assign(scope.client.ai, {
      artifacts: { uploadStream: async () => ({ artifactId: 'source' }) },
      scenario: {
        async execute(input: { messages: unknown[] }) {
          prompts.push(JSON.stringify(input.messages));
          throw Object.assign(Error('private_payload'), {
            reasonCode: kind === 'timeout' ? 'AI_PROVIDER_TIMEOUT' : 'AI_TOOL_CALL_INVALID',
            diagnostic: { layer: 'wire_decode', field: kind === 'other' ? 'tool_calls' : 'tool_calls.undeclared' },
            ...(kind === 'uncertain' && { interruption: { resubmitDisposition: 'outcome-uncertain' } }),
          });
        },
      },
    });
    await produce(job, config, { signal: scope.signal, progress: noop, pause: () => !!prompts.length && kind === 'pause' });
    const r = (await Production.read(scope, job.current.id, noop)).current;
    assert.equal(prompts.length, kind === 'declined' ? 2 : 1, kind);
    assert.equal(r.submission, prompts.length);
    assert.equal(r.timings?.length, prompts.length);
    assert.equal(!!r.timings?.[0].unavailableAction, ['declined', 'pause', 'budget'].includes(kind));
    assert.equal(r.calls - calls, prompts.length);
    assert.equal(r.waiting, kind === 'uncertain' || kind === 'timeout');
    assert.equal(r.status, 'paused');
    assert.equal(r.candidate?.digest, before);
    assert.equal(r.drawings, 0);
    assert.equal(state.requests, 0);
    if (prompts.length === 2) {
      assert.notEqual(prompts[0], prompts[1]);
      assert.doesNotMatch(prompts[1], /private_payload/);
      assert.match(prompts[1], /last action was unavailable/);
    }
  }
});

test('the next answer carries the actual unanswered exchange but only the artist sets locks', async () => {
  const { scope, state } = local();
  const config = await choices(scope, false);
  const work = await take();
  const request = '看起来有点僵。锁定注视曲线。';
  const response = '要让动作轻一点，还是转头快一点？闭眼停顿 190 毫秒。';
  const feedback = { at: 1680, stageReference: false };
  const question = await Production.start(scope, file, request, config, limits, noop, {
    take: work,
    feedback,
  });
  await question.update({ status: 'review', result: response });
  const prior = (await Production.read(scope, question.current.id, noop)).current;
  const dialogue = unanswered(work, prior);
  assert.deepEqual(dialogue, [{ request, response }]);
  assert.equal(unanswered(await take(), prior), undefined);
  assert.equal(unanswered(work, { ...prior, dismissed: true }), undefined);
  assert.equal(unanswered(work, { ...prior, waiting: true }), undefined);
  assert.equal(unanswered(work, { ...prior, status: 'working' }), undefined);
  const reply = await Production.start(scope, file, '第一种', config, limits, noop, {
    take: work,
    feedback: { ...feedback, dialogue },
  });
  const saved = await Production.read(scope, reply.current.id, noop);
  const context = briefing(saved.current);
  for (const text of [request, response, '第一种']) assert.ok(context.includes(text));
  assert.equal(saved.current.maxDrawings, 0);
  assert.deepEqual(saved.readyIssues(), []);
  const motion = { ...work.figure.structure.motion, gaze: 0.63 };
  const altered = { ...work, figure: { ...work.figure, structure: { ...work.figure.structure, motion } } };
  await assert.rejects(saved.checkpoint(altered, true), /注视曲线已锁定/);
  await saved.update({ status: 'review', result: '想要更轻还是慢一点？' });
  assert.equal(unanswered(work, saved.current)?.length, 2);
  assert.equal(state.requests, 0);
});

test('keeping the original leaves a review question answerable without adopting the rejected candidate', async () => {
  const { scope, state } = local();
  const config = await choices(scope, false);
  const work = await take();
  const before = work.doc.revision;
  const feedback = { at: 1600, stageReference: false };
  const request = '笑起来有点奇怪。';
  const response = '想保留原来的笑容，还是换个口型？';
  const job = await Production.start(scope, file, request, config, limits, noop, { take: work, feedback });
  const trial = await revise(work, [
    { kind: 'motion', motion: { ...work.figure.structure.motion, mouth: 0.22 } },
  ]);
  await job.checkpoint(trial, true);
  await job.update({ status: 'review', result: response });
  assert.notEqual(job.current.candidate!.digest, job.current.editBase!.digest);
  assert.equal(unanswered(work, job.current), undefined);
  await job.update({ keptCurrent: true });
  const review = await Production.read(scope, job.current.id, noop);
  assert.equal(considered(work, review.current), true);
  const dialogue = unanswered(work, review.current);
  assert.deepEqual(dialogue, [{ request, response }]);
  assert.equal(unanswered(await take(), review.current), undefined);
  const next = await Production.start(scope, file, '第一个。', config, limits, noop, {
    take: work, feedback: { ...feedback, dialogue },
  });
  assert.equal(next.current.candidate!.digest, next.current.editBase!.digest);
  const nextSource = await unpack(await next.takeBytes());
  assert.equal(next.current.editBase!.project, work.doc.id);
  assert.equal(nextSource.doc.original, work.doc.original);
  assert.deepEqual(nextSource.doc.past, work.doc.past);
  assert.notDeepEqual(nextSource.doc.past, trial.doc.past);
  assert.ok(briefing(next.current).includes(response));
  assert.equal(work.doc.revision, before);
  await review.update({ dismissed: true });
  assert.equal(unanswered(work, (await Production.read(scope, job.current.id, noop)).current), undefined);
  assert.equal(state.requests, 0);
});

test('only a matching local turn consumes a saved draft, even if a newer proposal repeats the words', async () => {
  const { scope, state } = local();
  const config = await choices(scope, false);
  const base = await take();
  const draftId = crypto.randomUUID();
  const send = async (work: Active, id: string) => {
    const job = await Production.start(scope, file, '保留这个眼神', config, limits, noop, {
      take: work,
      feedback: { stageReference: false, at: 1370, draftId: id },
    });
    return (await Production.read(scope, job.current.id, noop)).current;
  };
  const older = await send(base, draftId);
  const newer = await send(base, crypto.randomUUID());
  const unrelated = await send(await take(), draftId);
  const history = async function* () {
    for (const record of [unrelated, newer, older]) yield { record };
  };
  const saved = await recentFeedback(base, history(), draftId, () => true);
  assert.equal(saved?.submitted, true);
  assert.equal(saved?.latest?.id, newer.id);
  const retyped = await recentFeedback(base, history(), crypto.randomUUID(), () => true);
  assert.equal(retyped?.submitted, false);
  assert.equal(await recentFeedback(base, history(), draftId, () => false), undefined);
  assert.equal(state.requests, 0);
});

test('editing a saved take reads only the director and keeps the zero drawing budget across reopen', async () => {
  const { scope, reads, state } = local();
  const config = await choices(scope, false);
  assert.deepEqual(reads, ['director']);
  assert.ok(!('illustrator' in config));
  const base = await take();
  const job = await Production.start(scope, file, '缩短眨眼停顿', config, limits, noop, {
    take: base,
    feedback: { stageReference: true, at: 890, idleAt: 7460 },
  });
  const restored = await Production.read(scope, job.current.id, noop);
  assert.equal(restored.current.editBase?.project, base.doc.id);
  assert.equal(restored.current.editBase?.at, 890);
  assert.equal(restored.current.editBase?.idleAt, 7460);
  assert.ok(!('illustrator' in restored.current) && !('illustrationRevision' in restored.current));
  assert.equal(restored.current.maxDrawings, 0);
  state.drawing = true;
  const both = await choices(scope);
  for (const model of [undefined, both.illustrator]) {
    const names = productionTools(restored, source, model, scope.signal, noop, () => false)
      .snapshot()
      .tools()
      .map((t) => t.tool.name);
    assert.ok(names.includes('direct_motion') && available(restored, 'direct_motion', model));
    for (const name of paid) {
      assert.equal(available(restored, name, model), false);
      assert.ok(!names.includes(name));
    }
  }
  await assert.rejects(restored.update({ maxDrawings: 1 }), /额度/);
  await assert.rejects(
    restored.update({ illustrator: '替换', illustrationRevision: 'i2', maxDrawings: 1 }),
    /另开/,
  );
  await assert.rejects(restored.update({ painting: { request: crypto.randomUUID(), task: 1 } }), /额度/);
  await assert.rejects(
    produce(restored, both, { signal: scope.signal, pause: () => false, progress: noop }),
    /不一致/,
  );
  assert.equal(state.requests, 0);
});

test('a missing image model cannot silently turn an illustration or paid restoration into a motion edit', async () => {
  const { scope, files, state } = local();
  await assert.rejects(choices(scope), /绘图模型/);
  const config = await choices(scope, false),
    seed = await take();
  await assert.rejects(Production.start(scope, file, '新画', config, limits, noop), /绘图模型/);
  await assert.rejects(
    Production.start(scope, file, '修补', config, { ...limits, maxDrawings: 1 }, noop, { take: seed }),
    /绘图模型/,
  );
  await assert.rejects(
    Production.start(scope, file, '补眼', config, limits, noop, { take: seed, eyesOnly: true }),
    /绘图模型/,
  );
  assert.equal(files.size, 0);
  state.vision = false;
  await assert.rejects(choices(scope, false), /看图/);
  assert.equal(state.requests, 0);
});

test('a previously obtained drawing tool cannot submit after losing its authorized budget', async () => {
  const { scope, state } = local();
  state.drawing = true;
  const config = await choices(scope);
  const job = await Production.start(scope, file, '分层', config, { ...limits, maxDrawings: 1 }, noop);
  const slot = config.illustrator!;
  const registered = productionTools(job, source, slot, scope.signal, noop, () => false)
    .snapshot()
    .tools();
  const tool = registered.find((t) => t.tool.name === 'draw_layers')!.tool;
  assert.ok(available(job, 'draw_layers', slot));
  assert.equal(available(job, 'draw_layers', { ...slot, revision: 'i2' }), false);
  await assert.rejects(
    produce(job, await choices(scope, false), { signal: scope.signal, pause: () => false, progress: noop }),
    /不一致/,
  );
  await job.update({ maxDrawings: 0 });
  const result = await tool.execute(
    { plan: 'Trace the reference in separate layers.', reason: '检查绘图许可' },
    { taskId: 1 } as ToolExecutionApi,
    BACKGROUND_CONTEXT,
  );
  assert.ok(result.isError);
  assert.match(JSON.stringify(result.output), /没有授权/);
  assert.equal(job.current.drawings, 0);
  assert.equal(state.requests, 0);
});

test('a revision with a separate repair allowance never offers to redraw the whole original', async () => {
  const { scope, state } = local();
  state.drawing = true;
  const config = await choices(scope);
  const job = await Production.start(scope, file, '修补遮挡', config, { ...limits, maxDrawings: 1 }, noop, {
    take: await take(),
    feedback: { stageReference: false, at: 720 },
  });
  const tools = productionTools(job, source, config.illustrator, scope.signal, noop, () => false)
    .snapshot()
    .tools();
  for (const name of ['draw_layers', 'separate_ink']) {
    assert.equal(available(job, name, config.illustrator), false);
    assert.ok(!tools.some((t) => t.tool.name === name));
  }
  assert.equal(state.requests, 0);
});
