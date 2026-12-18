import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../../src/glb';
import { draw, settleDrawingFailure } from '../../src/rig/agent/artwork';
import { Production } from '../../src/rig/agent/record';
import { productionTools } from '../../src/rig/agent/tools';
import {
  cancelArtwork,
  ArtworkIssue,
  type ArtworkJob,
  describe,
  recover,
  result,
  storeResult,
  submit,
} from '../../src/rig/illustrate';

function scenario() {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const writes: string[] = [];
  const controller = new AbortController();
  const image = { supportedSizes: ['864x1152'], supportedOutputFormats: ['svg'] };
  let revision = '20';
  const scope = {
    signal: controller.signal,
    client: {
      storage: {
        assets: {
          async write({ relativePath, body, expectedSha256 }: {
            relativePath: string; body: Uint8Array<ArrayBuffer>; expectedSha256?: string;
          }) {
            const prior = files.get(relativePath);
            if ((prior && 'sha256:' + await sha256(prior)) !== expectedSha256) throw new Error('concurrent edit');
            files.set(relativePath, body);
            writes.push('saved');
            return { sha256: 'sha256:' + (await sha256(body)) };
          },
          async read({ relativePath }: { relativePath: string }) {
            const data = files.get(relativePath)!;
            return {
              asset: { sizeBytes: data.length, sha256: 'sha256:' + (await sha256(data)) },
              body: [data],
            };
          },
          async list({ prefix }: { prefix: string }) {
            return {
              assets: [...files.keys()]
                .filter((f) => f.startsWith(prefix))
                .map((relativePath) => ({ relativePath })),
            };
          },
        },
      },
      aiConfig: {
        get: async () => ({
          revision,
          effectiveSelections: [
            {
              capabilityContract: 'image.generate',
              state: 'ready',
              resource: { oneofKind: 'local', local: { label: 'On device' } },
              capabilityProfile: {
                detail: { oneofKind: 'image', image },
                inputRoles: [
                  {
                    role: 'reference',
                    carrierMode: 'artifact',
                    mediaKind: 'image',
                    maxItems: 1,
                    acceptedMimeTypes: ['image/png'],
                  },
                ],
              },
            },
          ],
        }),
      },
      ai: {
        artifacts: {
          uploadStream: async () => {
            writes.push('upload');
            return { artifactId: 'sample' };
          },
        },
        scenarioJobs: {
          async submit(
            spec: Record<string, unknown>,
            opts: { clientSubmissionId: string; selection: unknown },
          ) {
            writes.push('submit');
            assert.equal(spec.n, 1);
            assert.equal(spec.outputFormat, 'svg');
            assert.equal('background' in spec, false);
            assert.deepEqual(opts.selection, { slotId: 'illustrate', expectedRevision: '20' });
            assert.ok(files.has('rig/requests/' + opts.clientSubmissionId + '.json'));
            throw new Error('receipt lost');
          },
          async lookupSubmission(id: string) {
            writes.push('lookup');
            return {
              job: {
                jobId: id,
                status: 'completed',
                artifacts: [{ mimeType: 'image/png', artifactRole: 'preview' }],
              },
            };
          },
        },
      },
    },
  } as unknown as NimiAppScope;
  return { scope, writes, files, image, change: () => (revision = '21') };
}

test('drawing approval pins the model and restricts the accepted artifact format', async () => {
  const { scope, writes, image, change } = scenario();
  const choice = await describe(scope);
  change();
  await assert.rejects(
    submit(scope, choice, new Blob(), 'test', scope.signal, () => {}),
    /重新核对/,
  );
  image.supportedOutputFormats = ['png'];
  const raster = await describe(scope);
  assert.deepEqual(raster.formats, ['png']);
  await assert.rejects(
    submit(scope, raster, new Blob(), 'test', scope.signal, () => {}),
    /SVG/,
  );
  image.supportedOutputFormats = ['jpeg'];
  await assert.rejects(describe(scope), /PNG/);
  assert.deepEqual(writes, []);
});
test('receipt loss persists identity, lookup cannot submit, a preview cannot replace the result, and local recovery survives expiry', async () => {
  const { scope, writes, files } = scenario();
  let request = '';
  await assert.rejects(
    submit(scope, await describe(scope), new Blob(), 'author', scope.signal, (r) => (request = r.id)),
    /receipt lost/,
  );
  const path = [...files.keys()][0];
  const retried = await recover(scope, path);
  assert.equal(retried.r.id, request);
  assert.equal(retried.r.instruction, 'author');
  assert.equal(retried.job?.jobId, request);
  await assert.rejects(
    result(scope, retried.job!, scope.signal, () => {}),
    /SVG/,
  );
  const bytes = new TextEncoder().encode('<svg/>');
  await storeResult(scope, request, bytes);
  const local = await recover(scope, path);
  assert.deepEqual(local.bytes, bytes);
  assert.deepEqual(writes, ['upload', 'saved', 'submit', 'lookup', 'saved']);
});

test('an explicit stop after loss of the submit receipt looks up that request and cancels only its live job', async () => {
  const calls: string[] = [];
  const scope = {
    signal: new AbortController().signal,
    client: {
      ai: {
        scenarioJobs: {
          async lookupSubmission(id: string) {
            calls.push('find ' + id);
            return { job: { jobId: 'running-job', status: 'running' } };
          },
          async cancel(id: string) {
            calls.push('stop ' + id);
            return { job: { jobId: id, status: 'canceled', stopOutcome: 'confirmed' } };
          },
        },
      },
    },
  } as unknown as NimiAppScope;
  assert.match(await cancelArtwork(scope, 'new'), /确认取消/);
  assert.deepEqual(calls, ['find new', 'stop running-job']);
  calls.length = 0;
  assert.match(
    await cancelArtwork(scope, 'done', { jobId: 'already', status: 'completed' } as ArtworkJob),
    /已完成/,
  );
  assert.deepEqual(calls, []);
});

test('recovery distinguishes provider cancellation from uncertain billing without submitting again', async () => {
  const { scope, writes } = scenario();
  for (const [stopOutcome, message] of [
    ['not-dispatched', /尚未发往/],
    ['confirmed', /确认取消/],
    ['unconfirmed', /未获确认.*计费/],
  ] as const) {
    const stopped = { status: 'canceled', stopOutcome } as ArtworkJob;
    await assert.rejects(
      result(scope, stopped, scope.signal, () => {}),
      message,
    );
  }
  assert.deepEqual(writes, []);
});

test('canceling a subscription detaches once even when the status response arrives late', async () => {
  const control = new AbortController();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const job = { jobId: 'work', status: 'running' } as ArtworkJob;
  let detached = 0;
  const observed: string[] = [];
  const scope = {
    client: {
      ai: {
        scenarioJobs: {
          async subscribe() {
            return {
              async cancel() {
                detached++;
              },
              async *[Symbol.asyncIterator]() {
                yield { job };
              },
            };
          },
          async get() {
            entered.resolve();
            await release.promise;
            return { job };
          },
        },
      },
    },
  } as unknown as NimiAppScope;
  const pending = result(scope, job, control.signal, (text) => observed.push(text));
  await entered.promise;
  control.abort();
  release.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(detached, 1);
  assert.deepEqual(observed, ['正在分层…']);
});

test('a stop while persisting the request does not dispatch or advertise a live job', async () => {
  const { scope, writes } = scenario();
  const stop = new AbortController();
  const save = scope.client.storage.assets.write;
  Object.assign(scope.client.storage.assets, {
    async write(input: Parameters<typeof save>[0]) {
      const receipt = await save(input);
      stop.abort();
      return receipt;
    },
  });
  let announced = false;
  await assert.rejects(
    submit(scope, await describe(scope), new Blob(), 'art', stop.signal, () => {
      announced = true;
    }),
    { name: 'AbortError' },
  );
  assert.deepEqual(writes, ['upload', 'saved']);
  assert.equal(announced, false);
});

test('aborting at the persisted identity handoff still precedes dispatch', async () => {
  const { scope, writes } = scenario();
  const stop = new AbortController();
  await assert.rejects(
    submit(scope, await describe(scope), new Blob(), 'art', stop.signal, () => stop.abort()),
    { name: 'AbortError' },
  );
  assert.deepEqual(writes, ['upload', 'saved']);
});

test('reports actual stages and intermediate progress without inventing a percentage or claiming success before SVG validation', async () => {
  const { scope, writes } = scenario();
  const calls: string[] = [],
    seen: string[] = [];
  const job = (status: ArtworkJob['status'], percent = 0, step = 0, total = 0): ArtworkJob => ({
    jobId: 'original',
    scenarioType: 'image-generate',
    status,
    progressPercent: percent,
    progressCurrentStep: step,
    progressTotalSteps: total,
    reasonCode: '', reasonDetail: '', traceId: 'test', createdAt: null, updatedAt: null,
    artifacts: status === 'completed' ? [{
      artifactId: 'vector', mimeType: 'image/svg+xml', artifactRole: 'primary',
      bytes: new Uint8Array(), sizeBytes: 6, sha256: '', width: 0, height: 0,
      sampleRateHz: 0, channels: 0, durationMs: 0,
    }] : [],
  });
  Object.assign(scope.client.ai.scenarioJobs, {
    async subscribe(id: string) {
      calls.push('watch ' + id);
      return {
        async *[Symbol.asyncIterator]() {
          for (const snapshot of [
            job('queued'),
            job('running'),
            job('running', 0, 2, 7),
            job('running', 48),
            job('running', 100),
            job('completed', 100),
          ])
            yield { job: snapshot };
        },
        async cancel() {
          calls.push('detach');
        },
      };
    },
    async get(id: string) {
      calls.push('get ' + id);
      return { job: job('queued') };
    },
  });
  Object.assign(scope.client.ai.artifacts, {
    async read(id: string) {
      calls.push('read ' + id);
      assert.match(seen.at(-1)!, /正在读取/);
      return { mimeType: 'image/svg+xml', sizeBytes: 6, bytes: new TextEncoder().encode('<svg/>') };
    },
  });
  const svg = await result(scope, job('submitted'), scope.signal, (text) => seen.push(text));
  assert.equal(new TextDecoder().decode(svg), '<svg/>');
  assert.deepEqual(seen, [
    '已提交，等待处理…',
    '正在排队…',
    '正在分层…',
    '正在分层 · 第 2 步，共 7 步',
    '正在分层 · 48%',
    '正在等待分层结果…',
    '正在读取分层结果…',
  ]);
  assert.deepEqual(calls, ['watch original', 'get original', 'detach', 'read vector']);
  assert.deepEqual(writes, []);
});

test('failed and timed-out artwork retain only public diagnostic fields and actionable advice', async () => {
  const { scope, writes } = scenario();
  for (const [status, reasonCode, reason] of [
    ['failed', 'ai-content-filter-blocked', /检查参考图和制作要求/],
    ['failed', 'ai-provider-rate-limited', /限流/],
    ['failed', 'untrusted-secret-key', /分层失败/],
    ['timeout', '', /超时.*原请求/],
  ] as const) {
    const job = {
      jobId: 'private-source',
      status,
      reasonCode,
      reasonDetail: 'signed URL: private-token',
      traceId: 'private-id',
      diagnostic: { upstreamStatus: 429, upstreamMessage: 'private instruction', field: 'private path' },
    } as ArtworkJob;
    await assert.rejects(
      result(scope, job, scope.signal, () => assert.fail('terminal state is not progress')),
      (e) => {
        assert.ok(e instanceof ArtworkIssue);
        assert.match(e.message, reason);
        assert.match(e.diagnostic, /HTTP 429/);
        assert.doesNotMatch(e.message + e.diagnostic, /private|secret|signed/);
        if (reasonCode.startsWith('ai-')) assert.ok(e.diagnostic.includes(reasonCode));
        return true;
      },
    );
  }
  assert.deepEqual(writes, []);
});

test('a closed or mismatched stream cannot reuse a different receipt or submit again', async () => {
  for (const foreign of [false, true]) {
    const { scope, writes } = scenario();
    const job = { status: 'running', jobId: 'mine', progressPercent: 0 } as ArtworkJob;
    Object.assign(scope.client.ai.scenarioJobs, {
      async subscribe(id: string) {
        writes.push('subscribe ' + id);
        return {
          async *[Symbol.asyncIterator]() {
            if (foreign)
              yield { job: { ...job, status: 'completed', jobId: 'different', progressPercent: 100 } };
          },
          async cancel() {
            writes.push('detach');
          },
        };
      },
      async get(id: string) {
        writes.push('get ' + id);
        return { job };
      },
    });
    const seen: string[] = [];
    await assert.rejects(
      result(scope, job, scope.signal, (s) => seen.push(s)),
      foreign ? /回执不匹配/ : /尚未确认/,
    );
    assert.deepEqual(writes, ['subscribe mine', 'get mine', 'detach']);
    assert.deepEqual(seen, ['正在分层…']);
  }
});

async function production() {
  const { scope, writes } = scenario();
  const choice = await describe(scope);
  const job = await Production.start(scope, new File(['source'], 'role.png'), '保持神态', {
    director: { provider: 'test', revision: '1' }, illustrator: choice,
  }, { maxCalls: 5, maxDrawings: 2 }, () => {});
  const candidate = { number: 1, fitted: true, digest: 'sha256:' + 'a'.repeat(64) };
  await job.update({ candidate, checked: 1, calls: 2 });
  const reopen = () => Production.read(scope, job.current.id, () => {});
  const page = { width: 320, height: 480 } as HTMLCanvasElement;
  const paint = (p: Production) => draw(p, 17, page, choice, '根据原画分层', scope.signal, () => {});
  return { scope, job, choice, writes, candidate, reopen, page, paint };
}

const failed = {
  jobId: 'first', status: 'failed', reasonCode: 'ai-provider-unavailable',
  submissionOutcome: 'unknown', reasonDetail: 'private provider details',
} as ArtworkJob;

test('a confirmed service failure ends the active tool and preserves its budget and prior take', async () => {
  const { scope, job, choice, page, writes, reopen, candidate } = await production();
  Object.assign(scope.client.ai.scenarioJobs, {
    async submit() {
      writes.push('submit');
      return { job: { status: 'queued', jobId: failed.jobId } };
    },
    async subscribe() { return { cancel: async () => {} }; },
    async get() { return { job: failed }; },
  });
  const tool = productionTools(job, page, choice, scope.signal, () => {}, () => false)
    .snapshot().tools().find((t) => t.tool.name === 'draw_layers')!.tool;
  const outcome = await tool.execute({ reason: '分层', plan: '保持原有构图和眼神，补全遮挡区域的手臂、袖口和衣领。' },
    { taskId: 17 } as ToolExecutionApi, BACKGROUND_CONTEXT);
  assert.equal(outcome.control?.terminate, true);
  assert.ok(outcome.isError);
  const { current } = await reopen();
  assert.equal(current.painting, undefined);
  assert.equal(current.status, 'paused');
  assert.match(current.result, /暂不可用/);
  assert.equal(current.steps.length, 1);
  assert.doesNotMatch(JSON.stringify([current, outcome]), /private|回执不明/);
  assert.deepEqual(current.candidate, candidate);
  assert.equal(current.checked, 1);
  assert.equal(current.calls, 2);
  assert.equal(current.drawings, 1);
  assert.equal(writes.filter((s) => s === 'submit').length, 1);
});

test('lost acknowledgement, pending work, damaged download and unconfirmed cancellation leave the request open', async () => {
  const { job, scope, paint, writes, reopen } = await production();
  await assert.rejects(paint(job), /receipt lost/);
  const pending = job.current.painting!;
  const issueFor = (j: ArtworkJob) => result(scope, j, scope.signal, () => {}).catch((error: unknown) => error);
  for (const j of [
    { ...failed, status: 'timeout', reasonCode: 'ai-provider-timeout' },
    { ...failed, interruption: { cause: 'runtime-restart', resubmitDisposition: 'outcome-uncertain' } },
    { ...failed, status: 'canceled', stopOutcome: 'unconfirmed' },
    { ...failed, status: 'completed', artifacts: [{ mimeType: 'image/png', artifactRole: 'preview' }] },
  ] as ArtworkJob[]) {
    const issue = await issueFor(j);
    assert.ok(issue instanceof ArtworkIssue);
    assert.equal(await settleDrawingFailure(job, pending.request, issue), false);
  }
  assert.equal(await settleDrawingFailure(job, pending.request, new Error('failed')), false);
  const issue = await issueFor(failed);
  assert.equal(await settleDrawingFailure(job, crypto.randomUUID(), issue), false);
  assert.deepEqual((await reopen()).current.painting, pending);
  assert.equal(await settleDrawingFailure(job, pending.request, issue), true);
  assert.equal(await settleDrawingFailure(job, pending.request, issue), false);
  const { current } = await reopen();
  assert.equal(current.painting, undefined);
  assert.equal(current.steps.length, 1);
  assert.equal(current.drawings, 1);
  assert.equal(writes.filter((s) => s === 'submit').length, 1);
});

test('recovering the original failed request keeps a format rejection distinct from service unavailability', async () => {
  for (const invalid of [true, false]) {
    const { job, scope, paint, writes, reopen, candidate } = await production();
    await assert.rejects(paint(job), /receipt lost/);
    const id = job.current.painting!.request;
    const seen: string[] = [];
    Object.assign(scope.client.ai.scenarioJobs, {
      async lookupSubmission(request: string) {
        seen.push(request);
        return { job: invalid ? { ...failed, reasonCode: 'ai-output-invalid' } : failed };
      },
    });
    const active = await reopen();
    await assert.rejects(paint(active), (e) =>
      e instanceof ArtworkIssue && e.terminal === 'failed' && e.invalidOutput === invalid);
    const { current } = await reopen();
    assert.deepEqual(seen, [id]);
    assert.equal(current.painting, undefined);
    assert.equal(current.failedDrawing, invalid ? 'svg' : undefined);
    assert.equal(current.status, invalid ? 'working' : 'paused');
    assert.equal(current.drawings, 1);
    assert.deepEqual(current.candidate, candidate);
    assert.equal(writes.filter((s) => s === 'submit').length, 1);
  }
});

test('stop settles only the exact job on a confirmed cancellation and never starts new work', async () => {
  const { job, scope, paint, writes, reopen, candidate } = await production();
  await assert.rejects(paint(job), /receipt lost/);
  const pending = job.current.painting!;
  const stop = () => cancelArtwork(scope, pending.request, undefined,
    (issue) => settleDrawingFailure(job, pending.request, issue));
  for (const [jobId, stopOutcome] of [['other', 'confirmed'], ['first', 'unconfirmed'], ['first', 'confirmed']]) {
    Object.assign(scope.client.ai.scenarioJobs, {
      async lookupSubmission() { return { job: { jobId: 'first', status: 'running' } }; },
      async cancel() { return { job: { jobId, status: 'canceled', stopOutcome } }; },
    });
    const message = await stop();
    const { current } = await reopen();
    if (jobId === 'first' && stopOutcome === 'confirmed') {
      assert.match(message, /确认取消/);
      assert.equal(current.painting, undefined);
      assert.equal(current.status, 'paused');
      assert.equal(current.result, message);
    } else {
      assert.match(message, /未获确认/);
      assert.deepEqual(current.painting, pending);
    }
    assert.deepEqual(current.candidate, candidate);
    assert.equal(current.drawings, 1);
  }
  assert.equal(writes.filter((s) => s === 'submit').length, 1);
});

test('a late failure cannot clear a concurrent revision or manufacture a new request', async () => {
  const { scope, job, paint, reopen, writes } = await production();
  await assert.rejects(paint(job), /receipt lost/);
  const next = await reopen();
  await next.update({ result: '作者已接手' });
  const request = job.current.painting!.request;
  const issue = await result(scope, failed, scope.signal, () => {}).catch((error: unknown) => error);
  await assert.rejects(settleDrawingFailure(job, request, issue), /重新打开/);
  const { current } = await reopen();
  assert.equal(current.result, '作者已接手');
  assert.equal(current.painting?.request, request);
  assert.equal(current.steps.length, 0);
  assert.equal(writes.filter((s) => s === 'submit').length, 1);
});
