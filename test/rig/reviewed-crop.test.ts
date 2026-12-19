import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initializeCanvas, writePsd } from 'ag-psd';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../../src/glb';
import { Production } from '../../src/rig/agent/record';
import { start } from '../../src/rig/document';
import type { Active } from '../../src/rig/project';
import { structure, type Page } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

const choice = { provider: 'offline', revision: '1' };
const choices = { director: choice, illustrator: choice };
const noop = () => {};

// Keep the normal receipt and draft writer without a running App Host.
async function session() {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const info = async (relativePath: string) => {
    const bytes = files.get(relativePath)!;
    return { relativePath, updatedAt: '2026-12-19', sizeBytes: bytes.length, sha256: 'sha256:' + (await sha256(bytes)) };
  };
  const assets = {
    async list({ prefix }: { prefix: string }) {
      return { assets: await Promise.all([...files.keys()].filter((p) => p.startsWith(prefix)).map(info)) };
    },
    async read({ relativePath }: { relativePath: string }) {
      return { asset: await info(relativePath), body: [files.get(relativePath)!] };
    },
    async write({ relativePath, body }: { relativePath: string; body: Uint8Array<ArrayBuffer> }) {
      files.set(relativePath, body.slice());
      return info(relativePath);
    },
  };
  const scope = { signal: new AbortController().signal, client: { storage: { assets } } } as unknown as NimiAppScope;
  const job = await Production.start(scope, new File(['art'], 'art.png'), '', choices, { maxCalls: 1, maxDrawings: 0 }, noop);
  return { job, reopen: () => Production.read(scope, job.current.id, noop) };
}

async function candidate() {
  const width = 48, height = 64;
  const data = new Uint8ClampedArray(4 * width * height).fill(255);
  data[3] = 0;
  const bytes = new Uint8Array(writePsd({ width, height, imageData: { width, height, data } }));
  const texture = {
    width: 8,
    height: 8,
    getContext: () => ({ getImageData: () => ({ width: 8, height: 8, data: data.slice(4, 260) }) }),
  } as unknown as HTMLCanvasElement;
  const page: Page = {
    w: width,
    h: height,
    warnings: [],
    layers: ['face_base', 'sleeve_L'].map((name, i) => ({
      id: 'p' + i, name, texture, x: 12 + i * 8, y: 8 + i * 16, w: 8, h: 8,
    })),
  };
  const figure = buildFigure(page, structure(page, []));
  const work = await start(bytes, '纸上肖像', 'psd', true);
  return { ...work, figure, page, original: figure, basis: figure.basis, textures: new Map() };
}

async function approve(job: Production, work: Active) {
  const partition = crypto.randomUUID();
  await job.update({ partition });
  job.mapReview = { id: partition, digest: '1'.repeat(64), crop: true };
  await job.checkpoint(work, true, { partition: undefined, acceptCrop: true });
}

test('only an explicit review of this plate can retain the approved crop across edits and a new review', async () => {
  const work = await candidate();
  const { job, reopen } = await session();
  const select = { partition: undefined, acceptCrop: true };
  await assert.rejects(job.checkpoint(work, true, select), /确认/);
  job.mapReview = { id: crypto.randomUUID(), digest: '2'.repeat(64), crop: true };
  await job.update({ partition: crypto.randomUUID() });
  await assert.rejects(job.checkpoint(work, true, select), /确认/);
  await approve(job, work);
  const restored = await reopen();
  const crop = { source: restored.current.source, original: work.doc.original };
  assert.deepEqual(restored.current.candidate?.crop, crop);
  await restored.checkpoint(work, true, { undoable: true });
  assert.deepEqual((await reopen()).current.candidate?.crop, crop);
  restored.draft = async () => work;
  for (const mode of ['candidate', 'occlusion'] as const) {
    const next = await restored.reviewFrom(mode, choices, noop);
    assert.deepEqual(next.current.candidate?.crop, crop);
  }
  const partition = crypto.randomUUID();
  const map = Uint8Array.of(1, 2, 3);
  await restored.archive.write(
    'rig/maps/' + partition + '.json',
    new TextEncoder().encode(
      JSON.stringify({
        id: partition,
        revision: '1',
        provider: 'illustrator',
        reference: 'ref',
        instruction: '',
        time: 1,
      }),
    ),
  );
  await restored.archive.write('rig/candidates/' + partition + '.png', map);
  await restored.update({ status: 'review' });
  const other = await restored.reviewFrom({ partition, digest: await sha256(map) }, choices, noop);
  await other.checkpoint(work, true, { partition: undefined, acceptCrop: false });
  assert.equal(other.current.candidate?.crop, undefined);
  await restored.checkpoint(work, true, { acceptCrop: false });
  assert.equal((await reopen()).current.candidate?.crop, undefined);
});

test('a standalone project or mismatched receipt cannot supply its own reference', async () => {
  const { job, reopen } = await session();
  const work = await candidate();
  const source = { width: 48, height: 64 } as HTMLCanvasElement;
  await job.checkpoint(work, true);
  assert.equal(job.reference(work, source), source);
  await approve(job, work);
  const restored = await reopen();
  const replacement = { ...work, doc: { ...work.doc, original: 'a'.repeat(64) } };
  assert.equal(restored.reference(replacement, source), source);
  restored.current.candidate!.crop!.source = 'sha256:' + 'a'.repeat(64);
  assert.equal(restored.reference(work, source), source);
  await job.checkpoint(replacement, true);
  assert.equal((await reopen()).current.candidate?.crop, undefined);
});

test('the original composite supplies opacity, never the current take’s colour or geometry', async () => {
  const { job } = await session();
  const work = await candidate();
  await approve(job, work);
  const source = { width: 48, height: 64 } as HTMLCanvasElement;
  let painted = false;
  initializeCanvas((width, height) => {
    const ctx = {
      globalCompositeOperation: '',
      putImageData(data: ImageData) {
        assert.equal(data.data[3], 0);
        assert.equal(data.data[7], 255);
      },
      drawImage(input: HTMLCanvasElement) {
        assert.equal(input, source);
        assert.equal(ctx.globalCompositeOperation, 'source-in');
        painted = true;
      },
    };
    return { width, height, getContext: () => ctx } as unknown as HTMLCanvasElement;
  }, (width, height) => ({ width, height, data: new Uint8ClampedArray(4 * width * height) }) as ImageData);
  assert.notEqual(job.reference(work, source), source);
  assert.ok(painted);
  assert.throws(() => job.reference(work, { width: 73, height: 64 } as HTMLCanvasElement), /尺寸/);
});
