import type { NimiAppScope } from '@nimiplatform/app-shell';
import { Archive } from '../storage';
import { headingBytes, readHeading } from './document';

type Assets = NimiAppScope['client']['storage']['assets'];
type Asset = Awaited<ReturnType<Assets['stat']>>;
type Heading = Awaited<ReturnType<typeof readTitle>>;
export const projects = 'rig/projects/';

async function readTitle(assets: Assets, entry: Asset) {
  const { relativePath, sizeBytes, sha256 } = entry;
  if (sizeBytes < 5) throw new Error('工程不完整');
  const length = Math.min(headingBytes, sizeBytes);
  const { asset, body, range } = await assets.read({ relativePath, offset: 0, length });
  const prefix = new Uint8Array(length);
  let offset = 0;
  for await (const chunk of body) {
    prefix.set(chunk, offset);
    offset += chunk.length;
  }
  if (
    offset !== length ||
    range.offset !== 0 ||
    range.length !== length ||
    asset.relativePath !== relativePath ||
    asset.sha256 !== sha256
  )
    throw new Error('工程版本已变化');
  return { ...readHeading(prefix, sizeBytes), sourceOffset: 4 + new DataView(prefix.buffer).getUint32(0) };
}

// Only display metadata is cached, for this editor lifetime. Opening a
// project still reads the full file and verifies its digest and original.
export class ProjectShelf {
  private titles = new Map<string, Heading>();
  async list(assets: Assets, signal: AbortSignal) {
    const records = await new Archive(assets).list(projects);
    const entries: (Pick<Asset, 'relativePath' | 'updatedAt' | 'sizeBytes' | 'sha256'> & {
      heading?: Heading;
    })[] = [];
    const keep = new Map<string, Heading>();
    for (const entry of records) {
      signal.throwIfAborted();
      const { relativePath, sha256, updatedAt } = entry;
      const item = { relativePath, updatedAt, sha256, sizeBytes: entry.sizeBytes };
      try {
        const heading = this.titles.get(sha256) ?? (await readTitle(assets, entry));
        if (relativePath !== projects + heading.id + '.nrig') throw new Error('存档身份不匹配');
        keep.set(sha256, heading);
        entries.push({ ...item, heading });
      } catch {
        entries.push(item);
      }
    }
    signal.throwIfAborted();
    this.titles = keep;
    return entries;
  }
}
