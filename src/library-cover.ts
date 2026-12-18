export const coverLimit = 3 * 1024 * 1024;

type Read = (offset: number, length: number) => Promise<Uint8Array<ArrayBuffer>>;

// PSD v1. Only inspect the image resources section, before the large layer
// planes. ag-psd requires a complete document even when skipping all pixels.
export async function embeddedCover(size: number, read: Read) {
  let bytes = await read(0, Math.min(size, 64 * 1024));
  async function through(end: number) {
    if (end > coverLimit || end > size) throw new Error('原画超过预览读取上限');
    if (end > bytes.length) {
      const next = new Uint8Array(end);
      next.set(bytes);
      next.set(await read(bytes.length, end - bytes.length), bytes.length);
      bytes = next;
    }
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  }
  const full = async () => {
    await through(size);
    return bytes;
  };
  const header = await through(4);
  if (header.getUint32(0) !== 0x38425053) return { kind: 'svg', full } as const; // 8BPS
  if (bytes.length < 34 || header.getUint16(4) !== 1) throw new Error('PSD 头部无效');
  const start = 30 + header.getUint32(26); // skip color mode data
  const length = (await through(start + 4)).getUint32(start);
  if (start + 4 + length > size) throw new Error('PSD 资源不完整');
  const end = Math.min(start + 4 + length, coverLimit);
  const data = await through(end);
  for (let p = start + 4; p + 12 <= end; ) {
    if (data.getUint32(p) !== 0x3842494d) break; // 8BIM
    const id = data.getUint16(p + 4);
    const block = p + 6 + ((data.getUint8(p + 6) + 2) & ~1); // even-padded Pascal name
    if (block + 4 > end) break;
    const n = data.getUint32(block),
      offset = block + 4;
    if (offset + n > end) break;
    if (
      id === 1036 &&
      n > 30 &&
      data.getUint32(offset) === 1 &&
      data.getUint16(offset + 24) === 24 &&
      data.getUint16(offset + 26) === 1 &&
      data.getUint16(offset + 28) === 0xffd8
    ) {
      return { kind: 'jpeg', image: bytes.slice(offset + 28, offset + n), full } as const;
    }
    p = offset + n + (n & 1);
  }
  return { kind: 'psd', full } as const;
}

// An absent composite can be stored as an opaque black plane. Transparent
// pixels with differing hidden color values also do not make a preview.
export function hasArtwork(rgba: Uint8ClampedArray) {
  for (let i = 4; i < rgba.length; i += 4) {
    if (rgba[i + 3] !== rgba[3]) return true;
    if (rgba[3] && (rgba[i] !== rgba[0] || rgba[i + 1] !== rgba[1] || rgba[i + 2] !== rgba[2])) return true;
  }
  return false;
}

function scaled(source: HTMLImageElement | HTMLCanvasElement) {
  const cover = document.createElement('canvas');
  const scale = Math.min(540 / source.width, 460 / source.height, 1);
  cover.width = Math.max(1, Math.round(source.width * scale));
  cover.height = Math.max(1, Math.round(source.height * scale));
  const ctx = cover.getContext('2d')!;
  ctx.drawImage(source, 0, 0, cover.width, cover.height);
  if (!hasArtwork(ctx.getImageData(0, 0, cover.width, cover.height).data)) throw new Error('封面为空');
  return cover.toDataURL('image/webp', 0.94);
}

export async function preview(blob: Blob) {
  const image = new Image();
  image.src = URL.createObjectURL(blob);
  try {
    await image.decode();
    return scaled(image);
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

export async function artworkPreview(size: number, read: Read) {
  const cover = await embeddedCover(size, read);
  if (cover.kind === 'svg') {
    const { parseSVG } = await import('./rig/artwork');
    const { root } = parseSVG(new TextDecoder().decode(await cover.full()));
    return preview(new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' }));
  }
  if (cover.kind === 'jpeg') {
    try {
      return await preview(new Blob([cover.image], { type: 'image/jpeg' }));
    } catch {
      // A damaged or uniform thumbnail may still have a usable composite.
    }
  }
  const bytes = await cover.full();
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const height = header.getUint32(14),
    width = header.getUint32(18);
  if (
    !height ||
    !width ||
    height > 8192 ||
    width > 8192 ||
    height * width > 16e6 ||
    header.getUint16(22) !== 8 ||
    header.getUint16(24) !== 3
  )
    throw new Error('无法预览这份 PSD');
  const { readPsd } = await import('ag-psd');
  const doc = readPsd(bytes, { skipLayerImageData: true, skipThumbnail: true, skipLinkedFilesData: true });
  if (!doc.canvas) throw new Error('没有合成预览');
  return scaled(doc.canvas);
}
