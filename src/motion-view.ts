import { z } from 'zod';
import { hasSuggestion, remaining, type Project } from './project';
import type { Archive } from './storage';

const cursor = z.strictObject({
  time: z.int().min(0).max(60_000),
  panel: z.enum(['inspect', 'mix', 'suggest']),
  track: z.enum(['body', 'eye', 'face']),
  selected: z.uuid(),
  selectedExpression: z.union([z.uuid(), z.literal('')]),
});
const local = z.strictObject({
  projectId: z.uuid(),
  bodySha256: z.hash('sha256'),
  cursor,
  draft: z.strictObject({ text: z.string().max(1600), workId: z.uuid().optional() }).optional(),
  excluded: z.record(z.uuid(), z.array(z.int().min(0).max(11)).max(12)),
});
export type MotionCursor = z.infer<typeof cursor>;
export type MotionDraft = z.infer<typeof local>['draft'];

// Each open project owns its own conditional writes. A lost or competing
// view update must never change the project's revision or storage digest.
export class MotionView {
  cursor?: MotionCursor;
  readonly excluded = new Map<string, Set<number>>();
  warning = '';
  private digest?: string;
  private readable = true;
  private saved?: string;
  private latest?: string;
  private writes = Promise.resolve();
  private readonly path: string;
  private readonly projectId: string;
  private readonly bodySha256: string;

  constructor(
    private archive: Archive | undefined,
    project: Project,
  ) {
    this.projectId = project.id;
    this.bodySha256 = project.bodySha256;
    this.path = 'motion/view/' + project.id + '.json';
  }

  attach(archive: Archive | undefined) {
    this.archive = archive;
  }

  // The view is a separate conditional write. A shelf reopen can see a
  // new note or selection without any change to the motion revision.
  async reopen(project: Project) {
    if (!this.archive) return;
    if (project.id !== this.projectId || project.bodySha256 !== this.bodySha256)
      throw new Error('动作工程或身体已改变，请核对原件。');
    const pending = this.writes;
    await pending;
    const view = new MotionView(this.archive, project);
    const draft = await view.restore(project);
    if (pending !== this.writes) throw new Error('编辑位置已改变，请重新打开。');
    if (!view.readable) {
      this.readable = false;
      this.warning = view.warning;
      return;
    }
    if (view.digest === this.digest && !this.warning) return;
    return { view, draft };
  }

  get unsaved() {
    return this.latest !== undefined && this.latest !== this.saved;
  }

  async restore(project: Project): Promise<MotionDraft> {
    if (!this.archive) return;
    try {
      if (!(await this.archive.list(this.path)).some((a) => a.relativePath === this.path)) return;
      const { bytes, digest } = await this.archive.read(this.path);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const data = local.parse(JSON.parse(text));
      if (data.projectId !== this.projectId || data.bodySha256 !== this.bodySha256)
        throw new Error('编辑位置与当前工程不符。');
      this.digest = digest;
      this.saved = text;
      this.cursor = data.cursor;
      for (const c of project.candidates) {
        const skip = data.excluded[c.id]?.filter((i) => i < c.changes.length);
        if (skip?.length) this.excluded.set(c.id, new Set(skip));
      }
      for (const d of project.decisions) {
        const skip = data.excluded[d.candidate.id];
        if (!skip?.length) continue;
        const rest = remaining(d).filter((i) => skip.includes(i));
        if (rest.length) this.excluded.set(d.candidate.id, new Set(rest));
      }
      // Only the exact submitted draft may be cleared by its result.
      if (data.draft?.workId && hasSuggestion(project, data.draft.workId)) return;
      return data.draft;
    } catch {
      this.readable = false;
      this.warning = '无法读取本机编辑位置和草稿，本次不会覆盖它们。动作仍可正常保存。';
    }
  }

  save(draft: MotionDraft) {
    if (!this.cursor) return this.writes;
    const text = JSON.stringify({
      projectId: this.projectId,
      bodySha256: this.bodySha256,
      cursor: this.cursor,
      draft: draft && { text: draft.text, workId: draft.workId },
      excluded: Object.fromEntries(
        [...this.excluded].filter(([, s]) => s.size).map(([id, s]) => [id, [...s]]),
      ),
    });
    this.latest = text;
    if (!this.readable || !this.archive) return this.writes;
    const target = this.archive;
    this.writes = this.writes.then(async () => {
      if (text !== this.latest || text === this.saved || this.archive !== target) return;
      try {
        this.digest = await target.write(this.path, new TextEncoder().encode(text), this.digest);
        this.saved = text;
        this.warning = '';
      } catch {
        this.warning = '编辑位置和草稿未保存。请检查本机存储，或从工程列表重新打开。';
      }
    });
    return this.writes;
  }
}
