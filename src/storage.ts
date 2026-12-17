import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from './glb';
import { projectSchema, type Project } from './project';

type Assets = NimiAppScope['client']['storage']['assets'];
export interface OpenProject {
  project: Project;
  digest: string;
}
const models = 'motion/models/';
const projects = 'motion/projects/';
const path = (p: Project) => projects + p.id + '.json';
export const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

export class Archive {
  constructor(private assets: Assets) {}
  async read(relativePath: string) {
    const result = await this.assets.read({ relativePath });
    if (result.asset.sizeBytes > 64 * 1024 * 1024) throw new Error('文件超过 64 MiB。');
    const bytes = new Uint8Array(result.asset.sizeBytes);
    let offset = 0;
    for await (const chunk of result.body) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const digest = 'sha256:' + (await sha256(bytes));
    if (offset !== bytes.length || digest !== result.asset.sha256) throw new Error('存档损坏或未完整读入。');
    return { bytes, digest };
  }
  async storeBody(data: Uint8Array<ArrayBuffer>) {
    const hash = await sha256(data);
    const relativePath = models + hash + '.vrm';
    const { assets } = await this.assets.list({ prefix: relativePath });
    if (assets.some((a) => a.relativePath === relativePath)) {
      await this.body(hash);
    } else {
      const asset = await this.assets.write({ relativePath, body: data, mediaType: 'model/gltf-binary' });
      if (asset.sha256 !== 'sha256:' + hash) throw new Error('模型存储不完整。');
    }
    return hash;
  }
  async body(hash: string) {
    const { bytes, digest } = await this.read(models + hash + '.vrm');
    if (digest !== 'sha256:' + hash) throw new Error('工程所需的模型已改变。请选择原 VRM 文件。');
    return bytes;
  }
  async list() {
    let cursor: string | undefined;
    const entries = [];
    do {
      const page = await this.assets.list({ prefix: projects, ...(cursor ? { cursor } : {}) });
      entries.push(...page.assets);
      cursor = page.nextCursor;
    } while (cursor);
    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async open(relativePath: string): Promise<OpenProject> {
    const { bytes, digest } = await this.read(relativePath);
    const project = projectSchema.parse(decode(bytes));
    if (path(project) !== relativePath) throw new Error('工程身份与存档不符。');
    return { project, digest };
  }
  async save(project: Project, from?: OpenProject): Promise<OpenProject> {
    if (from && (from.project.id !== project.id || from.project.revision >= project.revision))
      throw new Error('编辑依据已改变，请重新打开工程。');
    const relativePath = path(project);
    const body = encode(project);
    const digest = 'sha256:' + (await sha256(body));
    try {
      const asset = await this.assets.write({
        relativePath,
        body,
        mediaType: 'application/json',
        ...(from ? { expectedSha256: from.digest } : {}),
      });
      if (asset.sha256 !== digest) throw new Error('写入的工程内容不一致。');
    } catch (error) {
      // A lost write receipt is only a success when the exact revision is readable.
      const actual = await this.read(relativePath).catch(() => null);
      if (actual?.digest !== digest) throw error;
    }
    return { project, digest };
  }
}
