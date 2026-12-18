import { z } from 'zod';
import { planSchema } from './partition';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { Archive, encode } from '../../storage';
import { pack, unpack } from '../document';
import { prepare, type Active } from '../project';

const index = 'rig/production/index/';
const receiptPath = (id: string) => index + id + '.json';
const base = (id: string) => 'rig/production/' + id + '/';
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const count = z.int().nonnegative();
const receipt = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(240),
  intent: z.string().max(1600),
  created: count,
  source: digest,
  director: z.string(),
  illustrator: z.string(),
  directorRevision: z.string(),
  illustrationRevision: z.string(),
  calls: count,
  drawings: count,
  inputTokens: count,
  outputTokens: count,
  missingUsage: count.optional(),
  maxCalls: z.int().min(1),
  maxDrawings: count,
  status: z.enum(['working', 'paused', 'review', 'ready']),
  submission: count.optional(),
  waiting: z.boolean(),
  painting: z.strictObject({ task: count, request: z.uuid(), map: planSchema.optional() }).optional(),
  failedDrawing: z.enum(['png', 'svg']).optional(),
  partition: z.uuid().optional(),
  needsFace: z.boolean().optional(),
  // A successfully imported SVG remains available for local alignment or
  // a new fit, without asking the drawing model to paint it again.
  guide: z.uuid().optional(),
  candidate: z.strictObject({ number: count, digest, fitted: z.boolean() }).optional(),
  checked: count.optional(),
  steps: z.array(z.strictObject({ task: count, label: z.string().max(180), time: count })),
  result: z.string().max(1200),
});
export type Receipt = z.infer<typeof receipt>;
export type Limits = Pick<Receipt, 'maxCalls' | 'maxDrawings'>;
export type Change = (r: Receipt) => void;
export type ReviewSource = 'candidate' | { partition: string };
export const reviewLimit = { maxCalls: 6, maxDrawings: 0 };

export async function listProductions(scope: NimiAppScope) {
  const list = await new Archive(scope.client.storage.assets).list(index);
  return list.flatMap((a) => {
    const id = z.uuid().safeParse(a.relativePath.slice(index.length, -5));
    return id.success && a.relativePath === receiptPath(id.data) ? [id.data] : [];
  });
}

// One production has a private original, immutable draft revisions and a
// single compare-and-swap receipt. Only the editor can adopt a draft.
export class Production {
  halted = '';
  faceInView = false;
  repairable = false;
  unbound: string[] = [];
  inspect(work: Active) {
    this.unbound = work.page.layers
      .filter((l) => {
        const b = work.figure.structure.bindings.get(l.id);
        return b?.role === 'fixed' && !b.follow;
      })
      .map((l) => l.id);
    return work;
  }
  readonly archive: Archive;
  readonly scope: NimiAppScope;
  private digest?: string;
  private change: Change;
  current: Receipt;
  constructor(scope: NimiAppScope, current: Receipt, onChange: Change, previous?: string) {
    this.scope = scope;
    this.archive = new Archive(scope.client.storage.assets);
    this.current = receipt.parse(current);
    this.change = onChange;
    this.digest = previous;
  }
  static async start(
    scope: NimiAppScope,
    png: File,
    intent: string,
    choice: {
      director: { revision: string; provider: string };
      illustrator: { revision: string; provider: string };
    },
    limits: Limits,
    onChange: Change,
  ) {
    const id = crypto.randomUUID();
    const archive = new Archive(scope.client.storage.assets);
    const source = await archive.write(
      base(id) + 'source.png',
      new Uint8Array(await png.arrayBuffer()),
      undefined,
      undefined,
      'image/png',
    );
    const job = new Production(
      scope,
      {
        id,
        name:
          png.name
            .replace(/\.png$/i, '')
            .trim()
            .slice(0, 240) || '角色',
        intent,
        created: Date.now(),
        source,
        director: choice.director.provider,
        illustrator: choice.illustrator.provider,
        directorRevision: choice.director.revision,
        illustrationRevision: choice.illustrator.revision,
        ...limits,
        calls: 0,
        drawings: 0,
        inputTokens: 0,
        outputTokens: 0,
        waiting: false,
        status: 'working',
        steps: [],
        result: '',
      },
      onChange,
    );
    await job.update({});
    return job;
  }
  static async read(scope: NimiAppScope, id: string, onChange: Change) {
    const path = receiptPath(z.uuid().parse(id));
    const { bytes, digest } = await new Archive(scope.client.storage.assets).read(path);
    const data = receipt.parse(JSON.parse(new TextDecoder().decode(bytes)));
    if (data.id !== id) throw new Error('制作任务与存档不匹配。');
    return new Production(scope, data, onChange, digest);
  }
  // A review starts from confirmed local materials. It never replays the
  // interrupted submission or writes to the author's previous project.
  async reviewFrom(source: ReviewSource, choice: Parameters<typeof Production.start>[3], onChange: Change) {
    const r = this.current;
    const [original, take] = await Promise.all([
      this.source(),
      source === 'candidate' ? this.draft() : undefined,
    ]);
    if (source === 'candidate' && (!r.candidate?.fitted || !take))
      throw new Error('没有已贴合原画的候选可供检查。');
    const job = await Production.start(
      this.scope,
      new File([original], r.name + '.png', { type: 'image/png' }),
      r.intent,
      choice,
      reviewLimit,
      onChange,
    );
    if (source !== 'candidate') await job.update({ partition: source.partition });
    else if (take)
      await job.checkpoint({ ...take, doc: { ...take.doc, id: crypto.randomUUID() } }, true, {
        guide: r.guide,
        needsFace: r.needsFace,
      });
    return job;
  }
  async source() {
    const entry = await this.archive.read(base(this.current.id) + 'source.png');
    if (entry.digest !== this.current.source) throw new Error('原画已改变，请重新选择原件。');
    return new Blob([entry.bytes], { type: 'image/png' });
  }
  async update(patch: Partial<Receipt>) {
    this.scope.signal.throwIfAborted();
    const next = receipt.parse({ ...this.current, ...patch });
    try {
      this.digest = await this.archive.write(receiptPath(next.id), encode(next), this.digest);
    } catch {
      this.halted = '进度保存未确认，请重新打开这份制作记录核对。';
      throw new Error(this.halted);
    }
    this.current = next;
    this.change(next);
  }
  async checkpoint(work: Active, fitted: boolean, patch: Partial<Receipt> = {}) {
    const bytes = pack(work);
    let number = (this.current.candidate?.number ?? 0) + 1;
    let digest: string;
    try {
      // An interruption can leave a complete take just before the index
      // update. Never overwrite such an unconfirmed revision.
      const prefix = base(this.current.id) + 'take-';
      const saved = await this.archive.list(prefix);
      const names = new Set(saved.map((a) => a.relativePath));
      while (names.has(prefix + number + '.nrig')) number++;
      digest = await this.archive.write(
        prefix + number + '.nrig',
        bytes,
        undefined,
        undefined,
        'application/octet-stream',
      );
    } catch {
      this.halted = '候选写入未确认，请重新打开制作记录核对。';
      throw new Error(this.halted);
    }
    await this.update({ ...patch, candidate: { number, digest, fitted }, checked: undefined });
    this.inspect(work);
  }
  async draft() {
    const { id, candidate } = this.current;
    if (!candidate) return;
    const entry = await this.archive.read(base(id) + 'take-' + candidate.number + '.nrig');
    if (entry.digest !== candidate.digest) throw new Error('候选工程已改变，请保留当前作品并检查存档。');
    return this.inspect(await prepare(await unpack(entry.bytes)));
  }
}
