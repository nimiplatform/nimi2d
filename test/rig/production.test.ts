import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { compile } from '@earendil-works/pi-schema';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../../src/glb';
import { completeDrawing, draw, layerChoice, mapBytes } from '../../src/rig/agent/artwork';
import {
  answerReview,
  canAnswerReview,
  canRequestEyes,
  canResume,
  canReviewMap,
  correctionLimit,
  listProductions,
  productionBudgets,
  Production,
} from '../../src/rig/agent/record';
import { eyeFrame, readOpening } from '../../src/rig/agent/eye-art';
import { available, motionGuidance, productionTools } from '../../src/rig/agent/tools';
import {
  edit, importProject, pack, portable, reviewChanged, savedDraft, start, unpack,
} from '../../src/rig/document';
import { inspectReference, keepReference, readIllustration, readReference } from '../../src/rig/reference';
import { describe, type Choice } from '../../src/rig/illustrate';
import { revise, type Active } from '../../src/rig/project';
import { defaultMotion, eyeTimes, sample, structure, type Page } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

const source = { width: 48, height: 64 } as HTMLCanvasElement;
const noop = () => {};
const privateError = 'private-store-location';

// Only byte storage and the drawing service are substituted. A submit can
// succeed remotely even though its reply never reaches the caller.
async function session() {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const submits: string[] = [],
    lookups: string[] = [];
  const svg = new TextEncoder().encode('<svg>incomplete</svg>');
  const info = async (relativePath: string) => {
    const data = files.get(relativePath);
    if (!data) throw new Error(privateError);
    return {
      relativePath,
      sizeBytes: data.length,
      sha256: 'sha256:' + (await sha256(data)),
      updatedAt: '2026-12-18',
    };
  };
  const assets = {
    async list({ prefix }: { prefix: string }) {
      return {
        assets: await Promise.all(
          [...files.keys()]
            .filter((path) => !prefix || path === prefix || (prefix.endsWith('/') && path.startsWith(prefix)))
            .map(info),
        ),
      };
    },
    async read({ relativePath }: { relativePath: string }) {
      const asset = await info(relativePath);
      return {
        asset,
        body: (async function* () {
          yield files.get(relativePath)!;
        })(),
      };
    },
    async write({
      relativePath,
      body,
      expectedSha256,
    }: {
      relativePath: string;
      body: Uint8Array<ArrayBuffer>;
      expectedSha256?: string;
    }) {
      const prior = files.has(relativePath) ? (await info(relativePath)).sha256 : undefined;
      if (prior !== expectedSha256) throw new Error(privateError);
      files.set(relativePath, body.slice());
      return info(relativePath);
    },
  };
  const jobs = {
    async submit(_: unknown, options: { clientSubmissionId: string }) {
      submits.push(options.clientSubmissionId);
      throw new Error('lost response');
    },
    async lookupSubmission(id: string) {
      lookups.push(id);
      return {
        job: {
          jobId: 'drawing',
          status: 'completed',
          artifacts: [{ mimeType: 'image/svg+xml', artifactId: 'guide' }],
        },
      };
    },
  };
  const scope = {
    signal: new AbortController().signal,
    client: {
      storage: { assets },
      aiConfig: {
        get: async () => ({
          revision: '7',
          effectiveSelections: [
            {
              capabilityContract: 'image.generate',
              state: 'ready',
              resource: { oneofKind: 'local', local: { label: '绘图' } },
              capabilityProfile: {
                detail: {
                  oneofKind: 'image',
                  image: { supportedOutputFormats: ['svg'], supportedSizes: [] },
                },
                inputRoles: [
                  {
                    role: 'reference',
                    mediaKind: 'image',
                    carrierMode: 'artifact_only',
                    acceptedMimeTypes: ['image/png'],
                  },
                ],
              },
            },
          ],
        }),
      },
      ai: {
        scenarioJobs: jobs,
        artifacts: {
          uploadStream: async () => ({ artifactId: 'reference' }),
          read: async () => ({ mimeType: 'image/svg+xml', bytes: svg, sizeBytes: svg.length }),
        },
      },
    },
  } as unknown as NimiAppScope;
  const choice = await describe(scope);
  const job = await Production.start(
    scope,
    new File(['source'], '衣袖.png'),
    '左袖',
    {
      director: { provider: '视觉', revision: '1' },
      illustrator: choice,
    },
    { maxCalls: 8, maxDrawings: 2 },
    noop,
  );
  const reopen = () => Production.read(scope, job.current.id, noop);
  return { job, choice, files, reopen, submits, lookups, jobs, svg };
}

async function invoke(job: Production, choice: Choice, taskId: number, name: string, args: object) {
  const tools = productionTools(job, source, choice, job.scope.signal, noop, () => false)
    .snapshot()
    .tools();
  const entry = tools.find((t) => t.tool.name === name);
  assert.ok(entry);
  return entry.tool.execute(args, { taskId } as ToolExecutionApi, BACKGROUND_CONTEXT);
}

const plan = '保留左袖与皮肤的重叠，分开各层，袖口随手臂移动。';

test('answering an initial review keeps the original brief and cannot unlock a missing receipt or drawing', async () => {
  const { job, reopen, submits } = await session();
  await job.checkpoint(await candidate(), true, { needsFace: true, originalEyes: 'closed' });
  const question = '希望先睁眼，还是保持原来的笑容？';
  await job.update({ status: 'review', result: question });
  const r = (await reopen()).current;
  assert.equal(canAnswerReview(r), true);
  const next = answerReview(r, '  第一个。  ');
  assert.deepEqual(next, { intent: '左袖\n第一个。', question, answer: '第一个。' });
  assert.equal(answerReview(r, ' '), undefined);
  assert.throws(() => answerReview(r, '字'.repeat(1600)), /缩短/);
  for (const changed of [
    { ...r, waiting: true },
    { ...r, drawings: r.maxDrawings },
    { ...r, calls: r.maxCalls - 3 },
    { ...r, status: 'ready' as const },
  ]) {
    assert.equal(canResume(changed), false);
    assert.throws(() => answerReview(changed, '第一个。'), /重新打开/);
  }
  assert.deepEqual((await reopen()).current, r);
  assert.equal(submits.length, 0);
});

test('the director can shorten its own draft before the first drawing without spending a drawing or exposing the draft', async () => {
  const { job, choice, submits, lookups, reopen } = await session();
  const tools = productionTools(job, source, choice, job.scope.signal, noop, () => false)
    .snapshot()
    .tools();
  const names = [
    { label: '白衣', role: 'body', overlap: 1 },
    { label: '面部', role: 'face', overlap: 1 },
    { label: '头发', role: 'hair', overlap: 1 },
  ];
  const parts = structuredClone(names);
  parts[1].label = 'private-label-' + 'x'.repeat(90);
  let step = 0;
  for (const [name, args, notice] of [
    ['separate_ink', { parts, reason: '分层' }, /part 2.*90/],
    ['draw_layers', { plan: 'private-plan-' + 'x'.repeat(6144), reason: '描绘' }, /6144/],
    ['draw_layers', { plan, reason: 'private-note-' + 'x'.repeat(160) }, /160/],
  ] as const) {
    const tool = tools.find((entry) => entry.tool.name === name)!.tool;
    // The complete suggestion must reach the app's editorial check.
    assert.ok(compile(tool.parameters).check(args));
    await job.reserveDecision(job.scope.signal);
    await job.update({ waiting: false });
    const reply = await invoke(job, choice, ++step, name, args);
    assert.ok(reply.isError);
    assert.match(JSON.stringify(reply.output), notice);
    assert.doesNotMatch(JSON.stringify([reply.output, job.current.steps]), /private-/);
    assert.equal(reply.control?.terminate, false);
    assert.equal(job.current.drawings, 0);
    assert.equal(job.current.painting, undefined);
    assert.equal(job.current.candidate, undefined);
    assert.equal(job.current.calls, step);
  }
  assert.equal(lookups.length + submits.length, 0);
  const separation = tools.find((entry) => entry.tool.name === 'separate_ink')!.tool;
  assert.ok(!compile(separation.parameters).check({ parts: names.slice(0, 1), reason: '分层' }));
  const saved = await reopen();
  assert.ok(available(saved, 'draw_layers', choice));
  await invoke(saved, choice, ++step, 'draw_layers', { plan, reason: '开始分层' });
  assert.equal(submits.length, 1);
  assert.equal(saved.current.drawings, 1);
});

test('reopening a submitted drawing reuses its identity and replay cannot buy a replacement for a rejected guide', async () => {
  const { job, choice, reopen, submits, lookups, svg } = await session();
  const paint = (job: Production, task = 12) => draw(job, task, source, choice, plan, job.scope.signal, noop);
  await assert.rejects(paint(job), /lost response/);
  const recovered = await reopen();
  assert.deepEqual(recovered.current.painting, { task: 12, request: submits[0] });
  await assert.rejects(paint(recovered, 13), /原请求/);
  const drawing = await paint(recovered);
  assert.deepEqual(drawing, { id: submits[0], bytes: svg });
  // Stop after the local SVG is stored but before import.
  const stored = await reopen();
  assert.deepEqual(await paint(stored), drawing);
  await assert.rejects(completeDrawing(stored, source, { ...drawing, id: crypto.randomUUID() }));
  assert.equal(await completeDrawing(stored, source, drawing), undefined);
  const rejected = await reopen();
  assert.equal(rejected.current.painting, undefined);
  assert.equal(rejected.current.candidate, undefined);
  assert.equal(rejected.current.drawings, 1);
  const replay = await invoke(rejected, choice, 12, 'draw_layers', { plan, reason: '分层' });
  assert.ok(replay.isError);
  assert.deepEqual(lookups, [submits[0]]);
  assert.equal(submits.length, 1);
  assert.notEqual((await reopen()).current.status, 'ready');
  // A fresh, explicit decision may use the second and last authorized drawing.
  await invoke(rejected, choice, 13, 'draw_layers', { plan, reason: '分层稿无法导入，重新绘制' });
  assert.equal(submits.length, 2);
  assert.notEqual(submits[1], submits[0]);
  assert.ok(!available(await reopen(), 'draw_layers'));
});

test('a failed replacement drawing leaves the verified cut and its outstanding facial edit available', async () => {
  const { job, reopen, choice, svg, submits } = await session();
  await job.checkpoint(await candidate(), true, { needsFace: true, originalEyes: 'open' });
  const old = job.current.candidate!;
  const key = crypto.randomUUID();
  await job.update({ painting: { task: 9, request: key }, drawings: 1 });
  await completeDrawing(job, source, { id: key, bytes: svg });
  const current = await reopen();
  assert.deepEqual(current.current.candidate, old);
  assert.equal(current.current.needsFace, true);
  assert.equal(current.current.originalEyes, 'open');
  assert.equal(current.current.failedDrawing, 'svg');
  assert.ok(available(current, 'mark_features', choice));
  assert.equal(available(current, 'draw_layers', choice), false);
  assert.deepEqual(submits, []);
});

test('review the exact saved eye study without paying to replace it or inheriting a stale opening', async () => {
  const { job, files, submits, lookups, reopen } = await session();
  const work = await candidate();
  await job.checkpoint(work, true, { needsFace: true, originalEyes: 'closed' });
  const request = crypto.randomUUID();
  const bytes = Uint8Array.of(3, 4, 5);
  const opening = {
    target: job.current.candidate!.digest,
    eyes: { viewerLeft: [20, 30, 100, 180], viewerRight: [25, 237, 103, 400] },
    digest: await sha256(bytes),
    request,
  };
  await job.update({ opening, status: 'review', calls: 5, drawings: 2 });
  const config = { director: { provider: 'new director', revision: '8' } };
  const parent = (await reopen()).current;
  const patch = 'rig/patches/' + request;
  const meta = { id: request, revision: '7', reference: 'original', provider: 'illustrator', mask: 'eyes', instruction: '', time: 1 };
  const store = (v: object) => files.set(patch + '.json', new TextEncoder().encode(JSON.stringify(v)));
  const study = async () => {
    const old = await reopen();
    old.draft = async () => work;
    return old.reviewFrom('candidate', config, noop);
  };
  store(meta);
  await assert.rejects(study(), /补画/);
  files.set(patch + '.png', Uint8Array.of(0));
  await assert.rejects(study(), /补画/);
  files.set(patch + '.png', bytes);
  store({ ...meta, mask: undefined });
  await assert.rejects(study(), /补画/);
  store(meta);
  const review = await study();
  assert.deepEqual((await reopen()).current, parent);
  assert.notEqual(review.current.candidate!.digest, opening.target);
  assert.deepEqual(review.current.opening, { ...opening, target: review.current.candidate!.digest });
  assert.equal(review.current.maxDrawings, 0);
  assert.ok(available(review, 'mark_features'));
  assert.equal(available(review, 'paint_open_eyes'), false);
  assert.equal(available(review, 'inspect_ink'), false);
  await review.checkpoint(work, true);
  assert.equal(review.current.opening, undefined);
  await job.update({ opening: { ...opening, target: 'sha256:' + '0'.repeat(64) } });
  await assert.rejects(study(), /分层/);
  assert.deepEqual([submits, lookups], [[], []]);
});

test('a moving object can use a verified paired source without a background permit or another drawing', async () => {
  const { job, choice, submits } = await session();
  const work = await candidate();
  work.doc.kind = 'psd';
  work.doc.generated = false;
  await job.checkpoint(work, true);
  const candidateRef = job.current.candidate!;
  job.unbound = [];
  job.revealed = { digest: candidateRef.digest, masks: new Map(), areas: [] };
  assert.equal(job.canExtractProp, false);
  assert.equal(job.canExtractAccessory, true);
  assert.ok(available(job, 'extract_prop'));
  const trace = { name: '饰带', path: 'M1 2H27V34Z', reason: '找回发饰', take: candidateRef.number };
  const invalid = await invoke(job, choice, 41, 'extract_prop', trace);
  assert.ok(invalid.isError);
  const mixed = await invoke(job, choice, 42, 'extract_prop', { ...trace, follow: 'p1', inFrontOf: 'p0' });
  assert.ok(mixed.isError);
  assert.match(JSON.stringify(mixed.output), /只选一种/);
  assert.equal(job.paintReview, undefined);
  assert.deepEqual(job.current.candidate, candidateRef);
  await job.checkpoint(work, true, { editing: { stageReference: true, at: 0, project: work.doc.id } });
  job.unbound = [];
  job.revealed = { digest: job.current.candidate!.digest, masks: new Map(), areas: [] };
  assert.equal(available(job, 'extract_prop'), false);
  assert.equal(job.canExtractAccessory, false);
  const blocked = await invoke(job, choice, 43, 'extract_prop', {
    ...trace,
    take: job.current.candidate!.number,
    inFrontOf: 'p0',
  });
  assert.ok(blocked.isError);
  assert.equal(job.paintReview, undefined);
  assert.deepEqual(submits, []);
});

test('a first commission can keep the original scene before handing a cutout to the artist', async () => {
  const { job, choice, submits, reopen } = await session();
  const request = '保留整幅原画的构图和背景';
  await job.update({ intent: request });
  const work = await candidate();
  work.doc.kind = 'psd';
  await job.checkpoint(work, true);
  const name = 'restore_backdrop';
  const take = job.current.candidate!;
  const inspect = (owner: Production) => {
    owner.unbound = [];
    owner.revealed = { digest: take.digest, masks: new Map(), areas: [] };
    return available(owner, name);
  };
  assert.equal(available(job, name), false, 'the current pose has not been inspected');
  assert.equal(inspect(job), true);
  const stored = await unpack(await job.takeBytes());
  const resumed = await reopen();
  resumed.inspect({ ...work, ...stored });
  assert.equal(inspect(resumed), true);
  assert.equal(resumed.canRecoverInk, true);
  const wrong = await invoke(resumed, choice, 40, name, { take: take.number, request: '模型建议保留场景' });
  assert.ok(wrong.isError);
  assert.match(JSON.stringify(wrong.output), /作者/);
  assert.equal(resumed.paintReview, undefined);
  for (const sourceLink of [
    undefined,
    { ...stored.sourceLink!, production: crypto.randomUUID() },
    { ...stored.sourceLink!, original: 'd'.repeat(64) },
    { ...stored.sourceLink!, digest: 'sha256:' + 'b'.repeat(64) },
  ]) {
    resumed.inspect({ ...work, sourceLink });
    assert.equal(inspect(resumed), false);
    assert.equal(resumed.canRecoverInk, false);
  }
  resumed.inspect({ ...work, ...stored });
  await resumed.update({ needsFace: true });
  assert.equal(inspect(resumed), false);
  assert.equal(resumed.current.candidate?.digest, take.digest);
  assert.deepEqual(submits, []);
});

test('an eye or underpainting study never directs the next decision to an unavailable binding tool', async () => {
  const { job, reopen, submits } = await session();
  await job.checkpoint(await candidate(), true);
  await job.update({ calls: 2, maxCalls: 6 });
  for (const scope of ['eyesOnly', 'restoreOnly'] as const) {
    const limited = await reopen();
    await limited.update({ [scope]: true });
    limited.unbound = ['p1'];
    assert.equal(available(limited, 'adjust_parts'), false);
    assert.equal(available(limited, 'finish_take'), true);
    assert.match(motionGuidance(limited, false), /finish_take.*review/);
    assert.doesNotMatch(motionGuidance(limited, true), /adjust_parts/);
    limited.unbound = [];
    if (scope === 'eyesOnly') assert.match(motionGuidance(limited, false), /check_face/);
    await limited.update({ [scope]: undefined });
  }
  const editing = await reopen();
  editing.unbound = ['p1'];
  assert.equal(available(editing, 'adjust_parts'), true);
  assert.match(motionGuidance(editing, false), /adjust_parts.*p1/);
  assert.deepEqual(submits, []);
});

test('a smile trial needs an editable mouth, enough time to review the change and a verified reference', async () => {
  const { job, submits } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  assert.equal(available(job, 'recut_mouth'), false);
  job.canReworkSmile = true;
  job.unbound = ['p1'];
  assert.equal(available(job, 'recut_mouth'), false);
  job.unbound = [];
  assert.equal(available(job, 'recut_mouth'), true);
  await job.update({ eyesOnly: true });
  assert.equal(available(job, 'recut_mouth'), false);
  await job.update({ eyesOnly: undefined, restoreOnly: true });
  assert.equal(available(job, 'recut_mouth'), false);
  await job.update({ restoreOnly: undefined, calls: job.current.maxCalls - 3 });
  assert.equal(available(job, 'recut_mouth'), false);
  assert.deepEqual(submits, []);
});

test('restore the whole scene only from a verified original, with time to preview and inspect the result', async () => {
  const { job, choice, submits } = await session();
  const work = await candidate();
  work.doc.kind = 'psd';
  const name = 'restore_backdrop';
  const request = '原画里的背景也想要';
  const reveal = () => {
    job.unbound = [];
    job.revealed = { digest: job.current.candidate!.digest, masks: new Map(), areas: [] };
  };
  await job.checkpoint(work, false);
  reveal();
  assert.equal(available(job, name), false);
  await job.checkpoint(work, true);
  const local = { ...work, ...(await unpack(await job.takeBytes())) };
  await job.update({ intent: request });
  const editing = {
    stageReference: false,
    at: 420,
    project: local.doc.id,
    dialogue: [{ request: '保持原来的笑容', response: '上次的提示' }],
  };
  await job.checkpoint(local, true, { editing });
  assert.equal(available(job, name), false, 'the new version has not been seen yet');
  reveal();
  assert.ok(available(job, name));
  const take = job.current.candidate!.number;
  const send = (task: number, args: object) => invoke(job, choice, task, name, args);
  const wrong = await send(60, { request: '上次的提示', take });
  assert.ok(wrong.isError);
  assert.match(JSON.stringify(wrong.output), /作者/);
  const stale = await send(61, { request, take: take + 1 });
  assert.ok(stale.isError);
  // The selected director can use this tool without an illustrator. The
  // local compositor refuses a different canvas before touching any ink.
  job.draft = async () => local;
  const scene = productionTools(job, { ...source, width: 49 }, undefined, job.scope.signal, noop, () => false)
    .snapshot()
    .tools()
    .find((t) => t.tool.name === name)!.tool;
  const mismatch = await scene.execute(
    { request, take },
    { taskId: 62 } as ToolExecutionApi,
    BACKGROUND_CONTEXT,
  );
  assert.ok(mismatch.isError);
  assert.match(JSON.stringify(mismatch.output), /画幅/);
  assert.equal(job.current.candidate!.number, take);
  for (const input of [
    await importProject(pack(local)),
    { ...local, sourceLink: { ...local.sourceLink!, original: 'b'.repeat(64) } },
    { ...local, sourceLink: { ...local.sourceLink!, digest: 'sha256:' + 'c'.repeat(64) } },
  ]) {
    job.inspect({ ...local, sourceLink: undefined, ...input });
    reveal();
    assert.equal(available(job, name), false);
  }
  const paired = await keepReference(
    job.scope,
    { ...work, doc: { ...work.doc, generated: false } },
    () => job.source(),
  );
  job.inspect(paired);
  reveal();
  assert.ok(available(job, name), 'a matched illustration can also be paired by the author');
  await job.update({ calls: job.current.maxCalls - 4 });
  assert.ok(available(job, name));
  await job.update({ calls: job.current.maxCalls - 3 });
  assert.equal(available(job, name), false);
  await job.update({ calls: job.current.maxCalls - 2 });
  assert.ok((await send(63, { request, take })).isError);
  await job.update({ calls: 1 });
  await job.checkpoint(local, true, { editing: { ...editing, stageReference: true } });
  reveal();
  assert.equal(available(job, name), false);
  assert.ok((await send(64, { request, take: job.current.candidate!.number })).isError);
  assert.equal(job.paintReview, undefined);
  assert.deepEqual(submits, []);
});

test('failure to find a pending drawing leaves its request intact and never resubmits', async () => {
  const { job, choice, jobs, submits, reopen } = await session();
  const paint = (x: Production) => draw(x, 41, source, choice, plan, x.scope.signal, noop);
  await assert.rejects(paint(job));
  jobs.lookupSubmission = async () => {
    throw new Error('expired');
  };
  await assert.rejects(paint(await reopen()), (error: Error) => {
    assert.match(error.message, /原绘图请求暂时不可查询.*未重新绘图/);
    assert.doesNotMatch(error.message, /expired/);
    return true;
  });
  assert.equal((await reopen()).current.painting?.request, submits[0]);
  assert.equal(submits.length, 1);
});

// Opaque tiles exercise the real mesh builder and project packer without
// relying on browser image decoding or an external character file.
async function candidate(): Promise<Active> {
  const data = new Uint8ClampedArray(8 * 8 * 4).fill(255);
  const texture = {
    width: 8,
    height: 8,
    getContext: () => ({
      getImageData: () => ({ width: 8, height: 8, data }),
    }),
  } as unknown as HTMLCanvasElement;
  const page: Page = {
    w: 48,
    h: 64,
    warnings: [],
    layers: ['face_base', 'sleeve_L'].map((name, i) => ({
      name,
      id: 'p' + i,
      texture,
      x: 12 + i * 8,
      y: 8 + i * 16,
      w: 8,
      h: 8,
    })),
  };
  const figure = buildFigure(page, structure(page, []));
  const work = await start(Uint8Array.of(1, 2, 3), '衣袖', 'svg', true);
  return { ...work, figure, page, original: figure, basis: figure.basis, textures: new Map() };
}

test('report repeated trials on the same take and prioritise the requested motion before edge polish', async () => {
  const { job, choice, submits } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  job.draft = async () => work;
  assert.match(motionGuidance(job, false), /direct_motion/);
  const tools = productionTools(job, source, choice, job.scope.signal, noop, () => false);
  const unchanged = async (step: number) => {
    await job.update({ calls: step });
    const handle = tools.snapshot().tools().find(t => t.tool.name === 'direct_motion')!;
    const result = await handle.tool.execute(
      { yaw: 0, reason: '试放眼神' }, { taskId: step } as ToolExecutionApi, BACKGROUND_CONTEXT,
    );
    assert.equal(result.isError, true);
    const item = result.output?.[0];
    assert.ok(item?.type === 'text');
    return JSON.parse(item.text);
  };
  const first = await unchanged(1), second = await unchanged(2);
  assert.equal(first.progress.decisionsOnSameTake, 1);
  assert.equal(second.progress.decisionsOnSameTake, 2);
  assert.equal(second.progress.take, job.current.candidate!.number);
  const directed = await revise(work, [{ kind: 'motion', motion: { ...defaultMotion, breath: 0.45 } }]);
  await job.checkpoint(directed, true);
  assert.doesNotMatch(motionGuidance(job, false), /direct_motion/);
  const third = await unchanged(3);
  assert.equal(third.progress, undefined);
  await job.update({ calls: job.current.maxCalls - 2 });
  assert.match(motionGuidance(job, false), /check_face/);
  assert.deepEqual(submits, []);
});

test('a local turn requires actual face geometry and zero yaw cannot spend a revision', async () => {
  const { job, choice, submits } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  job.draft = async () => work;
  const before = job.current.candidate;
  for (const yaw of [0, 0.6]) {
    const result = await invoke(job, choice, yaw ? 2 : 1, 'direct_motion', { yaw, reason: '向右转脸' });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.output), yaw ? /单独转脸/ : /already have/);
    assert.deepEqual(job.current.candidate, before);
  }
  assert.deepEqual(submits, []);
});

test('one correction is one revision, including after saving and reopening while undone', async () => {
  const work = await candidate();
  const next = await revise(work, [
    { kind: 'bind', layer: 'p0', settings: { role: 'body', gain: 0.2 } },
    { kind: 'bind', layer: 'p1', settings: { role: 'face', gain: 0.8 } },
  ]);
  assert.equal(next.doc.revision, work.doc.revision + 1);
  const gains = (doc: typeof work.doc) =>
    [...structure(work.page, doc.past).bindings.values()].map((b) => b.gain);
  const before = gains(work.doc);
  assert.deepEqual(gains(next.doc).slice(0, 2), [0.2, 0.8]);
  const saved = await unpack(pack({ ...next, doc: edit(next.doc, 'undo') }));
  assert.deepEqual(gains(saved.doc), before);
  assert.deepEqual(gains(edit(saved.doc, 'redo')), gains(next.doc));
  assert.throws(() => edit(saved.doc, { kind: 'group', changes: [] }));
  await assert.rejects(
    revise(work, [
      { kind: 'bind', layer: 'p0', settings: { role: 'body', gain: 0.2 } },
      { kind: 'bind', layer: 'p998', settings: { role: 'face', gain: 0.8 } },
    ]),
  );
  assert.deepEqual(gains(work.doc), before);
});

test('stopping during the local decision reservation releases only that unsubmitted step', async () => {
  const { job, reopen } = await session();
  const abort = new AbortController();
  const pending = job.reserveDecision(abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const restored = await reopen();
  assert.equal(restored.current.calls, 0);
  assert.equal(restored.current.waiting, false);
  await restored.reserveDecision(new AbortController().signal);
  const lost = await reopen();
  await assert.rejects(lost.reserveDecision(new AbortController().signal), /回执不明/);
  assert.equal(lost.current.calls, 1);
  assert.equal(lost.current.waiting, true);
});

test('saved artwork can be inspected on a separate budget without reopening the old request or buying a drawing', async () => {
  const { job, reopen, submits, choice, files } = await session();
  await job.update({ waiting: true, calls: 1, status: 'paused' });
  assert.ok(canReviewMap((await reopen()).current));
  assert.equal(correctionLimit(job.current), undefined);
  assert.equal(canReviewMap({ ...job.current, painting: { task: 3, request: crypto.randomUUID() } }), false);
  const partition = crypto.randomUUID();
  const map = { partition, digest: await sha256(Uint8Array.of(1, 2, 3)) };
  const slot = { director: { provider: '新视觉', revision: '5' } };
  const path = 'rig/candidates/' + partition + '.png';
  files.set(
    'rig/maps/' + partition + '.json',
    new TextEncoder().encode(
      JSON.stringify({
        id: partition,
        revision: '1',
        provider: 'drawing',
        reference: 'original',
        instruction: '',
        time: 1,
      }),
    ),
  );
  await assert.rejects(job.reviewFrom(map, slot, noop));
  files.set(path, Uint8Array.of(2, 2, 3));
  await assert.rejects(job.reviewFrom(map, slot, noop), /不符/);
  files.set(path, Uint8Array.of(1, 2, 3));
  assert.equal(canReviewMap({ ...job.current, restoreOnly: true }), false);
  const revision = await job.reviewFrom(
    map,
    { director: { provider: '新视觉', revision: '5' }, illustrator: choice },
    noop,
  );
  assert.notEqual(revision.current.id, job.current.id);
  assert.equal(revision.current.source, job.current.source);
  assert.equal(revision.current.calls, 0);
  assert.equal(revision.current.maxDrawings, 0);
  assert.equal(revision.current.waiting, false);
  assert.equal(revision.current.partition, partition);
  assert.deepEqual(revision.current.mapResult, map);
  assert.ok(available(revision, 'assign_regions'));
  const take = await candidate();
  await revision.checkpoint(take, true, { partition: undefined });
  assert.ok(!available(revision, 'assign_regions'));
  assert.ok(!available(revision, 'draw_layers'));
  assert.ok(!available(revision, 'separate_ink'));
  assert.deepEqual((await reopen()).current, job.current);
  assert.equal(submits.length, 0);
});

test('an empty commission can find a local partition only for the same original and an eligible record', async () => {
  const { job, choice, submits, lookups, reopen } = await session();
  const source = job.current.source;
  await job.update({ calls: 2, drawings: 2, maxDrawings: 2, status: 'paused' });
  const make = async (bytes: string, name: string) => {
    const owner = await Production.start(job.scope, new File([bytes], name), 'private brief',
      { director: { provider: '视觉', revision: '1' }, illustrator: choice },
      { maxCalls: 10, maxDrawings: 2 }, noop);
    await owner.checkpoint(await candidate(), true);
    const mapResult = { partition: crypto.randomUUID(), digest: 'b'.repeat(64) };
    await owner.update({ status: 'ready', mapResult });
    return owner;
  };
  await make('different image', '衣袖.png');
  assert.equal(await job.previousMap(), undefined);
  const other = await make('source', '另一个文件名.png');
  assert.equal(other.current.source, source);
  const result = other.current.mapResult!;
  await other.update({ status: 'review' });
  assert.equal(await job.previousMap(), undefined);
  await other.update({ status: 'ready', guide: crypto.randomUUID() });
  assert.equal(await job.previousMap(), undefined);
  await other.update({ guide: undefined });
  assert.deepEqual(await job.previousMap(), result);
  assert.deepEqual((await reopen()).current, job.current);
  await assert.rejects(job.reviewFrom(result, { director: { provider: '视觉', revision: '1' } }, noop));
  await job.update({ waiting: true });
  assert.equal(await job.previousMap(), undefined);
  const isolated = await session();
  await isolated.job.update({ calls: 2, drawings: 2, maxDrawings: 2, status: 'paused' });
  assert.equal(await isolated.job.previousMap(), undefined);
  assert.equal(submits.length + lookups.length, 0);
});

test('a new review never grants undo of the author’s history and rejects stale revision numbers', async () => {
  const { job, choice, reopen, submits } = await session();
  const original = await candidate();
  await job.checkpoint(original, true);
  assert.equal(available(job, 'undo_edit'), false);
  const next = await revise(original, [{ kind: 'motion', motion: { ...defaultMotion, arm: 0.2 } }]);
  await job.checkpoint(next, true, { undoable: true, drawings: 1 });
  const restored = await reopen();
  assert.equal(available(restored, 'undo_edit'), true);
  const rejection = await invoke(restored, choice, 3, 'undo_edit', { take: 1, reason: '撤回试色' });
  assert.ok(rejection.isError);
  const unchanged = (await reopen()).current;
  assert.deepEqual(unchanged.candidate, job.current.candidate);
  assert.equal(unchanged.drawings, 1);
  await restored.checkpoint(next, true);
  assert.equal(available(await reopen(), 'undo_edit'), false);
  assert.equal(submits.length, 0);
});

test('observations stay available after an informed verdict, but cannot decide it', async () => {
  const { job, reopen, submits } = await session();
  await job.checkpoint(await candidate(), true);
  const take = job.current.candidate!.number;
  const report = '原画的围巾遮住下颌，转头时仍然贴合。';
  const hints = { blockers: [], observations: ['请核对领口。', '请核对领口', '高光未单独分层'] };
  assert.equal(await job.finish('ready', report, hints), 'review');
  await job.update({ checked: take });
  assert.equal(await job.finish('ready', report, hints), 'ready');
  const r = (await reopen()).current;
  assert.equal(r.result, report);
  assert.deepEqual(r.findings, ['请核对领口', '高光未单独分层']);
  assert.equal(await job.finish('review', '袖口仍需修正。', { blockers: [], observations: [] }), 'review');
  assert.equal((await reopen()).current.findings, undefined);
  assert.equal(await job.finish('ready', report, { ...hints, blockers: ['交付文件损坏'] }), 'review');
  assert.equal((await reopen()).current.findings?.[0], '交付文件损坏');
  await job.checkpoint(await candidate(), true);
  assert.equal(await job.finish('ready', report, hints), 'review');
  assert.deepEqual(submits, []);
});

test('a proposed transfer of an original contour needs review only while present in a first draft', async () => {
  const { job, reopen } = await session();
  const seed = await candidate();
  const transfer = edit(seed.doc, {
    kind: 'group',
    changes: seed.page.layers.map(({ id, name, x, y, w, h }, i) => ({
      kind: 'redraw', layer: id, sourceName: name, generated: true,
      bounds: [x, y, w, h], png: 'AQID', digest: 'a'.repeat(64),
      settings: seed.figure.structure.bindings.get(id)!, keepShade: true,
      ...(i === 1 && { outlineFrom: 'p0' }),
    })),
  });
  const checks = { blockers: [], observations: ['近看有一丝浅边'] };
  for (const [doc, expected] of [[transfer, 'review'], [edit(transfer, 'undo'), 'ready']] as const) {
    await job.checkpoint({ ...seed, doc }, true);
    await job.checkDelivery(job.current.candidate!, { blinkHoldMs: 120 });
    assert.equal(await job.finish('ready', '已核对。', checks), expected);
    const restored = await reopen();
    assert.equal(restored.readyIssues().some(s => s.includes('轮廓')), expected === 'review');
  }
  await job.checkpoint({ ...seed, doc: transfer }, true, {
    editing: { stageReference: false, project: transfer.id, at: 0 },
  });
  assert.ok(!job.readyIssues().some(s => s.includes('轮廓')));
});

test('a model verdict cannot waive a missing, wrong or stale blink measurement', async () => {
  const { job, reopen } = await session();
  const work = await candidate();
  const observations = { blockers: [], observations: ['请核对领口'] };
  await job.update({ intent: '眨眼闭合 120 ms' });
  await job.checkpoint(work, true);
  const first = job.current.candidate!;
  for (const blinkHoldMs of [null, 260]) {
    await job.checkDelivery(first, { blinkHoldMs });
    assert.equal(job.current.checked, first.number);
    assert.equal(await job.finish('ready', '符合要求', observations), 'review');
    assert.match(job.current.findings!.join(), /120/);
  }
  await job.checkDelivery(first, { blinkHoldMs: 120 });
  const restored = await reopen();
  assert.equal(await restored.finish('ready', '已确认停顿', observations), 'ready');
  await restored.checkpoint(work, true);
  assert.equal(restored.current.candidate!.blinkHoldMs, undefined);
  await assert.rejects(restored.checkDelivery(first, { blinkHoldMs: 120 }), /已改变/);
  assert.equal(await restored.finish('ready', '错误版本', observations), 'review');
});

test('curve locks survive review and never use the first generated take as an author baseline', async () => {
  const { job, choice } = await session();
  const seed = await candidate();
  const models = { director: { provider: '视觉', revision: '1' }, illustrator: choice };
  const limits = { maxCalls: 6, maxDrawings: 0 };
  const intent = '锁定摆臂曲线，调整注视。';
  const start = (take?: Active) =>
    Production.start(
      job.scope,
      new File(['source'], '角色.png'),
      intent,
      models,
      limits,
      noop,
      take && { take },
    );
  const changed = await revise(seed, [{ kind: 'motion', motion: { ...defaultMotion, arm: 0.12 } }]);
  const independent = await revise(seed, [{ kind: 'motion', motion: { ...defaultMotion, gaze: 0.12 } }]);
  const locked = await start(seed);
  await locked.checkpoint(independent, true);
  const restored = await Production.read(job.scope, locked.current.id, noop);
  restored.draft = async () => restored.inspect(independent);
  const next = await restored.reviewFrom('candidate', models, noop);
  assert.deepEqual(next.current.lockBaseline, seed.figure.structure.motion);
  const before = next.current.candidate;
  await assert.rejects(next.checkpoint(changed, true), /摆臂曲线已锁定/);
  assert.deepEqual(next.current.candidate, before);
  restored.draft = async () => restored.inspect(changed);
  await assert.rejects(restored.reviewFrom('candidate', models, noop), /已锁定/);

  const initial = await start();
  await initial.checkpoint(changed, true);
  initial.draft = async () => initial.inspect(changed);
  const review = await initial.reviewFrom('candidate', models, noop);
  assert.equal(review.current.lockBaseline, undefined);
  await review.checkDelivery(review.current.candidate!, { blinkHoldMs: 120 });
  assert.equal(await review.finish('ready', '已看过', { blockers: [], observations: [] }), 'review');
  assert.match(review.current.findings!.join(), /原始设置/);
});

test('a later review cannot replace a locked sleeve delay with its own baseline', async () => {
  const { job, submits } = await session();
  const models = { director: { provider: '视觉', revision: '1' } };
  const budget = { maxCalls: 6, maxDrawings: 0 };
  const seed = await revise(await candidate(), [
    { kind: 'bind', layer: 'p1', settings: { role: 'sleeve', swayDelayMs: 125 } },
  ]);
  const original = await Production.start(
    job.scope,
    new File(['source'], '衣袖.png'),
    '锁定衣摆曲线，调整注视。',
    models,
    budget,
    noop,
    { take: seed, feedback: { stageReference: false, at: 620 } },
  );
  const copy = { ...seed, ...(await unpack(await original.takeBytes())) };
  const independent = await revise(copy, [{ kind: 'motion', motion: { ...defaultMotion, gaze: 0.6 } }]);
  const retimed = await revise(independent, [
    { kind: 'bind', layer: 'p1', settings: { role: 'sleeve', swayDelayMs: 140 } },
  ]);
  await original.checkpoint(independent, true);
  const reopened = await Production.read(job.scope, original.current.id, noop);
  // Supply the decoded tile in place of the browser SVG decoder.
  reopened.draft = async () => reopened.inspect(independent);
  const next = await reopened.reviewFrom('candidate', models, noop);
  const review = await Production.read(job.scope, next.current.id, noop);
  const saved = review.current.candidate!;
  assert.equal(saved.motion?.gaze, 0.6);
  assert.equal(review.current.lockBaseline?.gaze, defaultMotion.gaze);
  assert.deepEqual(review.current.lockBaseline?.sway, { p1: ['sleeve', 125] });
  await assert.rejects(review.checkpoint(retimed, true), /衣摆曲线已锁定/);
  assert.deepEqual((await Production.read(job.scope, review.current.id, noop)).current.candidate, saved);
  reopened.draft = async () => reopened.inspect(retimed);
  await assert.rejects(reopened.reviewFrom('candidate', models, noop), /衣摆曲线已锁定/);
  await review.checkDelivery(saved, { blinkHoldMs: 120 });
  assert.equal(await review.finish('ready', '保留了衣袖的时序。', { blockers: [], observations: [] }), 'ready');
  assert.deepEqual(submits, []);
});

test('opening a painted eye requires the author even after the request marker is cleared', async () => {
  const { job, reopen } = await session();
  const work = await candidate();
  work.figure.parts[0].joint.role = 'white';
  work.doc = edit(work.doc, {
    kind: 'group',
    changes: [
      {
        kind: 'redraw',
        layer: 'p0',
        sourceName: 'eye_R_sclera',
        generated: true,
        fromSelection: true,
        digest: 'a'.repeat(64),
        png: 'AQID',
        settings: { role: 'white' },
        bounds: [12, 8, 8, 8],
        keepShade: true,
      },
      { kind: 'motion', motion: { ...defaultMotion, closedAtRest: true } },
    ],
  });
  await job.checkpoint(work, true);
  const restored = await reopen();
  assert.equal(restored.current.opening, undefined);
  await restored.checkDelivery(restored.current.candidate!, { blinkHoldMs: 120 });
  assert.equal(await restored.finish('ready', '已看过', { blockers: [], observations: [] }), 'review');
  assert.match(restored.current.findings!.join(), /眼形和瞳色/);
});

test('a review with only delivery left can authorize corrections without buying another drawing', async () => {
  const { job, reopen, submits } = await session();
  await job.checkpoint(await candidate(), true);
  await job.update({ status: 'review', calls: 15, maxCalls: 16, drawings: 1, maxDrawings: 3 });
  const pending = (await reopen()).current;
  assert.equal(available(job, 'adjust_parts'), false);
  assert.equal(available(job, 'finish_take'), true);
  const extension = correctionLimit(pending);
  assert.deepEqual(extension, { maxCalls: 21, maxDrawings: 1 });
  for (const status of ['working', 'ready', 'paused'] as const)
    assert.equal(correctionLimit({ ...pending, status }), undefined);
  assert.equal(correctionLimit({ ...pending, calls: 13 }), undefined);
  assert.deepEqual((await reopen()).current, pending);
  await job.update({ ...extension, status: 'paused' });
  assert.ok(available(job, 'adjust_parts'));
  assert.equal(available(job, 'draw_layers'), false);
  assert.equal(available(job, 'separate_ink'), false);
  assert.equal(submits.length, 0);
});

test('the two reserved inspection and delivery decisions cannot repair a reviewed take', async () => {
  const { job, reopen, submits } = await session();
  await job.checkpoint(await candidate(), true);
  await job.update({ status: 'review', calls: 20, maxCalls: 22, drawings: 3, maxDrawings: 3 });
  const r = (await reopen()).current;
  assert.equal(available(job, 'patch_layer'), false);
  assert.equal(available(job, 'adjust_parts'), false);
  assert.equal(available(job, 'check_face'), true);
  assert.deepEqual(correctionLimit(r), { maxCalls: 26, maxDrawings: 3 });
  assert.equal(correctionLimit({ ...r, status: 'paused' }), undefined);
  assert.equal(correctionLimit({ ...r, waiting: true }), undefined);
  assert.equal(correctionLimit({ ...r, needsFace: true }), undefined);
  assert.deepEqual((await reopen()).current, r);
  assert.equal(submits.length, 0);
});

test('an index race cannot overwrite abandoned takes or transfer face approval to a later edit', async () => {
  const { job, reopen, files } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  await job.update({ checked: job.current.candidate!.number });
  const other = await reopen();
  await other.update({ result: '作者已接手' });
  const timed = (blinkMs: number) => ({
    ...work,
    doc: edit(work.doc, { kind: 'motion', motion: { ...defaultMotion, blinkMs } }),
  });
  await assert.rejects(job.checkpoint(timed(230), true), /重新打开/);
  const drafts = () => [...files].filter(([path]) => path.endsWith('.nrig'));
  const prior = drafts().map(([path, bytes]) => [path, bytes.slice()] as const);
  assert.equal(prior.length, 2);
  const active = await reopen();
  assert.equal(active.current.result, '作者已接手');
  assert.equal(active.current.candidate?.number, 1);
  await active.checkpoint(timed(305), true);
  const next = await reopen();
  assert.equal(next.current.checked, undefined);
  assert.equal(drafts().length, 3);
  for (const [path, bytes] of prior) assert.deepEqual(files.get(path), bytes);
  const packed = drafts().at(-1)![1];
  assert.equal(next.current.candidate?.digest, 'sha256:' + (await sha256(packed)));
  assert.deepEqual((await unpack(packed)).doc.past, timed(305).doc.past);
});

test('missing or substituted drafts cannot be approved and private storage errors never enter model feedback', async () => {
  const { job, choice, files, reopen } = await session();
  await job.checkpoint(await candidate(), true);
  const path = [...files.keys()].find((p) => p.endsWith('.nrig'))!;
  const modified = files.get(path)!.slice();
  modified[modified.length - 1] ^= 1;
  files.set(path, modified);
  await assert.rejects((await reopen()).draft(), /已改变/);
  files.delete(path);
  const response = await invoke(await reopen(), choice, 5, 'finish_take', {
    summary: '已检查',
    verdict: 'ready',
  });
  assert.ok(response.isError);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(privateError));
  assert.notEqual((await reopen()).current.status, 'ready');
});

test('a pending replacement leaves an explicit way back to the fitted take without more drawings', async () => {
  const { job, reopen, submits } = await session();
  assert.equal(available(job, 'use_saved_layers'), false);
  const work = await candidate();
  await job.checkpoint(work, true);
  await job.checkDelivery(job.current.candidate!, { blinkHoldMs: 140 });
  const partition = crypto.randomUUID();
  await job.update({ calls: 4, drawings: 2, partition, mapResult: { partition, digest: 'b'.repeat(64) } });
  const restored = await reopen();
  assert.ok(available(restored, 'use_saved_layers'));
  assert.ok(available(restored, 'assign_regions'));
  assert.equal(available(restored, 'separate_ink'), false);
  await restored.update({ calls: 6 });
  assert.ok(available(restored, 'use_saved_layers'));
  await restored.update({ calls: 7 });
  assert.equal(available(restored, 'use_saved_layers'), false);
  assert.ok(available(restored, 'finish_take'));
  assert.equal(available(restored, 'assign_regions'), false);
  const status = await restored.finish('ready', '应交还作者', { blockers: [], observations: [] });
  assert.equal(status, 'review');
  assert.match(restored.current.findings!.join(), /分区尚未采用/);
  assert.equal((await reopen()).current.partition, partition);
  assert.deepEqual(submits, []);
});

test('keeping saved layers verifies both maps and the exact archived take, then returns the face for review', async (t) => {
  const { job, reopen, files, choice, submits, lookups } = await session();
  const addMap = async (ink: number) => {
    const id = crypto.randomUUID(), bytes = Uint8Array.of(ink);
    const request = { id, provider: 'drawing', revision: '1', reference: 'original', instruction: '', time: 1 };
    files.set('rig/maps/' + id + '.json', new TextEncoder().encode(JSON.stringify(request)));
    files.set('rig/candidates/' + id + '.png', bytes);
    return { partition: id, digest: await sha256(bytes) };
  };
  const a = await addMap(3), b = await addMap(7);
  const work = await candidate();
  const cut = {
    request: a.partition, digest: a.digest, parts: (['body', 'face', 'hair'] as const).map((role, i) =>
      ({ region: i + 1, role, overlap: 0, label: role })),
  };
  await job.checkpoint(work, true, { cut, needsFace: true, originalEyes: 'open' });
  await job.update({ partition: b.partition, mapResult: b, calls: 2, drawings: 2 });
  const offer = (await layerChoice(job))!;
  assert.ok(offer);
  const saved = await reopen();
  assert.deepEqual(await layerChoice(saved), offer);
  const { candidate: take } = saved.current;
  const name = 'use_saved_layers';
  // Supply the decoded layers in Node, retaining the archive read and content checks.
  saved.draft = async () => saved.inspect({ ...work, ...await unpack(await saved.takeBytes()) });
  const enter = (id: number, args = offer) => invoke(saved, choice, id, name, { ...args, reason: '继续原分层' });
  const active = saved.current;
  const sameInk = await addMap(7);
  saved.current = { ...active, partition: sameInk.partition, mapResult: sameInk };
  assert.notDeepEqual(await layerChoice(saved), offer, 'a different drawing needs a fresh decision');
  saved.current = active;
  for (const change of [
    { waiting: true },
    { painting: { request: crypto.randomUUID(), task: 5 } },
    { candidate: undefined },
    { candidate: { ...take!, fitted: false } },
    { partition: a.partition },
    { status: 'ready' as const },
    { restoreOnly: true as const },
    { eyesOnly: true as const },
  ]) {
    saved.current = { ...active, ...change };
    assert.equal(available(saved, name), false);
  }
  saved.current = active;
  assert.ok((await enter(1, { ...offer, take: offer.take + 1 })).isError);
  assert.ok((await enter(2, { ...offer, plate: 'wrong-map' })).isError);
  let task = 3;
  for (const path of [
    'rig/candidates/' + a.partition + '.png',
    'rig/candidates/' + b.partition + '.png',
    ...[...files.keys()].filter((p) => p.endsWith('.nrig') || p.endsWith('/source.png')),
  ]) {
    const original = files.get(path)!;
    files.set(path, Uint8Array.of(9));
    const denied = await enter(task++);
    assert.ok(denied.isError);
    assert.doesNotMatch(JSON.stringify(denied), new RegExp(privateError));
    assert.equal((await reopen()).current.partition, b.partition);
    files.set(path, original);
  }
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => ({
        getContext: () => ({ drawImage: noop, fillText: noop, strokeText: noop, setLineDash: noop }),
        toBlob: (done: BlobCallback) => done(new Blob(['preview'])),
      }),
    },
  });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  saved.mapReview = { id: b.partition, digest: b.digest, crop: true };
  const bytes = await saved.takeBytes();
  await saved.reserveDecision(saved.scope.signal);
  await saved.update({ waiting: false });
  const stale = await reopen();
  stale.draft = async () => stale.inspect({ ...work, ...await unpack(await stale.takeBytes()) });
  const result = await enter(task);
  assert.equal(!!result.isError, false);
  assert.equal(saved.mapReview, undefined);
  assert.ok(saved.faceInView);
  assert.match(JSON.stringify(result), /mark_features/);
  assert.equal(available(saved, name), false);
  assert.ok(available(saved, 'inspect_ink'));
  assert.ok(available(saved, 'mark_features'));
  const late = await invoke(stale, choice, task + 1, name, { ...offer, reason: '过时的选择' });
  assert.ok(late.isError);
  assert.match(stale.halted, /保存未确认/);
  const final = await reopen();
  assert.equal(final.current.partition, undefined);
  assert.deepEqual(final.current.mapResult, b);
  assert.deepEqual(final.current.cut, cut);
  assert.deepEqual(final.current.candidate, take);
  assert.deepEqual(await final.takeBytes(), bytes);
  assert.deepEqual(await mapBytes(final, a.partition), Uint8Array.of(3));
  assert.deepEqual(await mapBytes(final, b.partition), Uint8Array.of(7));
  assert.equal(final.current.drawings, 2);
  assert.equal(final.current.calls, 3);
  assert.equal(final.current.steps.filter((step) => step.task === task).length, 1);
  assert.equal(final.current.steps.at(-1)?.task, task);
  assert.equal(final.current.checked, undefined);
  assert.equal(final.current.status, 'working');
  assert.deepEqual(lookups, []);
  assert.deepEqual(submits, []);
});

test('a replacement separation requires a reviewed problem on this plate and a remaining drawing', async () => {
  const { job, choice, reopen, submits } = await session();
  const png = { ...choice, formats: ['png'] as Choice['formats'] };
  const partition = crypto.randomUUID();
  await job.update({ partition, drawings: 1 });
  assert.equal(available(job, 'separate_ink', png), false);
  job.mapReview = { id: crypto.randomUUID(), crop: true, digest: 'other' };
  assert.equal(available(job, 'separate_ink', png), false);
  job.mapReview = { id: partition, crop: false, digest: 'reviewed', onlyDetached: true };
  assert.equal(available(job, 'separate_ink', png), false);
  job.mapReview = { id: partition, crop: true, digest: 'reviewed' };
  assert.equal(available(job, 'separate_ink', choice), false);
  assert.equal(available(job, 'separate_ink', png), true);
  const original = job.current;
  for (const condition of [
    { calls: 4 },
    { drawings: 2 },
    { failedDrawing: 'png' as const },
    { painting: { task: 8, request: crypto.randomUUID() } },
  ]) {
    job.current = { ...original, ...condition };
    assert.equal(available(job, 'separate_ink', png), false);
  }
  assert.equal(available(await reopen(), 'separate_ink', png), false);
  assert.deepEqual(submits, []);
});

test('a local ink comparison needs this plate and leaves time to assign, cut, check and finish without new drawing', async () => {
  const { job, choice, reopen, submits } = await session();
  const canCompare = () => available(job, 'inspect_ink', choice);
  assert.equal(canCompare(), false);
  const partition = crypto.randomUUID();
  await job.update({ partition, calls: 3, drawings: 2 });
  assert.equal(canCompare(), false);
  job.mapReview = { id: crypto.randomUUID(), crop: false, digest: 'other' };
  assert.equal(canCompare(), false);
  job.mapReview = { id: partition, crop: false, digest: 'this' };
  assert.ok(canCompare());
  assert.equal(available(job, 'separate_ink', choice), false);
  assert.equal(available(await reopen(), 'inspect_ink', choice), false);
  await job.update({ calls: 4 });
  assert.equal(canCompare(), false);
  assert.ok(available(job, 'assign_regions', choice));
  await job.update({ partition: undefined });
  assert.equal(canCompare(), false);
  assert.deepEqual(submits, []);
});

test('a later iris preview cannot silently include a jaw edit in the same approval', async () => {
  const { job, choice, reopen, submits } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  const base = job.current.candidate;
  job.draft = async () => work;
  job.faceInView = true;
  const response = await invoke(job, choice, 12, 'mark_features', {
    viewerLeft: [320, 240, 450, 408],
    viewerLeftIris: [345, 271, 410, 315],
    viewerRight: [305, 610, 435, 757],
    mouth: [675, 324, 789, 641],
    mouthGap: [708, 433],
    reason: '分开核对眼神和口型',
  });
  assert.ok(response.isError);
  assert.match(JSON.stringify(response.output), /separately/);
  assert.equal(available(job, 'keep_patch'), false);
  assert.deepEqual((await reopen()).current.candidate, base);
  assert.deepEqual(submits, []);
});

test('two rejected drawings with no layers cannot be resumed as paid editing', async () => {
  const { job, choice, reopen, submits } = await session();
  await job.update({
    calls: 2, maxCalls: 10, drawings: 2, maxDrawings: 2, smallMap: true,
    failedDrawing: 'png', status: 'paused',
  });
  const trial = await reopen();
  assert.equal(canResume(trial.current), false);
  await assert.rejects(trial.reserveDecision(trial.scope.signal, choice), /没有可继续制作的分层/);
  assert.equal((await reopen()).current.calls, 2);
  assert.equal(trial.current.waiting, false);
  const request = crypto.randomUUID();
  assert.ok(canResume({ ...trial.current, partition: request }));
  assert.ok(canResume({ ...trial.current, painting: { request, task: 2 } }));
  assert.equal(canResume({ ...trial.current, drawings: 1, calls: 8 }), false);
  const other = { ...choice, role: 'reference' as const, formats: ['png' as const] };
  await trial.update({ drawings: 1 });
  await assert.rejects(trial.reserveDecision(trial.scope.signal, other), /没有可继续制作的分层/);
  assert.equal(trial.current.calls, 2);
  assert.deepEqual(submits, []);
});

test('a longer review budget never buys another drawing or runs past its last decision', async () => {
  const { job, reopen } = await session();
  const plan = productionBudgets.find((p) => p.maxCalls === 24)!;
  await job.checkpoint(await candidate(), true);
  await job.update({ ...plan, calls: 16, drawings: 3 });
  const resumed = await reopen();
  assert.equal(available(resumed, 'separate_ink'), false);
  for (let step = 17; step <= 24; step++) {
    await resumed.reserveDecision(resumed.scope.signal);
    assert.equal(resumed.current.calls, step);
    await resumed.update({ waiting: false });
  }
  await assert.rejects(resumed.reserveDecision(resumed.scope.signal), /次数已用完/);
  assert.equal((await reopen()).current.drawings, 3);
});

test('original ink and user-supplied paint cannot be mixed in a source repair', async () => {
  const { job, choice, reopen } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  job.draft = async () => work;
  const before = job.current.candidate;
  const invalid = await invoke(job, choice, 1, 'patch_layer', {
    id: 'p1',
    mode: 'reference',
    color: '#00ff11',
    path: 'M0 0H10V10Z',
    reason: '试放补笔',
  });
  assert.ok(invalid.isError);
  assert.match(JSON.stringify(invalid.output), /不要指定颜色/);
  assert.equal(available(job, 'keep_patch'), false);
  assert.deepEqual((await reopen()).current.candidate, before);
});

test('a proposed repair cannot pass off its own claims as confirmed progress', async () => {
  const { job, choice, reopen } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  job.draft = async () => work;
  const reason = '静止帧与原画完全一致，已修好所有问题';
  const invalid = await invoke(job, choice, 1, 'patch_layer', {
    id: 'p1',
    mode: 'over',
    path: 'M0 0H10V10Z',
    reason,
  });
  assert.ok(invalid.isError);
  const stale = await invoke(job, choice, 2, 'keep_patch', { id: 'p1', previewId: 1, reason });
  assert.ok(stale.isError);
  assert.deepEqual(
    (await reopen()).current.steps.map((s) => s.label),
    ['未完成 · 对照局部修改', '未完成 · 保存局部修改到候选'],
  );
  await job.update({ calls: job.current.maxCalls - 4 });
  assert.ok(available(job, 'patch_layer'));
  await job.update({ calls: job.current.maxCalls - 3 });
  assert.equal(available(job, 'patch_layer'), false);
});

test('a soft shadow requires a reviewed cut, the original image and time for the artist to inspect the result', async () => {
  const { job, choice, submits } = await session();
  const original = await candidate();
  await job.checkpoint({ ...original, doc: { ...original.doc, kind: 'psd' } }, true);
  const saved = job.current.candidate!;
  await job.update({ calls: job.current.maxCalls - 4 });
  assert.equal(available(job, 'preview_shadow'), false);
  job.revealed = { digest: saved.digest, masks: new Map(), areas: [] };
  assert.equal(available(job, 'preview_shadow'), true);
  const request = {
    mode: 'lift', layers: ['p1'], area: [0, 0, 40, 50],
    paper: [1, 2], shadow: [9, 18], keep: [[23, 26]], reason: '核对软影是否和袖口相连',
  };
  await job.update({ calls: job.current.maxCalls - 3 });
  assert.equal(available(job, 'preview_shadow'), false);
  assert.equal((await invoke(job, choice, 1, 'preview_shadow', { ...request, take: saved.number - 1 })).isError, true);
  await job.update({ calls: 2, restoreOnly: true });
  assert.equal(available(job, 'preview_shadow'), false);
  assert.equal((await invoke(job, choice, 2, 'preview_shadow', { ...request, take: saved.number })).isError, true);
  await job.update({ restoreOnly: undefined });
  job.canRecoverInk = false;
  assert.equal(available(job, 'preview_shadow'), false);
  assert.deepEqual(job.current.candidate, saved);
  assert.equal(job.paintReview, undefined);
  assert.deepEqual(submits, []);
});

test('a sampled edge requires the observed cut and a full preview, acceptance and review budget', async () => {
  const { job, choice, submits } = await session();
  await job.checkpoint(await candidate(), true);
  job.unbound = [];
  const base = job.current.candidate!;
  assert.equal(available(job, 'preview_spill'), false);
  job.revealed = { digest: base.digest, masks: new Map(), areas: [] };
  await job.update({ calls: job.current.maxCalls - 4 });
  assert.ok(available(job, 'preview_spill'));
  const request = {
    id: 'p1',
    area: [2, 3, 11, 14],
    keep: [3, 4],
    remove: [11, 10],
    reason: '核对袖口的底色',
  };
  const stale = await invoke(job, choice, 1, 'preview_spill', { ...request, take: base.number + 1 });
  assert.ok(stale.isError);
  await job.update({ restoreOnly: true });
  assert.equal(available(job, 'preview_spill'), false);
  const denied = await invoke(job, choice, 2, 'preview_spill', { ...request, take: base.number });
  assert.ok(denied.isError);
  await job.update({ restoreOnly: undefined, calls: job.current.maxCalls - 3 });
  assert.equal(available(job, 'preview_spill'), false);
  assert.equal(job.paintReview, undefined);
  assert.deepEqual(job.current.candidate, base);
  assert.deepEqual(submits, []);
});

test('a new scene piece needs the observed cut, clearance to edit it and a chance to review it', async () => {
  const { job, choice, submits } = await session();
  await job.checkpoint(await candidate(), true);
  job.unbound = [];
  const current = job.current.candidate!;
  const trace = { name: '石阶', path: 'M1 2 H30 V45 Z', reason: '核对原图和人物的接触处' };
  job.revealed = { digest: current.digest, masks: new Map(), areas: [] };
  assert.equal(available(job, 'extract_prop'), false);
  job.canExtractProp = true;
  job.revealed.digest = 'different';
  assert.equal(available(job, 'extract_prop'), false);
  job.revealed.digest = current.digest;
  await job.update({ calls: job.current.maxCalls - 4 });
  assert.ok(available(job, 'extract_prop'));
  const stale = await invoke(job, choice, 1, 'extract_prop', { ...trace, take: current.number + 1 });
  assert.ok(stale.isError);
  await job.update({ restoreOnly: true });
  assert.equal(available(job, 'extract_prop'), false);
  const restricted = await invoke(job, choice, 2, 'extract_prop', { ...trace, take: current.number });
  assert.ok(restricted.isError);
  await job.update({ restoreOnly: undefined, calls: job.current.maxCalls - 3 });
  assert.equal(available(job, 'extract_prop'), false);
  assert.deepEqual(job.current.candidate, current);
  assert.equal(job.paintReview, undefined);
  assert.deepEqual(submits, []);
});

test('the assistant can preview only an observed repair edge on its current candidate', async () => {
  const { job, choice } = await session();
  await job.checkpoint(await candidate(), true);
  const current = job.current.candidate!;
  job.unbound = [];
  assert.equal(available(job, 'repair_trail'), false);
  job.revealed = {
    digest: current.digest,
    masks: new Map(),
    areas: [
      {
        base: 'p1',
        covers: ['p3'],
        ms: 1460,
        bounds: [10, 10, 8, 8],
        restBounds: [8, 6, 8, 8],
        pixels: 64,
        writablePixels: 36,
        repairedUnder: ['p3'],
      },
    ],
  };
  assert.equal(available(job, 'repair_trail'), true);
  for (const fields of [
    { take: current.number + 1 },
    { cover: 'p9' },
    { id: 'p5' },
    { reveal: 2 },
    { carryOutline: true },
  ]) {
    const result = await invoke(job, choice, 1, 'repair_trail', {
      take: current.number,
      id: 'p1',
      cover: 'p3',
      reveal: 1,
      reason: '对照残边',
      ...fields,
    });
    assert.ok(result.isError);
    assert.equal(available(job, 'keep_patch'), false);
  }
  assert.deepEqual(job.current.candidate, current);
  const area = job.revealed.areas[0];
  delete area.repairedUnder;
  area.outlineTo = ['p3'];
  assert.ok(available(job, 'repair_trail'));
  const wrongMode = await invoke(job, choice, 2, 'repair_trail', {
    take: current.number,
    id: 'p1',
    cover: 'p3',
    reveal: 1,
    reason: '只修补下层',
  });
  assert.ok(wrongMode.isError);
  assert.deepEqual(job.current.candidate, current);
  await job.update({ calls: job.current.maxCalls - 3 });
  assert.equal(available(job, 'repair_trail'), false);
});

test('source recovery is bound to the observed take, layer and decision budget', async () => {
  const { job, choice, reopen, submits } = await session();
  await job.checkpoint(await candidate(), true);
  const saved = job.current.candidate!;
  job.unbound = [];
  assert.equal(available(job, 'recover_original'), false);
  job.revealed = {
    digest: saved.digest,
    areas: [],
    masks: new Map([[4, { layer: 'p0', bounds: [1, 2, 3, 4], texels: Uint32Array.of(3) }]]),
  };
  assert.equal(available(job, 'recover_original'), true);
  for (const [id, take, details] of [
    ['p1', saved.number, [4]],
    ['p0', saved.number + 1, [4]],
    ['p0', saved.number, [4, 4]],
    ['p0', saved.number, [8]],
  ] as const) {
    const refusal = await invoke(job, choice, 3, 'recover_original', { id, take, details });
    assert.ok(refusal.isError);
    assert.equal(job.paintReview, undefined);
  }
  assert.deepEqual((await reopen()).current.candidate, saved);
  assert.equal(available(await reopen(), 'recover_original'), false);
  await job.update({ calls: job.current.maxCalls - 3 });
  assert.equal(available(job, 'recover_original'), false);
  assert.deepEqual(submits, []);
});

test('a paint comparison never authorizes a stale patch after reopening or switching layers', async () => {
  const { job, choice, reopen } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  job.unbound = [];
  const before = job.current.candidate;
  const registry = productionTools(job, source, choice, job.scope.signal, noop, () => false)
    .snapshot()
    .tools();
  const keep = registry.find((t) => t.tool.name === 'keep_patch')!.tool;
  await job.update({ steps: [{ task: 9, label: '试放', time: Date.now() }] });
  job.paintReview = { base: work, proposed: work, layer: 'p1', task: 9 };
  assert.ok(available(job, 'keep_patch'));
  assert.equal(available(await reopen(), 'keep_patch'), false);
  const refused = await keep.execute(
    { id: 'p0', previewId: 9, reason: '改错层' },
    { taskId: 10 } as ToolExecutionApi,
    BACKGROUND_CONTEXT,
  );
  assert.ok(refused.isError);
  assert.ok(!available(job, 'keep_patch'));
  const retry = await invoke(await reopen(), choice, 11, 'keep_patch', {
    id: 'p1',
    previewId: 9,
    reason: '重开后沿用旧判断',
  });
  assert.ok(retry.isError);
  assert.deepEqual((await reopen()).current.candidate, before);
});

test('a grouped background preview needs its complete affected layer list', async () => {
  const { job, choice, reopen } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  const before = job.current.candidate!;
  job.unbound = [];
  job.draft = async () => work;
  job.revealed = { digest: before.digest, masks: new Map(), areas: [] };
  const tools = productionTools(job, source, choice, job.scope.signal, noop, () => false).snapshot().tools();
  const keep = tools.find(t => t.tool.name === 'keep_patch')!.tool;
  const preview = tools.find(t => t.tool.name === 'preview_spill')!.tool;
  const request = { take: before.number, enclosed: ['p1'], reason: '查看夹缝' };
  assert.ok(compile(preview.parameters).check(request));
  const refused = await preview.execute({ ...request, id: 'p1' }, { taskId: 1 } as ToolExecutionApi, BACKGROUND_CONTEXT);
  assert.ok(refused.isError);
  assert.equal(job.paintReview, undefined);
  const ids = ['p1', 'p2', 'p3'];
  let task = 1;
  for (const incorrect of [{}, { alsoChange: 'p2' }, { affectedLayers: ids.slice(0, 2) },
    { affectedLayers: ['p1', 'p3', 'p2'] }, { affectedLayers: ids, alsoChange: 'p3' }]) {
    job.paintReview = { base: work, proposed: work, layer: 'p1', task, affectedLayers: ids };
    const check = { id: 'p1', previewId: task, reason: '夹缝去底色' };
    assert.ok(compile(keep.parameters).check({ ...check, affectedLayers: ids }));
    const error = await keep.execute({ ...check, ...incorrect }, { taskId: ++task } as ToolExecutionApi, BACKGROUND_CONTEXT);
    assert.ok(error.isError);
    assert.match(JSON.stringify(error.output), /preview no longer matches/);
    assert.equal(job.paintReview, undefined);
    assert.deepEqual((await reopen()).current.candidate, before);
  }
});

test('an edge cleanup cannot write a layer without seeing the current preview', async () => {
  const { job, choice, reopen } = await session();
  const work = await candidate();
  await job.checkpoint(work, true);
  job.draft = async () => work;
  job.unbound = [];
  assert.equal(available(job, 'refine_edges'), false);
  job.edgeReview = 'available';
  assert.equal(available(job, 'refine_edges'), true);
  const tool = productionTools(job, source, choice, job.scope.signal, noop, () => false)
    .snapshot().tools().find(t => t.tool.name === 'refine_edges')!.tool;
  const layers = Array.from({ length: 16 }, (_, i) => 'p' + i);
  const preview = { action: 'preview', reason: '查看外轮廓', layers };
  const parameters = compile(tool.parameters);
  assert.ok(parameters.check(preview));
  assert.ok(!parameters.check({ ...preview, layers: [...layers, 'p16'] }));
  const before = job.current.candidate;
  const result = await invoke(job, choice, 3, 'refine_edges', {
    action: 'apply',
    layers: ['p2'],
    reason: '移除边缘',
  });
  assert.ok(result.isError);
  assert.match(JSON.stringify(result.output), /Preview this exact selection/);
  assert.deepEqual((await reopen()).current.candidate, before);
  await job.update({ calls: job.current.maxCalls - 3 });
  assert.equal(available(job, 'refine_edges'), false);
  job.edgeReview = 'previewed';
  assert.equal(available(job, 'refine_edges'), true);
  await job.update({ calls: job.current.maxCalls - 2 });
  assert.equal(available(job, 'refine_edges'), false);
});

test('a submitted drawing can still be retrieved with no budget for new work', async () => {
  const { job, choice, reopen, submits, lookups, svg } = await session();
  const run = (target: Production) => draw(target, 12, source, choice, plan, target.scope.signal, noop);
  await assert.rejects(run(job), /lost response/);
  await job.update({ calls: job.current.maxCalls - 1 });
  const recovered = await reopen();
  assert.deepEqual(await run(recovered), { id: submits[0], bytes: svg });
  assert.deepEqual(lookups, [submits[0]]);
  assert.equal(submits.length, 1);
});

test('the tool set follows fitting, binding, a new edit and the last remaining decision', async () => {
  const { job, choice } = await session();
  const work = await candidate();
  assert.ok(available(job, 'draw_layers'));
  assert.ok(!available(job, 'direct_motion'));
  await job.checkpoint(work, false, { guide: crypto.randomUUID(), drawings: 2 });
  assert.ok(!available(job, 'draw_layers'));
  assert.ok(available(job, 'fit_source'));
  assert.ok(!available(job, 'check_face'));
  await job.checkpoint(work, true);
  assert.ok(!available(job, 'fit_source'));
  assert.ok(available(job, 'check_face'));
  // The real finish tool must reject even a readable, fitted take that has
  // not had its current face frames checked. Rendering runs in Chromium.
  job.draft = async () => work;
  const result = await invoke(job, choice, 7, 'finish_take', { summary: '已检查', verdict: 'ready' });
  assert.ok(result.isError);
  assert.match(JSON.stringify(result.output), /check_face/);
  await job.update({ checked: job.current.candidate!.number });
  assert.ok(!available(job, 'check_face'));
  await job.checkpoint(work, true);
  assert.ok(available(job, 'check_face'));
  job.unbound = ['p1'];
  assert.ok(available(job, 'adjust_parts'));
  assert.ok(available(job, 'check_face'));
  await job.update({ checked: job.current.candidate!.number });
  const blocked = await invoke(job, choice, 8, 'finish_take', { summary: '只看了面部', verdict: 'ready' });
  assert.ok(blocked.isError);
  assert.match(JSON.stringify(blocked.output), /p1/);
  assert.ok(!available(job, 'check_face'));
  assert.ok(!available(job, 'direct_motion'));
  await job.update({ calls: job.current.maxCalls - 1 });
  assert.ok(!available(job, 'adjust_parts'));
  assert.ok(available(job, 'finish_take'));
  assert.notEqual(job.current.status, 'ready');
});

test('face checks capture different poses on either side of a short or long closed hold', () => {
  for (const blinkMs of [40, 230, 420]) {
    const motion = { ...defaultMotion, blinkMs };
    const [start, closing, closed, opening, turned, end] = eyeTimes(motion).map((ms) => sample(motion, ms));
    assert.equal(start.blink, 0);
    assert.ok(closing.blink > 0 && closing.blink < 1);
    assert.equal(closed.blink, 1);
    assert.ok(closed.mouth > 0);
    assert.ok(opening.blink > 0 && opening.blink < 1);
    assert.ok(turned.blink === 0 && turned.turn !== 0);
    assert.deepEqual(end, start);
  }
});

test('a long production history stays readable under a single open stream and isolates a damaged receipt', async () => {
  const { job, choice, files } = await session();
  const { scope } = job;
  for (let n = 1; n < 24; n++)
    await Production.start(
      scope,
      new File(['keep'], '新稿' + n + '.png'),
      '',
      { director: { provider: '视觉', revision: '1' }, illustrator: choice },
      { maxCalls: 6, maxDrawings: 1 },
      noop,
    );
  const receipt = [...files.keys()].find((p) => p.endsWith(job.current.id + '.json'))!;
  files.set(receipt, Uint8Array.of(1));
  const assets = scope.client.storage.assets;
  const read = assets.read.bind(assets);
  let opened = 0,
    peak = 0;
  Object.assign(assets, {
    read: async (input: Parameters<typeof read>[0]) => {
      peak = Math.max(peak, ++opened);
      const current = await read(input);
      return {
        ...current,
        body: (async function* () {
          try {
            yield* current.body;
          } finally {
            opened--;
          }
        })(),
      };
    },
  });
  const entries = [];
  for await (const item of listProductions(scope)) entries.push(item);
  assert.equal(peak, 1);
  assert.equal(opened, 0);
  assert.equal(entries.length, 24);
  assert.equal(entries.filter((x) => x.record).length, 23);
  assert.equal(entries.find((x) => x.id === job.current.id)!.record, undefined);
});

test('an eye study fits its own face, including off-centre and cropped portraits', () => {
  assert.deepEqual(eyeFrame({ x: 48, y: 14, w: 36, h: 48 }, 100, 80), { x: 42, y: 14, side: 48 });
  assert.deepEqual(eyeFrame({ x: 77, y: 34, w: 20, h: 41 }, 100, 80), { x: 59, y: 34, side: 41 });
  assert.deepEqual(eyeFrame({ x: 0, y: 4, w: 56, h: 28 }, 120, 40), { x: 0, y: 0, side: 56 });
});

test('an ambiguous source cannot authorize painting both eyes or a guessed foreground', async () => {
  const { job, choice, submits } = await session();
  const work = await candidate();
  const slot: Choice = {
    ...choice,
    formats: ['png'],
    mask: { role: 'reference', baseLimit: 1e6, limit: 1e6 },
  };
  const pose = { needsFace: true, originalEyes: 'obscured' as const };
  await job.checkpoint(work, true, pose);
  job.faceInView = true;
  assert.equal(available(job, 'mark_features', slot), false);
  assert.equal(available(job, 'paint_open_eyes', slot), false);

  const front = { ...work.page.layers[1], x: 13, y: 9 };
  const page = { ...work.page, layers: [work.page.layers[0], front] };
  const figure = buildFigure(page, structure(page, []));
  const aligned = { ...work, doc: { ...work.doc, kind: 'psd' as const }, page, figure };
  job.inspect(aligned);
  job.faceInView = false;
  assert.equal(available(job, 'complete_underlap', slot), false);
  assert.equal(available(job, 'paint_open_eyes', slot), false);
  job.faceInView = true;
  assert.equal(available(job, 'complete_underlap', slot), true);
  const eyes = { viewerLeft: [100, 80, 300, 360], viewerRight: [100, 615, 300, 900] };
  const request = crypto.randomUUID();
  const target = job.current.candidate!.digest;
  await job.update({ painting: { task: 1, request, opening: { eyes, target } } });
  assert.equal(available(job, 'complete_underlap', slot), false);
  await job.update({ painting: undefined, opening: { request, eyes, target, digest: 'f'.repeat(64) } });
  assert.equal(available(job, 'complete_underlap', slot), false);
  await job.update({ opening: undefined, calls: 5 });
  assert.equal(available(job, 'complete_underlap', slot), false);
  await job.update({ calls: 1 });
  assert.equal(available(job, 'paint_open_eyes', slot), true);
  assert.equal(available(job, 'mark_features', slot), true);
  assert.equal(available(job, 'paint_open_eyes', choice), false);
  const both = { viewerLeft: [121, 90, 250, 440], viewerRight: [120, 600, 250, 880] };
  const covered = { side: 'viewerLeft' as const, layer: 'p8' };
  for (const eyes of [both, { ...both, covered }]) {
    await assert.rejects(draw(job, 1, source, slot, { eyes }, job.scope.signal, noop), /单眼|遮挡/);
  }
  await job.update({ originalEyes: 'closed' });
  await assert.rejects(
    draw(
      job,
      2,
      source,
      slot,
      { eyes: { ...both, covered: { ...covered, layer: 'p1' } } },
      job.scope.signal,
      noop,
    ),
    /单眼|遮挡/,
  );
  assert.deepEqual(submits, []);
  assert.equal(job.current.drawings, 0);
  assert.equal(job.current.opening, undefined);
});

test('the original close-up can correct an early eye reading without replacing an existing study', async () => {
  const { job, choice, submits } = await session();
  const work = await candidate();
  await job.checkpoint(work, true, { needsFace: true, originalEyes: 'open' });
  const first = job.current.candidate!;
  assert.equal(available(job, 'inspect_portrait'), false);
  job.faceInView = true;
  assert.equal(available(job, 'inspect_portrait'), true);
  const change = (id: number, take: number) => invoke(job, choice, id, 'inspect_portrait', {
    reason: '看清了眼睑', originalEyes: 'closed', take,
  });
  assert.ok((await change(41, first.number + 1)).isError);
  assert.equal(job.current.originalEyes, 'open');
  const eyes = { viewerLeft: [100, 80, 300, 360], viewerRight: [100, 615, 300, 900] };
  const request = crypto.randomUUID();
  const target = first.digest;
  await job.update({ painting: { task: 3, request, opening: { eyes, target } } });
  assert.equal(available(job, 'inspect_portrait'), false);
  await job.update({ painting: undefined, opening: { request, eyes, target, digest: 'a'.repeat(64) } });
  assert.equal(available(job, 'inspect_portrait'), false);
  assert.ok((await change(42, first.number)).isError);
  assert.equal(job.current.originalEyes, 'open');
  assert.equal(job.current.candidate?.digest, first.digest);
  assert.deepEqual(submits, []);
});

test('closed lids cannot stand in for a visible iris and an eye drawing cannot move across takes', async () => {
  const { job, choice, reopen, submits } = await session();
  const work = await candidate();
  const slot: Choice = {
    ...choice,
    formats: ['png'],
    mask: { role: 'reference', baseLimit: 1e6, limit: 1e6 },
  };
  await job.checkpoint(work, true, { needsFace: true, originalEyes: 'closed' });
  assert.equal(available(job, 'mark_features', slot), false);
  assert.equal(available(job, 'paint_open_eyes', slot), true);
  assert.equal(available(job, 'paint_open_eyes', choice), false);
  await job.update({ originalEyes: 'obscured' });
  assert.equal(available(job, 'mark_features', slot), false);
  assert.equal(available(job, 'paint_open_eyes', slot), false);
  await job.update({ originalEyes: 'open' });
  assert.equal(available(job, 'mark_features', slot), true);
  assert.equal(available(job, 'paint_open_eyes', slot), false);
  await job.update({ originalEyes: 'closed', calls: 5 });
  assert.equal(available(job, 'paint_open_eyes', slot), false);
  await job.update({ calls: 2, status: 'review' });
  assert.equal(canRequestEyes(job.current), true);
  assert.equal(canRequestEyes({ ...job.current, originalEyes: 'obscured' }), false);
  assert.equal(canRequestEyes({ ...job.current, originalEyes: 'open' }), false);
  job.draft = async () => work;
  const review = await job.reviewFrom(
    'eyes',
    { director: { provider: '视觉', revision: '1' }, illustrator: slot },
    noop,
  );
  assert.equal(review.current.maxDrawings, 1);
  assert.equal(available(review, 'paint_open_eyes', slot), true);
  for (const op of [
    'mark_features',
    'draw_layers',
    'separate_ink',
    'restore_hidden',
    'adjust_parts',
    'direct_motion',
  ])
    assert.equal(available(review, op, slot), false);
  await assert.rejects(draw(review, 9, source, slot, '新分层', job.scope.signal, noop), /只允许补画睁眼/);
  const request = crypto.randomUUID();
  const opening = {
    target: job.current.candidate!.digest,
    eyes: { viewerLeft: [20, 30, 100, 180], viewerRight: [25, 237, 103, 400] },
  };
  await job.update({ painting: { task: 6, request, opening }, drawings: 1 });
  const reloaded = await reopen();
  assert.equal(canRequestEyes(reloaded.current), false);
  assert.deepEqual(reloaded.current.painting?.opening, opening);
  assert.equal(available(reloaded, 'paint_open_eyes', slot), false);
  const proposed = { ...opening, request, digest: '3'.repeat(64) };
  await reloaded.update({ painting: undefined, opening: proposed });
  const resumed = await reopen();
  assert.equal(available(resumed, 'paint_open_eyes', slot), false);
  assert.equal(available(resumed, 'mark_features', slot), true);
  await resumed.checkpoint(work, true);
  assert.equal(resumed.current.opening, undefined);
  await assert.rejects(readOpening(review, work, source), /分层不符/);
  assert.deepEqual(submits, []);
});

test('a new eye study starts from the saved cut without resolving or replaying a previous text call', async () => {
  const { job, choice, submits, reopen } = await session();
  const work = await candidate();
  await job.checkpoint(work, true, { needsFace: true, originalEyes: 'closed' });
  await job.update({ status: 'paused', calls: 3, drawings: 1, waiting: true });
  const prior = (await reopen()).current;
  await assert.rejects(job.reserveDecision(job.scope.signal), /回执不明/);
  job.draft = async () => work;
  const review = await job.reviewFrom(
    'eyes',
    { director: { revision: '1', provider: '视觉' }, illustrator: choice },
    noop,
  );
  assert.notEqual(review.current.id, prior.id);
  assert.equal(review.current.originalEyes, 'closed');
  assert.equal(review.current.eyesOnly, true);
  assert.equal(review.current.waiting, false);
  assert.equal(review.current.calls, 0);
  assert.equal(review.current.drawings, 0);
  assert.deepEqual((await reopen()).current, prior);
  assert.deepEqual(submits, []);
  const tools = productionTools(review, source, choice, job.scope.signal, noop, () => false)
    .snapshot()
    .tools();
  const paint = tools.find((t) => t.tool.name === 'paint_open_eyes')!.tool;
  assert.ok('properties' in paint.parameters);
  const fields = paint.parameters.properties;
  assert.ok(fields && typeof fields === 'object');
  assert.deepEqual(Object.keys(fields).sort(), ['viewerLeft', 'viewerRight']);
});

test('leave a decision to inspect the last repaired take before finishing, including after a artist-approved drawing', async () => {
  const { job, choice, submits } = await session();
  const enabled: Choice = {
    ...choice,
    formats: ['png', 'svg'],
    mask: { role: 'reference', baseLimit: 1e6, limit: 1e6 },
  };
  const work = await candidate();
  await job.checkpoint(work, true);
  job.unbound = [];
  await job.update({ calls: job.current.maxCalls - 3, checked: job.current.candidate!.number });
  assert.ok(available(job, 'restore_hidden', enabled));
  assert.equal(available(job, 'separate_ink', enabled), false);
  await job.update({ calls: job.current.maxCalls - 2 });
  for (const name of [
    'restore_hidden',
    'draw_layers',
    'direct_motion',
    'adjust_parts',
    'split_part',
    'patch_layer',
  ])
    assert.equal(available(job, name, enabled), false, name);
  assert.ok(available(job, 'finish_take', enabled));
  assert.ok(available(job, 'view_motion', enabled));
  // A legitimate last repair invalidates the previous inspection.
  await job.checkpoint(work, true);
  assert.ok(available(job, 'check_face', enabled));
  assert.equal(available(job, 'view_motion', enabled), false);
  assert.ok(available(job, 'finish_take', enabled));
  await job.update({ calls: job.current.maxCalls - 1, restoreOnly: true });
  assert.equal(available(job, 'check_face', enabled), false);
  assert.ok(available(job, 'finish_take', enabled));
  await assert.rejects(
    draw(
      job,
      7,
      source,
      enabled,
      { base: 'p1', covers: ['p2'], instruction: '不要提交这次补画' },
      job.scope.signal,
      noop,
    ),
    /复核/,
  );
  assert.deepEqual(submits, []);
});

test('hidden paint requires a fitted target, a mask-capable slot and a matching saved take', async () => {
  const { job, choice, reopen, submits } = await session();
  const enabled: Choice = {
    ...choice,
    formats: ['png'],
    mask: { role: 'reference', baseLimit: 1e6, limit: 1e6 },
  };
  const work = await candidate();
  assert.equal(available(job, 'restore_hidden', enabled), false);
  await job.checkpoint(work, true);
  assert.equal(available(job, 'restore_hidden', choice), false);
  job.unbound = [];
  assert.equal(available(job, 'restore_hidden', enabled), true);
  const request = crypto.randomUUID();
  const patch = { base: 'p0', covers: ['p1'], target: job.current.candidate!.digest };
  await job.update({ painting: { task: 86, request, patch }, drawings: 1 });
  const recovered = await reopen();
  assert.equal(available(recovered, 'restore_hidden', enabled), false);
  assert.deepEqual(recovered.current.painting?.patch, patch);
  // Even a valid recovery must never write into a different draft.
  await recovered.checkpoint(
    { ...work, doc: edit(work.doc, { kind: 'motion', motion: { ...defaultMotion, gaze: 0.4 } }) },
    true,
  );
  const before = recovered.current.candidate;
  await assert.rejects(
    completeDrawing(recovered, source, { id: request, bytes: new Uint8Array() }),
    /候选已经改变/,
  );
  assert.deepEqual((await reopen()).current.candidate, before);
  assert.equal(submits.length, 0);
});

test('restoration is a separate candidate with one masked edit, never a new redesign', async () => {
  const { job, reopen, choice, submits } = await session();
  const take = await candidate();
  await job.checkpoint(take, true);
  job.draft = async () => take;
  const start = (await reopen()).current;
  const updates: unknown[] = [];
  const review = await job.reviewFrom(
    'occlusion',
    { director: { provider: '视觉', revision: '1' }, illustrator: choice },
    (r) => updates.push(r),
  );
  const slot: Choice = { ...choice, formats: ['png'], mask: { role: 'source', baseLimit: 1e6, limit: 1e6 } };
  assert.equal(updates.length, 1);
  assert.equal(review.current.restoreOnly, true);
  assert.equal(review.current.maxDrawings, 1);
  assert.ok(review.current.candidate?.fitted);
  assert.notEqual(start.candidate?.digest, review.current.candidate?.digest);
  assert.deepEqual((await reopen()).current, start);
  review.unbound = [];
  for (const op of [
    'separate_ink',
    'draw_layers',
    'direct_motion',
    'adjust_parts',
    'patch_layer',
    'split_part',
  ])
    assert.equal(available(review, op, slot), false);
  assert.ok(available(review, 'view_motion', slot));
  assert.ok(available(review, 'restore_hidden', slot));
  await review.update({ drawings: 1 });
  assert.equal(available(review, 'restore_hidden', slot), false);
  assert.equal(submits.length, 0);
});

test('a saved feedback draft stays in its own editor and out of exports and production snapshots', async () => {
  const { job } = await session();
  const work = await candidate();
  const draft = { id: crypto.randomUUID(), text: '转头时围裙晚一点跟上。' };
  work.doc.view = {
    at: 1460,
    idleAt: 0,
    focus: 'chest',
    pane: 'feedback',
    selection: ['p0'],
    draft,
    skipped: { digest: 'sha256:' + 'a'.repeat(64), ids: ['motion.turn'] },
  };
  const saved = pack(work);
  const opened = await unpack(saved);
  assert.deepEqual(opened.doc.view, work.doc.view);
  await job.checkpoint(work, true);
  const exported = portable(work);
  for (const file of [exported, await job.takeBytes()]) {
    assert.equal(new TextDecoder().decode(file).includes(draft.text), false);
    const { doc } = await unpack(file);
    assert.deepEqual(doc.view, { at: 1460, idleAt: 0, focus: 'chest', pane: 'feedback', selection: ['p0'] });
  }
  const imported = await importProject(saved);
  assert.notEqual(imported.doc.id, work.doc.id);
  assert.equal(imported.doc.view?.draft, undefined);
  assert.equal(work.doc.view.draft, draft);
});

test('reopening a local edit carries its first brief without turning it into a new instruction', async () => {
  const { job, submits } = await session();
  const take = await candidate();
  const note = '保持第一版的发色。锁住眼神。';
  const observation = '抬手时还会露出一根手指。要保留这个姿势吗？';
  take.firstRequest = note;
  take.firstResponse = observation;
  const files = [pack(take), portable(take)];
  for (const file of files) {
    const content = new TextDecoder().decode(file);
    assert.equal(content.includes(note), false);
    assert.equal(content.includes(observation), false);
  }
  const models = { director: { provider: '视觉', revision: '1' } };
  for (const stageReference of [false, true]) {
    const edit = await Production.start(
      job.scope,
      new File(['source'], '角色.png'),
      '请望向左边。',
      models,
      { maxCalls: 6, maxDrawings: 0 },
      noop,
      { take, feedback: { at: 320, stageReference } },
    );
    const reopened = await Production.read(job.scope, edit.current.id, noop);
    assert.equal(reopened.firstRequest, stageReference ? undefined : note);
    assert.equal(reopened.firstResponse, stageReference ? undefined : observation);
    assert.equal(reopened.current.intent, '请望向左边。');
    assert.equal(reopened.current.lockBaseline, undefined);
    const local = { ...take, ...(await unpack(await reopened.takeBytes())) };
    if (stageReference) assert.equal(await readReference(job.scope, local), undefined);
    else {
      const reference = await readReference(job.scope, local);
      assert.equal(reference?.firstRequest, note);
      assert.equal(reference?.firstResponse, observation);
    }
  }
  assert.deepEqual(submits, []);
});

test('opening a review preserves the first assessment without treating later faults as feedback', async () => {
  const { job, reopen } = await session();
  const report = '这里还有露底。要调整一下吗？';
  const take = await candidate();
  await job.checkpoint(take, true);
  await job.finish('review', report, { blockers: [], observations: [] });
  const result = await reopen();
  assert.equal(result.firstResponse, report);
  const work = { ...take, ...(await unpack(await result.takeBytes())) };
  assert.equal((await readReference(job.scope, work))?.firstResponse, report);
  await result.update({ status: 'paused', result: '执行未确认。' });
  assert.equal((await reopen()).firstResponse, undefined);
});

test('saving a take acknowledges only the local feedback in the written snapshot', async () => {
  const work = await candidate();
  const draft = { id: crypto.randomUUID(), text: '衣服少动一些' };
  const digest = 'sha256:' + 'a'.repeat(64);
  work.doc.view = {
    at: 1330,
    focus: 'face',
    pane: 'feedback',
    selection: [],
    draft,
    skipped: { digest, ids: ['motion.turn', 'motion.gaze'] },
  };
  const written = pack(work);
  const typing = { id: crypto.randomUUID(), text: draft.text + '，保留眼神' };
  const { doc } = await unpack(written);
  assert.deepEqual(savedDraft(doc), draft);
  assert.equal(reviewChanged(doc, draft), false);
  assert.equal(reviewChanged(doc, typing), true);
  assert.equal(reviewChanged(doc, undefined), true);
  const submitted = new Set([draft.id]);
  assert.equal(reviewChanged(doc, undefined, submitted), false);
  assert.equal(reviewChanged(doc, { ...draft, id: crypto.randomUUID() }, submitted), true);
  const later = await unpack(pack({ ...work, doc: { ...doc, view: { ...doc.view!, draft: typing } } }));
  assert.deepEqual(savedDraft(later.doc, submitted), typing);
  assert.equal(reviewChanged(later.doc, typing, submitted), false);
  const choices = { digest, skipped: new Set(['motion.gaze', 'motion.turn']) };
  assert.equal(reviewChanged(doc, draft, undefined, choices), false);
  choices.skipped.delete('motion.gaze');
  assert.equal(reviewChanged(doc, draft, undefined, choices), true);
  choices.skipped.add('motion.blinkMs');
  assert.equal(reviewChanged(doc, draft, undefined, choices), true);
  choices.skipped.clear();
  assert.equal(reviewChanged(doc, draft, undefined, choices), true);
  choices.digest = 'sha256:' + 'b'.repeat(64);
  assert.equal(reviewChanged(doc, draft, undefined, choices), false);
  assert.equal((await unpack(portable(work))).doc.view?.draft, undefined);
});

test('the approved illustration follows a fitted local take, never an imported file or a rendered stage', async () => {
  const { job, files, submits } = await session();
  const work = await candidate();
  work.doc.view = {
    at: 1170,
    focus: 'face',
    pane: 'feedback',
    selection: ['p0'],
    skipped: { digest: 'sha256:' + 'c'.repeat(64), ids: ['turn'] },
  };
  await job.checkpoint(work, true);
  const path = 'rig/production/' + job.current.id + '/';
  const prepared = files.get(path + 'take-1.nrig')!;
  const local = { ...work, ...(await unpack(prepared)) };
  assert.deepEqual(await job.takeBytes(), prepared);
  assert.equal('sha256:' + (await sha256(prepared)), job.current.candidate!.digest);
  assert.deepEqual((await unpack(pack(local))).sourceLink, local.sourceLink);
  const reference = await readReference(job.scope, local);
  assert.equal(reference?.image.size, 6);
  assert.equal(reference?.firstRequest, '左袖');
  const next = await revise(local, [{ kind: 'motion', motion: { ...defaultMotion, blinkMs: 170 } }]);
  const copy = { ...next, doc: { ...next.doc, id: crypto.randomUUID() } };
  assert.equal(await (await readReference(job.scope, copy))!.image.text(), 'source');
  const out = await unpack(portable(copy));
  assert.equal(out.sourceLink, undefined);
  assert.equal(out.doc.view?.skipped, undefined);
  assert.equal(out.doc.view?.at, 1170);
  assert.deepEqual(out.doc.past, next.doc.past);
  const fresh = await importProject(prepared);
  assert.notEqual(fresh.doc.id, local.doc.id);
  assert.equal('sourceLink' in fresh, false);
  assert.equal(fresh.doc.view?.skipped, undefined);
  assert.deepEqual(fresh.basis, local.basis);
  await assert.rejects(
    readReference(job.scope, { ...local, doc: { ...local.doc, original: 'a'.repeat(64) } }),
    /不符/,
  );
  await assert.rejects(
    readReference(job.scope, {
      ...local,
      sourceLink: { ...local.sourceLink!, digest: 'sha256:' + 'b'.repeat(64) },
    }),
    /不符/,
  );
  await job.checkpoint(local, false);
  assert.equal((await unpack(files.get(path + 'take-2.nrig')!)).sourceLink, undefined);
  await job.checkpoint(local, true, { editing: { stageReference: true, at: 0, project: work.doc.id } });
  assert.equal((await unpack(files.get(path + 'take-3.nrig')!)).sourceLink, undefined);
  await assert.rejects(readReference(job.scope, local), /不符/);
  assert.deepEqual(submits, []);
});

test('a paired source is stored once for local copies and missing or changed bytes do not become a reference', async () => {
  const { job, files, submits } = await session();
  const work = await candidate();
  const get = async () => new Blob(['reference'], { type: 'image/png' });
  assert.equal(await keepReference(job.scope, work), work);
  const local = await keepReference(job.scope, work, get);
  const copy = await keepReference(
    job.scope,
    { ...work, doc: { ...work.doc, id: crypto.randomUUID() } },
    get,
  );
  assert.equal((await readReference(job.scope, local))?.firstRequest, undefined);
  assert.equal(await (await readReference(job.scope, local))!.image.text(), 'reference');
  assert.equal(await (await readReference(job.scope, copy))!.image.text(), 'reference');
  const keys = [...files.keys()].filter((n) => n.startsWith('rig/references/'));
  assert.equal(keys.length, 1);
  files.set(keys[0], new Uint8Array([1, 2, 3]));
  await assert.rejects(readReference(job.scope, local), /不符/);
  await assert.rejects(keepReference(job.scope, work, get), /改变/);
  files.delete(keys[0]);
  await assert.rejects(readReference(job.scope, local));
  assert.equal((await unpack(pack(local))).doc.original, work.doc.original);
  assert.deepEqual(submits, []);
});

test('reference input checks the JPEG frame size before decoding and rejects a truncated file', async () => {
  const file = (hex: string) => new File([Buffer.from(hex, 'hex')], '朝阳.JpEg', { type: 'image/jpeg' });
  // An APP marker can carry its own small thumbnail. The progressive
  // outer frame is over the limit even though the thumbnail is not.
  const start = 'ffd8ffe1000cffc00008080040004003ffc2000808';
  await assert.rejects(readIllustration(file(start + '1000100003ffd9')), /1600 万/);
  await assert.rejects(readIllustration(file(start + '0020200103ffd9')), /8192/);
  await assert.rejects(readIllustration(file(start + '0020002003')), /完整/);
  await assert.rejects(readIllustration(file('ffd8ffe10000ffd9')), /完整/);
});

test('a portable work needs the author’s choice, while an existing checksum can only be restored exactly', async () => {
  const { job, files, submits } = await session();
  const work = await candidate();
  // Two decodable 48 × 64 PNGs, same canvas and name, different pixels.
  const png = (body: string) => new File([Buffer.from(body, 'base64')], '角色.png', { type: 'image/png' });
  const first = png('iVBORw0KGgoAAAANSUhEUgAAADAAAABACAAAAAB5S6uaAAAAJElEQVR4nO3LMQEAAAwCIFvav4kZdg9+0qMIgiAIgiAIgvA1DAMEFD2XIx24AAAAAElFTkSuQmCC');
  const second = png('iVBORw0KGgoAAAANSUhEUgAAADAAAABACAAAAAB5S6uaAAAAJElEQVR4nO3LMQEAAAwCIPunMpoZdg9+0qMIgiAIgiAIgvA1DEdNAIjpfeqQAAAAAElFTkSuQmCC');
  const unpaired = { ...work, ...(await importProject(portable(work))) };
  const paths = [...files.keys()];
  await assert.rejects(inspectReference(unpaired, new File(['bad'], '角色.png', { type: 'image/png' })), /PNG/);
  await assert.rejects(inspectReference(unpaired, new File([first], '角色.jpg', { type: 'image/jpeg' })), /PNG/);
  await assert.rejects(inspectReference(unpaired, new File([first], '角色.jpg', { type: 'image/png' })), /扩展名/);
  await assert.rejects(inspectReference(unpaired, new File([first.slice(0, -1)], '角色.png', { type: 'image/png' })), /不完整/);
  const choice = await inspectReference(unpaired, first);
  assert.equal(choice.matched, false);
  assert.equal((await inspectReference(unpaired, second)).matched, false);
  assert.deepEqual([...files.keys()], paths);
  const paired = await choice.keep(job.scope);
  assert.equal(paired.doc, unpaired.doc);
  assert.equal(paired.figure, unpaired.figure);
  const local = { ...work, ...(await unpack(pack(paired))) };
  assert.deepEqual(await (await readReference(job.scope, local))!.image.arrayBuffer(), await first.arrayBuffer());
  await assert.rejects(inspectReference(local, second), /原画不符/);
  const external = pack({ ...local, sourceLink: { ...local.sourceLink!, production: job.current.id } });
  const imported = { ...work, ...(await importProject(external)) };
  assert.notEqual(imported.doc.id, local.doc.id);
  await assert.rejects(
    importProject(pack({ ...imported, sourceLink: local.sourceLink })),
    /两份参考图/,
  );
  assert.equal(await readReference(job.scope, imported), undefined);
  const reopened = { ...work, ...(await unpack(pack(imported))) };
  assert.equal(await readReference(job.scope, reopened), undefined);
  await assert.rejects(inspectReference(reopened, second), /原画不符/);
  const restored = await inspectReference(reopened, first);
  assert.equal(restored.matched, true);
  const linked = await restored.keep(job.scope);
  assert.equal('production' in linked.sourceLink, false);
  assert.equal(linked.expectedSource, undefined);
  assert.equal((await readReference(job.scope, linked))?.firstRequest, undefined);
  assert.equal((await unpack(portable(imported))).expectedSource, undefined);
  assert.equal((await unpack(portable(linked))).sourceLink, undefined);
  assert.deepEqual(submits, []);
});
