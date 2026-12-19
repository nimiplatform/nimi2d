import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../glb';
import { Archive } from '../storage';
import { Production } from './agent/record';
import { dimensions } from './agent/registration';
import { checkExtent } from './artwork';
import { pngSize } from './illustrate';
import type { Active } from './project';

const pairedFile = (digest: string) => 'rig/references/' + digest.slice('sha256:'.length) + '.png';

// @nimi-authority: rule.studio.artwork-reference
export async function inspectReference(work: Active, file: File) {
  if (file.size > 32 * 1024 * 1024) throw new Error('请选择 32 MiB 以内的 PNG。');
  // Preview and retain the same bytes, even if the file is later edited.
  const data = new Uint8Array(await file.arrayBuffer());
  const image = new Blob([data], { type: file.type });
  const size = await pngSize(image);
  checkExtent(size.width, size.height);
  const digest = 'sha256:' + (await sha256(data));
  const expected = work.sourceLink ?? work.expectedSource;
  if (expected) {
    if (expected.original !== work.doc.original || expected.digest !== digest)
      throw new Error('这张图与工程记录的原画不符。请选择原来的 PNG 文件。');
  } else {
    const { w, h } = work.original.page;
    const scaled = dimensions(size);
    if ((size.width !== w || size.height !== h) && (scaled.w !== w || scaled.h !== h))
      throw new Error(`画布与分层稿不符。请选择与分层稿（${w} × ${h}）对应的 PNG。`);
  }
  return {
    image,
    matched: !!expected,
    // The author can restore the image without reviving a missing
    // production receipt, its private brief or any other project's ID.
    keep: (scope: NimiAppScope) =>
      saveImage(scope, { ...work, firstRequest: undefined, firstResponse: undefined, saved: undefined }, data, digest),
  };
}

// A manually paired PNG has no production receipt. Store it once, with
// the same content check used for other originals, before saving a link.
export async function keepReference(scope: NimiAppScope, work: Active, source?: () => Promise<Blob>) {
  if (!source || work.sourceLink) return work;
  const data = new Uint8Array(await (await source()).arrayBuffer());
  return saveImage(scope, work, data, 'sha256:' + (await sha256(data)));
}

async function saveImage(scope: NimiAppScope, work: Active, data: Uint8Array<ArrayBuffer>, digest: string) {
  const archive = new Archive(scope.client.storage.assets);
  const path = pairedFile(digest);
  if ((await archive.list(path)).some((item) => item.relativePath === path)) {
    if ((await archive.read(path)).digest !== digest) throw new Error('本机参考图已改变，请核对原件。');
  } else await archive.write(path, data, undefined, digest, 'image/png');
  return { ...work, expectedSource: undefined, sourceLink: { original: work.doc.original, digest } };
}

export async function readReference(scope: NimiAppScope, work: Active) {
  const link = work.sourceLink;
  if (!link) return;
  const mismatch = '原画与本机工程不符。';
  if (link.original !== work.doc.original) throw new Error(mismatch);
  if (link.production) {
    const job = await Production.read(scope, link.production, () => {});
    if (job.current.source !== link.digest || job.current.editBase?.stageReference) throw new Error(mismatch);
    return { image: await job.source(), firstRequest: job.firstRequest, firstResponse: job.firstResponse };
  }
  const entry = await new Archive(scope.client.storage.assets).read(pairedFile(link.digest));
  if (entry.digest !== link.digest) throw new Error(mismatch);
  return { image: new Blob([entry.bytes], { type: 'image/png' }), firstRequest: undefined, firstResponse: undefined };
}
