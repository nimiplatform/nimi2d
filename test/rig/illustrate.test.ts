import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../../src/glb';
import { describe, recover, result, storeResult, submit } from '../../src/rig/illustrate';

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
          async write({ relativePath, body }: { relativePath: string; body: Uint8Array<ArrayBuffer> }) {
            if (files.has(relativePath)) throw new Error('already exists');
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

test('only a prepared SVG selection can upload; changing the model revokes prior approval', async () => {
  const { scope, writes, image, change } = scenario();
  const choice = await describe(scope);
  change();
  await assert.rejects(
    submit(scope, choice, new Blob(), 'test', scope.signal, () => {}),
    /重新核对/,
  );
  image.supportedOutputFormats = ['png'];
  await assert.rejects(describe(scope), /SVG/);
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
  assert.deepEqual(local.svg, bytes);
  assert.deepEqual(writes, ['upload', 'saved', 'submit', 'lookup', 'saved']);
});
