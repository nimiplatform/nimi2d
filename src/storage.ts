import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from './glb';
import { hasSuggestion, partnerReceipt, projectSchema, type PartnerReceipt, type Project } from './project';

type Assets = NimiAppScope['client']['storage']['assets'];
export interface OpenProject {
  project: Project;
  digest: string;
}
const models = 'motion/models/';
const projects = 'motion/projects/';
const path = (p: Project) => projects + p.id + '.json';
const workPath = (id: string) => 'motion/partner-work/' + id + '/';
const receiptPath = (r: PartnerReceipt) => workPath(r.projectId) + r.workId + '.json';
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
  async list(prefix = projects) {
    let cursor: string | undefined;
    const entries = [];
    do {
      const page = await this.assets.list({ prefix, ...(cursor ? { cursor } : {}) });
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
    const digest = await this.write(path(project), encode(project), from?.digest);
    return { project, digest };
  }
  // The editor serializes local edits, but a comparison, project switch or
  // manual change can start while hashing or while storage acknowledges the
  // write. Keep the pending version in both cases. Never replace a newer file.
  async saveInitial(
    from: OpenProject,
    adopted: Project,
    pending: Project,
    untouched: () => boolean,
  ): Promise<OpenProject> {
    if (from.project.id !== adopted.id || pending.id !== adopted.id || from.project.revision !== 1)
      throw new Error('初次制作的工程已改变。');
    const body = encode(adopted);
    const digest = 'sha256:' + (await sha256(body));
    if (!untouched()) return this.save(pending, from);
    await this.write(path(adopted), body, from.digest, digest);
    const saved = { project: adopted, digest };
    if (untouched()) return saved;
    return this.save({ ...pending, revision: adopted.revision + 1 }, saved);
  }
  async track(receipt: PartnerReceipt) {
    await this.write(receiptPath(receipt), encode(partnerReceipt.parse(receipt)));
  }
  async outstanding(project: Project) {
    const results: PartnerReceipt[] = [];
    for (const { relativePath } of await this.list(workPath(project.id))) {
      const receipt = partnerReceipt.parse(decode((await this.read(relativePath)).bytes));
      if (
        receiptPath(receipt) !== relativePath ||
        receipt.projectId !== project.id ||
        receipt.bodySha256 !== project.bodySha256
      )
        throw new Error('伙伴任务的核对记录与工程不符。');
      if (hasSuggestion(project, receipt.workId)) {
        // The project write succeeded before the receipt could be removed.
        await this.forget(receipt).catch(() => {});
      } else {
        results.push(receipt);
      }
    }
    return results;
  }
  async forget(receipt: PartnerReceipt) {
    await this.assets.remove(receiptPath(receipt));
  }
  private async write(
    relativePath: string,
    body: Uint8Array<ArrayBuffer>,
    expectedSha256?: string,
    preparedDigest?: string,
  ) {
    const digest = preparedDigest ?? 'sha256:' + (await sha256(body));
    try {
      const asset = await this.assets.write({
        relativePath,
        body,
        mediaType: 'application/json',
        ...(expectedSha256 ? { expectedSha256 } : {}),
      });
      if (asset.sha256 !== digest) throw new Error('写入的工程内容不一致。');
    } catch (error) {
      // A lost write receipt is only a success when the exact revision is readable.
      const actual = await this.read(relativePath).catch(() => null);
      if (actual?.digest !== digest) throw error;
    }
    return digest;
  }
}
