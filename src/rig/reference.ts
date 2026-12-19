import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../glb';
import { Archive } from '../storage';
import { Production } from './agent/record';
import type { Active } from './project';

const pairedFile = (digest: string) => 'rig/references/' + digest.slice('sha256:'.length) + '.png';

// A manually paired PNG has no production receipt. Store it once, with
// the same content check used for other originals, before saving a link.
export async function keepReference(scope: NimiAppScope, work: Active, source?: () => Promise<Blob>) {
  if (!source || work.sourceLink) return work;
  const data = new Uint8Array(await (await source()).arrayBuffer());
  const digest = 'sha256:' + (await sha256(data));
  const archive = new Archive(scope.client.storage.assets);
  const path = pairedFile(digest);
  if ((await archive.list(path)).some((item) => item.relativePath === path)) {
    if ((await archive.read(path)).digest !== digest) throw new Error('本机参考图已改变，请核对原件。');
  } else await archive.write(path, data, undefined, digest, 'image/png');
  return { ...work, sourceLink: { original: work.doc.original, digest } };
}

export async function readReference(scope: NimiAppScope, work: Active) {
  const link = work.sourceLink;
  if (!link) return;
  const mismatch = '原画与本机工程不符。';
  if (link.original !== work.doc.original) throw new Error(mismatch);
  if (link.production) {
    const job = await Production.read(scope, link.production, () => {});
    if (job.current.source !== link.digest || job.current.editBase?.stageReference) throw new Error(mismatch);
    return { image: await job.source(), firstRequest: job.firstRequest };
  }
  const entry = await new Archive(scope.client.storage.assets).read(pairedFile(link.digest));
  if (entry.digest !== link.digest) throw new Error(mismatch);
  return { image: new Blob([entry.bytes], { type: 'image/png' }), firstRequest: undefined };
}
