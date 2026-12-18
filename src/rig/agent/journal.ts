import {
  MemoryStorage,
  type CommitResult,
  type Seq,
  type Storage,
  type StorageWrite,
} from '@earendil-works/pi-durable';
import type { Context } from '@earendil-works/chord/context';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { z } from 'zod';
import { Archive, encode } from '../../storage';

type Assets = NimiAppScope['client']['storage']['assets'];
type Batch = readonly StorageWrite[];

// The editable tail is small. Once full, seal it under its digest before
// replacing head.json. A crash between the two leaves the old head valid.
const pageSize = 64 * 1024;
const id = z.int().positive();
const owned = z.object({ id, conversationId: id });
const base = z.object({ kind: z.literal('base'), version: z.int(), value: z.object({}) });
const delta = z.object({ kind: z.literal('delta'), version: z.int(), ops: z.array(z.unknown()) });
const record = z.discriminatedUnion('type', [
  z.object({ type: z.literal('conversation'), value: z.object({ id }) }),
  z.object({ type: z.literal('entry'), value: owned.extend({ kind: z.string() }) }),
  z.object({
    type: z.literal('submission'),
    value: owned.extend({ status: z.enum(['queued', 'placed', 'done', 'unanswered']) }),
  }),
  z.object({
    type: z.literal('task'),
    value: owned.extend({
      kind: z.string(),
      state: z.object({
        status: z.enum(['pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal']),
      }),
    }),
  }),
  z.object({
    type: z.literal('document.create'),
    record: z.object({ id, kind: z.string(), scope: z.object({ kind: z.string() }) }),
    content: base,
  }),
  z.object({ type: z.literal('document.change'), id, content: z.union([base, delta]) }),
  z.object({ type: z.literal('document.retire'), id }),
]);
const page = z.strictObject({
  runId: z.uuid(),
  writer: z.uuid(),
  first: id,
  previous: z.hash('sha256').optional(),
  // Prepared writes contain resolved copies. Keep their complete payloads;
  // pi-durable checks global ID ownership and document transitions on replay.
  batches: z.array(z.array(z.custom<StorageWrite>((v) => record.safeParse(v).success)).min(1)).min(1),
});
type Page = Omit<z.infer<typeof page>, 'batches'> & { batches: readonly Batch[] };

class Journal extends MemoryStorage {
  private readonly archive: Archive;
  private readonly dir: string;
  // Distinguish a lost acknowledgement from an identical edit by another writer.
  private readonly writer = crypto.randomUUID();
  private head?: { data: Page; bytes: Uint8Array<ArrayBuffer>; digest: string };

  constructor(
    assets: Assets,
    private runId: string,
    private release: () => Promise<void>,
  ) {
    super();
    this.archive = new Archive(assets);
    this.dir = 'rig/production/' + runId + '/journal/';
  }

  async restore(mustExist: boolean) {
    const path = this.dir + 'head.json';
    const saved = (await this.archive.list(path)).find((a) => a.relativePath === path);
    if (!saved) {
      if (mustExist) throw new Error('未找到这次制作的记录，无法继续。');
      return;
    }
    const pages: Page[] = [];
    let expected = saved.sha256;
    let key = path;
    try {
      for (;;) {
        const { bytes, digest } = await this.archive.read(key);
        const data = page.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        const newer = pages.at(-1);
        if (
          digest !== expected ||
          data.runId !== this.runId ||
          (newer && data.first + data.batches.length !== newer.first)
        )
          throw new Error('记录顺序或内容不符');
        if (!newer) this.head = { data, bytes, digest };
        pages.push(data);
        if (!data.previous) break;
        expected = 'sha256:' + data.previous;
        key = this.dir + data.previous + '.json';
      }
      let seq = 1;
      for (const p of pages.reverse()) {
        if (p.first !== seq) throw new Error('记录不完整');
        for (const batch of p.batches) this.prepareCommit(batch, seq++ as Seq).apply();
      }
    } catch (cause) {
      throw new Error('未能完整读取这次制作的记录，无法继续。', { cause });
    }
  }

  private async append(seq: Seq, writes: Batch) {
    const prior = this.head;
    const seal = prior && prior.bytes.length >= pageSize;
    const data: Page = {
      runId: this.runId,
      writer: this.writer,
      first: !prior || seal ? seq : prior.data.first,
      previous: seal ? prior.digest.slice(7) : prior?.data.previous,
      batches: !prior || seal ? [writes] : [...prior.data.batches, writes],
    };
    const bytes = encode(data);
    if (bytes.length > 64 * 1024 * 1024) throw new Error('单步制作记录超过 64 MiB。');
    if (seal)
      await this.archive.write(this.dir + data.previous + '.json', prior.bytes, undefined, prior.digest);
    const digest = await this.archive.write(this.dir + 'head.json', bytes, prior?.digest);
    this.head = { data, bytes, digest };
  }

  override async commit(
    batches: readonly Batch[],
    receive: (index: number, seq: Seq) => void,
    _context: Context,
  ): Promise<CommitResult> {
    const stored: Seq[] = [];
    try {
      for (const writes of batches) {
        let prepared;
        try {
          prepared = this.prepareCommit(writes);
        } catch (refused) {
          return { kind: 'refused', stored: stored.length, refused };
        }
        try {
          await this.append(prepared.seq, prepared.writes);
        } catch (cause) {
          throw new Error('第 ' + prepared.seq + ' 步制作记录未确认保存，请重新打开核对。', { cause });
        }
        stored.push(prepared.apply());
      }
      return { kind: 'stored', stored: stored.length };
    } finally {
      stored.forEach((seq, index) => receive(index, seq));
    }
  }

  override async close(context: Context) {
    await super.close(context);
    await this.release();
  }
}

export async function openJournal(assets: Assets, runId: string, mustExist = false): Promise<Storage> {
  z.uuid().parse(runId);
  // Web Locks cover windows and workers of this Studio origin. Asset CAS
  // separately rejects a competing write from a different process or origin.
  return new Promise<Storage>((resolve, reject) => {
    const held = navigator.locks.request(
      'nimi2d.production.' + runId,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) throw new Error('这次制作正在另一个窗口中打开。');
        let release!: () => void;
        const done = new Promise<void>((finish) => {
          release = finish;
        });
        const journal = new Journal(assets, runId, async () => {
          release();
          await held;
        });
        await journal.restore(mustExist);
        resolve(journal);
        await done;
      },
    );
    void held.catch(reject);
  });
}
