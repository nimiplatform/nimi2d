import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type EntryId,
  type StorageWrite,
} from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { openJournal } from '../../src/rig/agent/journal';
import { sha256 } from '../../src/glb';
import { encode } from '../../src/storage';

type Assets = NimiAppScope['client']['storage']['assets'];
function archive() {
  const run = crypto.randomUUID();
  const head = 'rig/production/' + run + '/journal/head.json';
  const files = new Map<string, { bytes: Uint8Array<ArrayBuffer>; sha256: string }>();
  const save = async (path: string, bytes: Uint8Array<ArrayBuffer>) => {
    const sha = 'sha256:' + (await sha256(bytes));
    files.set(path, { bytes: bytes.slice(), sha256: sha });
  };
  const info = (relativePath: string) => {
    const f = files.get(relativePath);
    if (!f) throw Error('missing');
    return { relativePath, sizeBytes: f.bytes.length, sha256: f.sha256, updatedAt: '2026-12-18' };
  };
  const assets = {
    async list({ prefix }: { prefix: string }) {
      return { assets: [...files.keys()].filter((k) => k.startsWith(prefix)).map(info) };
    },
    async read({ relativePath }: { relativePath: string }) {
      const asset = info(relativePath);
      const bytes = files.get(relativePath)!.bytes;
      return {
        asset,
        body: (async function* () {
          yield bytes.subarray(0, 32);
          yield bytes.subarray(32);
        })(),
      };
    },
    async write({
      relativePath,
      body,
      expectedSha256,
      overwrite,
    }: {
      relativePath: string;
      body: Uint8Array<ArrayBuffer>;
      expectedSha256?: string;
      overwrite?: boolean;
    }) {
      assert.ok(!overwrite);
      if (files.get(relativePath)?.sha256 !== expectedSha256) throw Error('concurrent write');
      await save(relativePath, body);
      return info(relativePath);
    },
  } as unknown as Assets;
  return { run, head, files, assets, save };
}

const root: StorageWrite = { type: 'conversation', value: { id: ROOT_CONVERSATION_ID } };
const event = (id: number, data = ''): StorageWrite => ({
  type: 'entry',
  value: { id: id as EntryId, conversationId: ROOT_CONVERSATION_ID, kind: 'preview', data },
});

test('no early publication; a refused batch only stores its predecessors and replay restores their IDs', async () => {
  const { assets, run } = archive();
  const opened = await openJournal(assets, run);
  await assert.rejects(openJournal(assets, run), /另一个窗口/);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = assets.write;
  const paused = async (request: Parameters<Assets['write']>[0]) => {
    entered.resolve();
    await release.promise;
    return write(request);
  };
  Object.assign(assets, { write: paused });
  const receipts: number[] = [];
  const commit = opened.commit(
    [[root], [event(25)], [event(25)], [event(26)]],
    (_, seq) => receipts.push(seq),
    ctx,
  );
  await entered.promise;
  assert.equal(receipts.length, 0);
  assert.equal(await opened.conversation(ROOT_CONVERSATION_ID, ctx), undefined);
  release.resolve();
  const result = await commit;
  assert.equal(result.kind, 'refused');
  assert.equal(result.stored, 2);
  assert.deepEqual(receipts, [1, 2]);
  await opened.close(ctx);
  const next = await openJournal(assets, run, true);
  assert.equal((await next.entry(25 as EntryId, ctx))?.commitSeq, 2);
  assert.equal(await next.entry(26 as EntryId, ctx), undefined);
  const id = await next.mintId<EntryId>();
  assert.ok(id > 25);
  await next.commit([[event(id)]], (_, seq) => receipts.push(seq), ctx);
  assert.deepEqual(receipts, [1, 2, 3]);
  await next.close(ctx);
});

test('only an exact readback repairs a lost write receipt; losing a head update leaves the sealed predecessor recoverable', async () => {
  const { assets, run, files, head } = archive();
  const write = assets.write;
  let fail = false;
  const faulty: Assets = {
    ...assets,
    write: async (request) => {
      if (fail && request.relativePath === head) throw Error('offline');
      await write(request);
      throw Error('ack lost');
    },
  };
  const journal = await openJournal(faulty, run);
  const receipts: number[] = [];
  const save = (_: number, seq: number) => receipts.push(seq);
  await journal.commit([[root, event(12, '图层'.repeat(16000))]], save, ctx);
  fail = true;
  await assert.rejects(journal.commit([[event(22)]], save, ctx), /第 2 步/);
  assert.deepEqual(receipts, [1]);
  assert.equal(await journal.entry(22 as EntryId, ctx), undefined);
  await journal.close(ctx);
  assert.equal(files.size, 2);
  const resumed = await openJournal(assets, run, true);
  assert.equal((await resumed.entry(12 as EntryId, ctx))?.entry.data, '图层'.repeat(16000));
  await resumed.commit([[event(22)]], save, ctx);
  assert.deepEqual(receipts, [1, 2]);
  await resumed.close(ctx);
  const tail = files.get(head)!;
  assert.ok(tail.bytes.length < 1024);
  const sealed = [...files.keys()].find((path) => path !== head)!;
  files.delete(sealed);
  await assert.rejects(openJournal(assets, run, true), /记录/);
});

test('a missing, corrupt or foreign journal cannot silently become a new run; competing updates never overwrite', async () => {
  const { assets, run, head, files, save } = archive();
  await assert.rejects(openJournal(assets, '../other'));
  await assert.rejects(openJournal(assets, run, true), /未找到/);
  const writer = await openJournal(assets, run);
  await writer.commit([[root]], () => {}, ctx);
  const original = files.get(head)!;
  await save(head, encode({ changed: true }));
  await assert.rejects(
    writer.commit([[event(20)]], () => assert.fail(), ctx),
    /未确认/,
  );
  await writer.close(ctx);
  const body = JSON.parse(new TextDecoder().decode(original.bytes));
  for (const broken of [
    { runId: crypto.randomUUID() },
    { first: 2 },
    { batches: [[{ type: 'entry', value: { id: 3 } }]] },
    { batches: [[{ type: 'unknown', value: { id: 3 } }]] },
  ]) {
    await save(head, encode({ ...body, ...broken }));
    await assert.rejects(openJournal(assets, run, true), /记录/);
  }
  files.set(head, original);
  original.bytes[0] ^= 1;
  await assert.rejects(openJournal(assets, run, true), /记录/);
});

test('real pi runner reopens a parked tool once, preserving a prior submission, checkpoint and model transcript', async () => {
  const { assets, run } = archive();
  const gate = defineSignal({ name: 'review', version: 1, schema: obj({ id: str() }) });
  const calls: string[] = [];
  const input = { type: 'input', requestId: 'draft-1', content: '预览衣袖' } as const;
  async function open(resume: boolean) {
    const storage = await openJournal(assets, run, resume);
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: 'studio',
        tools: [
          defineTool({
            name: 'preview',
            description: 'Preview a layer',
            parameters: obj({ id: str() }),
            replay: 'safe',
            async execute({ id }, api, context) {
              if (!api.checkpoint) {
                calls.push('prepared');
                return { kind: 'sleep', checkpoint: { id }, signals: [gate.key('review')] };
              }
              const ready = await api.readSignal(gate, 'review', context);
              assert.equal(ready?.kind, 'value');
              assert.deepEqual(api.checkpoint, { id: 'p8' });
              calls.push('resumed');
              return { output: [{ type: 'text', text: 'p8' }] };
            },
          }),
        ],
      }),
    );
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses([
      resume
        ? fauxAssistantMessage('ok')
        : fauxAssistantMessage(fauxToolCall('preview', { id: 'p8' }), { stopReason: 'toolUse' }),
    ]);
    const harness = await Harness.open(storage, { registry, models }, ctx);
    const conversation = await harness.root(ctx, {
      agent: { model: { provider: 'faux', modelId: faux.getModel().id } },
    });
    return { harness, conversation, faux };
  }
  const first = await open(false);
  const submission = await first.conversation.submit(input, ctx);
  const sleeping = async () => {
    for (let i = 0; i < 250; i++) {
      const live = await first.harness.snapshot(LiveDoc, first.conversation.id, ctx);
      const slot = live?.tools?.find((slot) => slot.status === 'sleeping');
      if (slot?.taskId !== undefined) return slot.taskId;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw Error('tool did not park');
  };
  const task = await sleeping();
  await first.harness.close(ctx);
  const { harness, conversation, faux } = await open(true);
  const resumed = await harness.submission(submission.id, ctx);
  assert.ok(resumed);
  assert.equal(await harness.signal(task, gate, 'review', { id: 'p8' }, ctx), 'delivered');
  assert.equal((await resumed.wait(ctx)).status, 'done');
  const same = await conversation.submit(input, ctx);
  assert.equal(same.id, submission.id);
  assert.equal((await same.wait(ctx)).status, 'done');
  assert.equal(faux.state.callCount, 1);
  assert.deepEqual(calls, ['prepared', 'resumed']);
  const transcript = await conversation.context(ctx);
  assert.ok(
    transcript.messages.some(
      (row) => row.role === 'toolResult' && row.toolName === 'preview' && !row.isError,
    ),
  );
  await harness.close(ctx);
});
