import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../../src/glb';
import { completeDrawing, draw } from '../../src/rig/agent/artwork';
import { Production } from '../../src/rig/agent/record';
import { available, faceTimes, productionTools } from '../../src/rig/agent/tools';
import { edit, pack, start, unpack } from '../../src/rig/document';
import { describe, type Choice } from '../../src/rig/illustrate';
import { revise, type Active } from '../../src/rig/project';
import { defaultMotion, sample, structure, type Page } from '../../src/rig/rig';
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
        assets: await Promise.all([...files.keys()].filter((path) => path.startsWith(prefix)).map(info)),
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

test('saved artwork can be inspected on a separate budget without reopening the old request or buying a drawing', async () => {
  const { job, reopen, submits, choice } = await session();
  await job.update({ waiting: true, calls: 1, status: 'paused' });
  const partition = crypto.randomUUID();
  const revision = await job.reviewFrom(
    { partition },
    { director: { provider: '新视觉', revision: '5' }, illustrator: choice },
    noop,
  );
  assert.notEqual(revision.current.id, job.current.id);
  assert.equal(revision.current.source, job.current.source);
  assert.equal(revision.current.calls, 0);
  assert.equal(revision.current.maxDrawings, 0);
  assert.equal(revision.current.waiting, false);
  assert.equal(revision.current.partition, partition);
  assert.ok(available(revision, 'assign_regions'));
  const take = await candidate();
  await revision.checkpoint(take, true, { partition: undefined });
  assert.ok(!available(revision, 'assign_regions'));
  assert.ok(!available(revision, 'draw_layers'));
  assert.ok(!available(revision, 'separate_ink'));
  assert.deepEqual((await reopen()).current, job.current);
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
  assert.ok(!available(job, 'direct_motion'));
  await job.update({ calls: job.current.maxCalls - 1 });
  assert.ok(!available(job, 'adjust_parts'));
  assert.ok(available(job, 'finish_take'));
  assert.notEqual(job.current.status, 'ready');
});

test('face checks capture different poses on either side of a short or long closed hold', () => {
  for (const blinkMs of [40, 230, 420]) {
    const motion = { ...defaultMotion, blinkMs };
    const [start, closing, closed, opening, turned, end] = faceTimes(blinkMs).map((ms) => sample(motion, ms));
    assert.equal(start.blink, 0);
    assert.ok(closing.blink > 0 && closing.blink < 1);
    assert.equal(closed.blink, 1);
    assert.ok(closed.mouth > 0);
    assert.ok(opening.blink > 0 && opening.blink < 1);
    assert.ok(turned.blink === 0 && turned.turn !== 0);
    assert.deepEqual(end, start);
  }
});
