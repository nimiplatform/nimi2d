import type { NimiAppScope } from '@nimiplatform/app-shell';
import { Archive } from '../storage';
import { headingBytes, readHeading } from './document';

type Assets = NimiAppScope['client']['storage']['assets'];
type Asset = Awaited<ReturnType<Assets['stat']>>;
type Heading = ReturnType<typeof readHeading>;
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
  return readHeading(prefix, sizeBytes);
}

// Only display metadata is cached, for this editor lifetime. Opening a
// project still reads the full file and verifies its digest and original.
export class ProjectShelf {
  private titles = new Map<string, Heading>();
  async list(assets: Assets, signal: AbortSignal) {
    const records = await new Archive(assets).list(projects);
    const entries = [];
    const keep = new Map<string, Heading>();
    for (const entry of records) {
      signal.throwIfAborted();
      const { relativePath, sha256, updatedAt } = entry;
      const tag = relativePath.slice(projects.length, projects.length + 6);
      const date = new Date(updatedAt).toLocaleString();
      try {
        const heading = this.titles.get(sha256) ?? (await readTitle(assets, entry));
        if (relativePath !== projects + heading.id + '.nrig') throw new Error('存档身份不匹配');
        keep.set(sha256, heading);
        const title = heading.name + ' · r' + heading.revision;
        entries.push({
          relativePath,
          label: title + ' · ' + tag,
          hint: 'r' + heading.revision + ' · ' + tag + ' · ' + date,
          disabled: false,
        });
      } catch {
        entries.push({ relativePath, label: '无法读取 · ' + tag, hint: date, disabled: true });
      }
    }
    signal.throwIfAborted();
    this.titles = keep;
    return entries;
  }
}

export function selectedProject(
  entries: Awaited<ReturnType<ProjectShelf['list']>>,
  previous: string,
  preferred?: string,
) {
  const path = preferred || previous;
  if (path) return entries.find((e) => !e.disabled && e.relativePath === path)?.relativePath ?? '';
  return entries.find((e) => !e.disabled)?.relativePath ?? '';
}
