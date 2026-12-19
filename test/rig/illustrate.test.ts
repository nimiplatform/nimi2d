import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import { createNimiLocalAppAIConsumptionClient } from '@nimiplatform/sdk/app';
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
  requestKind,
  requestPath,
  requests,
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
          async write({
            relativePath,
            body,
            expectedSha256,
          }: {
            relativePath: string;
            body: Uint8Array<ArrayBuffer>;
            expectedSha256?: string;
          }) {
            const prior = files.get(relativePath);
            if ((prior && 'sha256:' + (await sha256(prior))) !== expectedSha256)
              throw new Error('concurrent edit');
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
                .map((relativePath) => ({ relativePath, updatedAt: '2026-12-18T11:00:00Z' })),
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
                    carrierMode: 'artifact_only',
                    minItems: 0,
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

const pngBlob = (data: string) => new Blob([Buffer.from(data, 'base64')], { type: 'image/png' });
// A 2 × 1 RGB painting and an opaque black / white mask, with different bytes.
const pngPixel = pngBlob(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGN4aGNjs+UXAAp/A0Rh5yZBAAAAAElFTkSuQmCC',
);
const maskPixel = pngBlob(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgYGD4//8/AAYBAv4CsjmuAAAAAElFTkSuQmCC',
);
const dimensions = { w: 2, h: 1 };

const inputRole = (role: string) => ({
  role,
  mediaKind: 'image',
  carrierMode: 'artifact_only',
  minItems: 0,
  maxItems: 1,
  acceptedMimeTypes: ['image/png'],
  maxItemBytes: 1024,
});

function patchSession(roles = [inputRole('reference'), inputRole('mask')]) {
  const sample = scenario();
  Object.assign(sample.image, {
    supportedOutputFormats: ['png', 'svg'],
    supportedSizes: ['1K'],
    supportedAspectRatios: ['2:3', '16:9'],
  });
  const { scope } = sample;
  const read = scope.client.aiConfig.get;
  Object.assign(scope.client.aiConfig, {
    async get() {
      const config = await read({ slotId: 'illustrate' });
      Object.assign(config.effectiveSelections[0].capabilityProfile!, { inputRoles: roles });
      return config;
    },
  });
  return { ...sample, roles };
}

for (const base of ['source', 'reference'] as const) {
  test(
    'masked PNG uses the public SDK, keeps the ' +
      base +
      ' role and recovers under the original painting identity',
    async () => {
      const { scope, writes, files } = patchSession([inputRole(base), inputRole('mask')]);
      const uploads: Buffer[] = [];
      const requestsSent: unknown[] = [];
      let id = '';
      const client = createNimiLocalAppAIConsumptionClient({
        artifacts: {
          async uploadStream(mimeType: string, chunks: AsyncIterable<Uint8Array>) {
            const bytes = [];
            for await (const chunk of chunks) bytes.push(chunk);
            const body = Buffer.concat(bytes);
            uploads.push(body);
            return { artifactId: 'owned-' + uploads.length, sizeBytes: body.length, mimeType };
          },
        },
        scenarioJobs: {
          async submit(spec: unknown, opts: unknown) {
            requestsSent.push({ spec, opts });
            throw new Error('lost receipt');
          },
        },
      } as unknown as Parameters<typeof createNimiLocalAppAIConsumptionClient>[0]);
      const { ai } = scope.client;
      Object.assign(ai.artifacts, { uploadStream: client.artifacts.uploadStream });
      Object.assign(ai.scenarioJobs, { submit: client.scenarioJobs.submit });
      const choice = await describe(scope);
      assert.equal(choice.mask?.role, base);
      await assert.rejects(
        submit(
          scope,
          choice,
          pngPixel,
          '补画',
          scope.signal,
          async (r) => {
            id = r.id;
            assert.equal(r.mask, 'owned-2');
            assert.ok(files.has(requestPath(id, 'patch')));
            assert.equal(requestsSent.length, 0);
          },
          'png',
          dimensions,
          maskPixel,
        ),
        /lost receipt/,
      );
      assert.deepEqual(uploads, [
        Buffer.from(await pngPixel.arrayBuffer()),
        Buffer.from(await maskPixel.arrayBuffer()),
      ]);
      assert.deepEqual(requestsSent, [
        {
          spec: {
            type: 'image-generate',
            prompt: '补画',
            negativePrompt: '',
            n: 1,
            size: '1K',
            aspectRatio: '16:9',
            quality: '',
            style: '',
            outputFormat: 'png',
            inputs: [
              { role: base, mediaKind: 'image', ref: { artifactId: 'owned-1' } },
              { role: 'mask', mediaKind: 'image', ref: { artifactId: 'owned-2' } },
            ],
          },
          opts: { clientSubmissionId: id, selection: { slotId: 'illustrate', expectedRevision: '20' } },
        },
      ]);
      const path = requestPath(id, 'patch');
      assert.equal(path, 'rig/patches/' + id + '.json');
      assert.equal(requestKind(path), 'patch');
      assert.equal(requestKind(requestPath(id, 'png')), 'png');
      assert.equal(requestKind(requestPath(id)), 'svg');
      const saved = await recover(scope, path, 'patch');
      assert.equal(saved.r.mask, 'owned-2');
      assert.equal(saved.job?.jobId, id);
      await assert.rejects(recover(scope, path, 'png'), /身份/);
      const mapPath = requestPath(id, 'png');
      files.set(mapPath, files.get(path)!);
      await assert.rejects(recover(scope, mapPath), /身份/);
      files.delete(mapPath);
      await assert.rejects(
        result(scope, saved.job!, scope.signal, () => {}, 'patch'),
        /PNG/,
      );
      const bytes = new Uint8Array(await pngPixel.arrayBuffer());
      Object.assign(ai.artifacts, {
        read: async (key: string) => {
          assert.equal(key, 'paint');
          return { bytes, mimeType: 'image/png', sizeBytes: bytes.length };
        },
      });
      const primary = { artifactRole: 'primary', mimeType: 'image/png', artifactId: 'paint' };
      const body = await result(
        scope,
        { ...saved.job!, artifacts: [...saved.job!.artifacts, primary] } as ArtworkJob,
        scope.signal,
        () => {},
        'patch',
      );
      await storeResult(scope, id, body, 'patch');
      assert.deepEqual((await recover(scope, path, 'patch')).bytes, bytes);
      assert.deepEqual(
        (await requests(scope)).map((f) => f.relativePath),
        [path],
      );
      assert.equal(writes.filter((s) => s === 'lookup').length, 1);
      assert.equal(requestsSent.length, 1);
    },
  );
}

test('only a single admitted PNG base and mask can be submitted together', async () => {
  const base = inputRole('source'),
    ref = inputRole('reference'),
    mask = inputRole('mask');
  for (const roles of [
    [base],
    [base, { ...mask, carrierMode: 'https_url_only' }],
    [base, { ...mask, mediaKind: 'audio' }],
    [base, { ...mask, maxItems: 0 }],
    [base, { ...mask, acceptedMimeTypes: ['image/jpeg'] }],
    [base, { ...mask, minItems: 2 }],
    [base, mask, { ...ref, minItems: 1 }, { ...inputRole('control'), minItems: 1 }],
  ]) {
    const { scope, writes } = patchSession(roles);
    const choice = await describe(scope);
    assert.equal(choice.mask, undefined);
    await assert.rejects(
      submit(scope, choice, pngPixel, '补画', scope.signal, () => {}, 'png', dimensions, maskPixel),
      /蒙版/,
    );
    assert.deepEqual(writes, []);
  }
  const { scope } = patchSession([base, mask, ref]);
  const choice = await describe(scope);
  assert.equal(choice.mask?.role, 'source');
  assert.equal(choice.role, 'reference');
});

test('an oversized single input stops before upload even below the aggregate limit', async () => {
  for (const base of ['reference', 'source']) {
    const role = { ...inputRole(base), maxItemBytes: pngPixel.size - 1 };
    const { scope, image, writes } = patchSession([role]);
    Object.assign(image, { maxTotalInputBytes: pngPixel.size * 2 });
    const choice = await describe(scope);
    await assert.rejects(
      submit(scope, choice, pngPixel, '分层', scope.signal, () => assert.fail('persisted'), 'png', dimensions),
      /单张大小上限/,
    );
    assert.deepEqual(writes, []);
  }
});

test('failed preflight and cancellation cannot start a paid edit or submit one image alone', async () => {
  const { scope, image, roles, writes } = patchSession();
  const check = async (format: 'png' | 'svg', blob: Blob, canvas = dimensions) => {
    const choice = await describe(scope);
    await assert.rejects(
      submit(scope, choice, pngPixel, '补画', scope.signal, () => {}, format, canvas, blob),
      /蒙版|PNG|尺寸|上限/,
    );
  };
  await check('svg', maskPixel);
  await check('png', new Blob(['broken'], { type: 'image/png' }));
  await check('png', new Blob([maskPixel], { type: 'image/jpeg' }));
  await check('png', maskPixel, { w: 1, h: 2 });
  await check(
    'png',
    pngBlob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC'),
  );
  roles[1].maxItemBytes = 1;
  await check('png', maskPixel);
  roles[1].maxItemBytes = 1024;
  roles[0].maxItemBytes = 1;
  await check('png', maskPixel);
  roles[0].maxItemBytes = 1024;
  Object.assign(image, { maxTotalInputBytes: pngPixel.size + maskPixel.size - 1 });
  await check('png', maskPixel);
  Object.assign(image, { maxTotalInputBytes: pngPixel.size + maskPixel.size });
  assert.equal(writes.length, 0);
  const cancel = new AbortController();
  Object.assign(scope.client.ai.artifacts, {
    uploadStream: async () => {
      writes.push('one');
      cancel.abort();
      return { artifactId: 'base' };
    },
  });
  await assert.rejects(
    submit(
      scope,
      await describe(scope),
      pngPixel,
      '补画',
      cancel.signal,
      () => {},
      'png',
      dimensions,
      maskPixel,
    ),
    { name: 'AbortError' },
  );
  assert.deepEqual(writes, ['one']);
});

test('masked work binds the checked model and persists both inputs before a late cancel', async () => {
  const { scope, roles, image, change, writes, files } = patchSession();
  Object.assign(image, { maxN: 0 });
  assert.equal((await describe(scope)).mask, undefined);
  Object.assign(image, { maxN: 1 });
  Object.assign(roles[1], { carrierMode: 'artifact_or_https_url' });
  const stale = await describe(scope);
  change();
  await assert.rejects(
    submit(scope, stale, pngPixel, '补画', scope.signal, () => {}, 'png', dimensions, maskPixel),
    /重新核对/,
  );
  assert.equal(writes.length, 0);
  const cancel = new AbortController();
  await assert.rejects(
    submit(
      scope,
      await describe(scope),
      pngPixel,
      '补画',
      cancel.signal,
      (r) => {
        assert.equal(requestKind([...files.keys()][0]), 'patch');
        assert.ok(r.mask);
        cancel.abort();
      },
      'png',
      dimensions,
      maskPixel,
    ),
    { name: 'AbortError' },
  );
  assert.deepEqual(writes, ['upload', 'upload', 'saved']);
});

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
    reasonCode: '',
    reasonDetail: '',
    traceId: 'test',
    createdAt: null,
    updatedAt: null,
    artifacts:
      status === 'completed'
        ? [
            {
              artifactId: 'vector',
              mimeType: 'image/svg+xml',
              artifactRole: 'primary',
              bytes: new Uint8Array(),
              sizeBytes: 6,
              sha256: '',
              width: 0,
              height: 0,
              sampleRateHz: 0,
              channels: 0,
              durationMs: 0,
            },
          ]
        : [],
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
  const job = await Production.start(
    scope,
    new File(['source'], 'role.png'),
    '保持神态',
    {
      director: { provider: 'test', revision: '1' },
      illustrator: choice,
    },
    { maxCalls: 5, maxDrawings: 2 },
    () => {},
  );
  const candidate = { number: 1, fitted: true, digest: 'sha256:' + 'a'.repeat(64) };
  await job.update({ candidate, checked: 1, calls: 2 });
  const reopen = () => Production.read(scope, job.current.id, () => {});
  const page = { width: 320, height: 480 } as HTMLCanvasElement;
  const paint = (p: Production) => draw(p, 17, page, choice, '根据原画分层', scope.signal, () => {});
  return { scope, job, choice, writes, candidate, reopen, page, paint };
}

const failed = {
  jobId: 'first',
  status: 'failed',
  reasonCode: 'ai-provider-unavailable',
  submissionOutcome: 'unknown',
  reasonDetail: 'private provider details',
} as ArtworkJob;

test('a confirmed partition input limit can only change a future reference, never replay a submission', async () => {
  const { scope, job, reopen, writes } = await production();
  const request = crypto.randomUUID();
  const map = [
    { role: 'body', label: '外套', overlap: 12 },
    { role: 'face', label: '脸', overlap: 3 },
    { role: 'hair', label: '头发', overlap: 0 },
  ] as const;
  await job.update({
    candidate: undefined,
    checked: undefined,
    maxCalls: 10,
    drawings: 1,
    painting: { request, task: 7, map: [...map] },
  });
  const overflow = {
    ...failed,
    reasonCode: 'ai-input-invalid',
    diagnostic: {
      layer: 'upstream_or_engine',
      upstreamStatus: 400,
      upstreamMessage:
        'The input token count exceeds the maximum number of tokens allowed (5000); input token count: 12000.',
    },
  } as ArtworkJob;
  const issueFor = (j: ArtworkJob) =>
    result(scope, j, scope.signal, () => {}, 'png').catch((e: unknown) => e);
  for (const j of [
    { ...overflow, interruption: { cause: 'runtime-restart', resubmitDisposition: 'outcome-uncertain' } },
    { ...overflow, reasonCode: 'ai-content-filter-blocked' },
    { ...overflow, diagnostic: { ...overflow.diagnostic, upstreamMessage: 'input invalid. private token.' } },
    { ...overflow, status: 'timeout' },
  ] as ArtworkJob[]) {
    const error = await issueFor(j);
    assert.ok(error instanceof ArtworkIssue);
    assert.equal(error.inputLimit, false);
    assert.equal(error.referenceScale, undefined);
    assert.doesNotMatch(error.message + error.diagnostic, /private|12000/);
  }
  const error = await issueFor(overflow);
  assert.ok(error instanceof ArtworkIssue && error.inputLimit && error.terminal === 'failed');
  assert.equal(error.referenceScale, 5000 / 12000);
  for (const [count, scale] of [
    ['6000', 0.5], ['8000000', 0.25], ['4999', undefined], ['0', undefined],
    ['12000.4', undefined], ['12000x', undefined], ['unknown', undefined],
  ] as const) {
    const diagnostic = overflow.diagnostic!;
    const upstreamMessage = diagnostic.upstreamMessage.replace('12000', count);
    const issue = await issueFor({ ...overflow, diagnostic: { ...diagnostic, upstreamMessage } });
    assert.ok(issue instanceof ArtworkIssue && issue.inputLimit);
    assert.equal(issue.referenceScale, scale);
    assert.ok(!JSON.stringify(issue).includes('input token count'));
  }
  assert.match(error.message, /超过上限/);
  assert.doesNotMatch(error.message + error.diagnostic, /12000/);
  assert.equal(await settleDrawingFailure(job, crypto.randomUUID(), error), false);
  assert.equal(job.current.smallMap, undefined);
  assert.ok(await settleDrawingFailure(job, request, error));
  const next = await reopen();
  assert.equal(next.current.smallMap, true);
  assert.equal(next.current.referenceScale, 5000 / 12000);
  assert.equal(next.current.drawings, 1);
  assert.equal(next.current.painting, undefined);
  assert.equal(next.current.status, 'paused');
  const again = crypto.randomUUID();
  await next.update({ drawings: 2, painting: { request: again, task: 8, map: [...map] } });
  assert.ok(await settleDrawingFailure(next, again, error));
  assert.equal((await reopen()).current.failedDrawing, 'png');
  assert.ok(!writes.includes('submit') && !writes.includes('upload'));
});

test('the active director can decide on a smaller partition, with no duplicate request or extra budget', async () => {
  for (const [maxDrawings, calls, paused, more] of [
    [2, 1, false, true],
    [2, 1, true, false],
    [1, 1, false, false],
    [2, 6, false, false],
  ] as const) {
    const { scope, writes, image } = scenario();
    image.supportedOutputFormats = ['png'];
    const choice = await describe(scope);
    const job = await Production.start(
      scope,
      new File(['scene'], 'scene.png'),
      '慢眨',
      { director: { provider: 'test', revision: '1' }, illustrator: choice },
      { maxCalls: 10, maxDrawings },
      () => {},
    );
    await job.update({ calls });
    Object.assign(scope.client.ai.scenarioJobs, {
      async submit() {
        writes.push('submit');
        return {
          job: {
            ...failed,
            reasonCode: 'ai-input-invalid',
            diagnostic: {
              layer: 'upstream_or_engine',
              upstreamStatus: 400,
              upstreamMessage:
                'The input token count exceeds the maximum number of tokens allowed (8192); input token count: 8600.',
            },
          },
        };
      },
    });
    const plate = { width: 672, height: 896 } as HTMLCanvasElement;
    const cut = productionTools(
      job,
      plate,
      choice,
      scope.signal,
      () => {},
      () => paused,
    )
      .snapshot()
      .tools()
      .find((t) => t.tool.name === 'separate_ink')!.tool;
    const args = {
      parts: [
        { label: '衣', role: 'body', overlap: 10 },
        { label: '脸', role: 'face', overlap: 3 },
        { label: '发', role: 'hair', overlap: 4 },
      ],
      reason: '按图分层',
    };
    const output = await cut.execute(args, { taskId: 19 } as ToolExecutionApi, BACKGROUND_CONTEXT);
    assert.ok(output.isError);
    assert.equal(output.control?.terminate, !more);
    if (more) assert.match(JSON.stringify(output.output), /half-size/);
    const recovered = await Production.read(scope, job.current.id, () => {});
    assert.equal(recovered.current.smallMap, true);
    assert.equal(recovered.current.referenceScale, 0.5);
    assert.equal(recovered.current.drawings, 1);
    assert.equal(recovered.current.painting, undefined);
    assert.equal(recovered.current.maxDrawings, maxDrawings);
    assert.deepEqual(
      writes.filter((x) => x === 'submit'),
      ['submit'],
    );
    assert.ok(!JSON.stringify(output).includes('8600'));
  }
});

test('a confirmed service failure ends the active tool and preserves its budget and prior take', async () => {
  const { scope, job, choice, page, writes, reopen, candidate } = await production();
  Object.assign(scope.client.ai.scenarioJobs, {
    async submit() {
      writes.push('submit');
      return { job: { status: 'queued', jobId: failed.jobId } };
    },
    async subscribe() {
      return { cancel: async () => {} };
    },
    async get() {
      return { job: failed };
    },
  });
  const tool = productionTools(
    job,
    page,
    choice,
    scope.signal,
    () => {},
    () => false,
  )
    .snapshot()
    .tools()
    .find((t) => t.tool.name === 'draw_layers')!.tool;
  const outcome = await tool.execute(
    { reason: '分层', plan: '保持原有构图和眼神，补全遮挡区域的手臂、袖口和衣领。' },
    { taskId: 17 } as ToolExecutionApi,
    BACKGROUND_CONTEXT,
  );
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
  const issueFor = (j: ArtworkJob) =>
    result(scope, j, scope.signal, () => {}).catch((error: unknown) => error);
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
    await assert.rejects(
      paint(active),
      (e) => e instanceof ArtworkIssue && e.terminal === 'failed' && e.invalidOutput === invalid,
    );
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
  const stop = () =>
    cancelArtwork(scope, pending.request, undefined, (issue) =>
      settleDrawingFailure(job, pending.request, issue),
    );
  for (const [jobId, stopOutcome] of [
    ['other', 'confirmed'],
    ['first', 'unconfirmed'],
    ['first', 'confirmed'],
  ]) {
    Object.assign(scope.client.ai.scenarioJobs, {
      async lookupSubmission() {
        return { job: { jobId: 'first', status: 'running' } };
      },
      async cancel() {
        return { job: { jobId, status: 'canceled', stopOutcome } };
      },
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
