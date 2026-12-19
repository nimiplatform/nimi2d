import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../glb';
import { Archive } from '../storage';
import { Production } from './agent/record';
import { dimensions } from './agent/registration';
import { checkExtent, decodeCanvas, encodePNG } from './artwork';
import { pngSize } from './illustrate';
import type { Active } from './project';

const pairedFile = (digest: string) => 'rig/references/' + digest.slice('sha256:'.length) + '.png';
const maxBytes = 32 * 1024 * 1024;

// Check the frame before asking the browser to allocate the decoded image.
// Skip length-delimited metadata, which can include another JPEG thumbnail.
function checkJPEG(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length >= 4 && view.getUint16(0) === 0xffd8 && view.getUint16(data.length - 2) === 0xffd9) {
    for (let p = 2; p + 4 <= data.length && data[p] === 0xff;) {
      p++;
      if (data[p] === 0xff) continue;
      const marker = data[p++];
      const length = view.getUint16(p);
      if (length < 2 || p + length > data.length || marker === 0xda || marker === 0xd9) break;
      if (marker >= 0xc0 && marker <= 0xc2 && length >= 8) {
        checkExtent(view.getUint16(p + 5), view.getUint16(p + 3));
        return;
      }
      p += length;
    }
  }
  throw new Error('请选择完整的 PNG 或 JPEG 原画。');
}

// Both the first brief and later pairings use exactly the same source
// bytes for the preview, archive and digest. Keep PNGs byte-for-byte.
export async function readIllustration(file: File) {
  if (file.size > maxBytes) throw new Error('请选择 32 MiB 以内的 PNG 或 JPEG 原画。');
  const data = new Uint8Array(await file.arrayBuffer());
  if (file.type === 'image/png' && /\.png$/i.test(file.name)) {
    const image = new File([data], file.name, { type: 'image/png' });
    const size = await pngSize(image);
    checkExtent(size.width, size.height);
    // The browser can display partial pixels from a truncated PNG.
    const end = new DataView(data.buffer, data.length - 12);
    if (end.getUint32(0) !== 0 || end.getUint32(4) !== 0x49454e44 || end.getUint32(8) !== 0xae426082)
      throw new Error('PNG 文件不完整，请重新选择原画。');
    return { image, size };
  }
  if (file.type !== 'image/jpeg' || !/\.jpe?g$/i.test(file.name))
    throw new Error('请选择 PNG 或 JPEG 原画，请确认扩展名和文件格式一致。');
  checkJPEG(data);
  const canvas = await decodeCanvas(new Blob([data], { type: 'image/jpeg' })).catch(() => {
    throw new Error('无法打开这张 JPEG，请检查文件是否完整。');
  });
  const png = await encodePNG(canvas).catch(() => {
    throw new Error('未能在本机转换 JPEG，请稍后重试。');
  });
  if (png.size > maxBytes) throw new Error('转为 PNG 后超过 32 MiB，请选择小一些的原画。');
  const image = new File([png], file.name.replace(/\.jpe?g$/i, '.png'), { type: 'image/png' });
  return { image, size: { width: canvas.width, height: canvas.height } };
}

// @nimi-authority: rule.studio.artwork-reference
export async function inspectReference(work: Active, file: File) {
  const { image, size } = await readIllustration(file);
  const data = new Uint8Array(await image.arrayBuffer());
  const digest = 'sha256:' + (await sha256(data));
  const expected = work.sourceLink ?? work.expectedSource;
  if (expected) {
    if (expected.original !== work.doc.original || expected.digest !== digest)
      throw new Error('这张图与工程记录的原画不符。请选择原来的文件。');
  } else {
    const { w, h } = work.original.page;
    const scaled = dimensions(size);
    if ((size.width !== w || size.height !== h) && (scaled.w !== w || scaled.h !== h))
      throw new Error(`画布与分层稿不符。请选择与分层稿（${w} × ${h}）对应的原画。`);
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
