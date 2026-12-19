import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
} from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import type { ImageContent, Message } from '@earendil-works/pi-ai';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import {
  createNimiLocalAppAIConsumptionClient,
  type NimiLocalAppScenarioExecuteSpec,
} from '@nimiplatform/sdk/app';
import { createDirector, describeDirector, type DirectorObservation } from '../../src/rig/agent/model';

const original: ImageContent = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWNoAgIABRkCCRR+4mwAAAAASUVORK5CYII=',
};
const outline: ImageContent = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAFUlEQVR4AWP8BQQMUMDEgASYGJAAAI8wA+5QWsdlAAAAAElFTkSuQmCC',
};
const mask: ImageContent = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};
const preview = {
  name: 'pose',
  description: 'Look at one pose',
  parameters: obj({ time: int({ minimum: 0 }) }),
};
const call = (id: string, time: unknown) => ({
  type: 'tool-call',
  toolCall: { id, name: 'pose', arguments: { time } },
});
const continuity = { type: 'reasoning-continuity', carrier: { kind: 'opaque', version: 1, payload: [2, 1] } };
type Step = Extract<NimiLocalAppScenarioExecuteSpec, { type: 'text-generate' }>;
type Open = (events: Record<string, unknown>[]) => Promise<{
  events: AsyncIterable<unknown>;
  cancel: () => Promise<void>;
}>;
const respond: Open = async (events) => ({
  events: (async function* () {
    yield* events;
  })(),
  cancel: async () => {},
});

// The real SDK owns request and projection checks. Only the transport is offline.
function fixture(reply: (step: number, signal: AbortSignal) => unknown[], stream?: Open) {
  const uploads: string[] = [];
  const requests: Step[] = [];
  const actions: string[] = [];
  const modes: string[] = [];
  const observations: DirectorObservation[] = [];
  const use = {
    supportsSync: true,
    supportsStream: !!stream,
    supportsSingleCall: true,
    supportsToolResultRoundTrip: true,
    supportedToolSpecKinds: ['function'],
    supportedToolChoiceModes: ['auto', 'required'],
  };
  const text = {
    toolUse: use,
    supportsStreaming: !!stream,
    replay: { acceptedCarriers: [{ kind: 'opaque', version: 1, executionModes: ['stream', 'sync'] }] },
  };
  const target = {
    label: '测试模型',
    target: { modelId: 'test-vision' },
    supportedFeatures: ['input.image'],
  };
  const config = {
    revision: '2',
    effectiveSelections: [
      {
        capabilityContract: 'text.generate',
        state: 'ready',
        resource: { oneofKind: 'cloud', cloud: { target } },
        capabilityProfile: {
          inputRoles: [
            {
              role: 'source',
              mediaKind: 'image',
              carrierMode: 'artifact_only',
              maxItems: 3,
              acceptedMimeTypes: ['image/png', 'image/jpeg'],
            },
          ],
          detail: { oneofKind: 'text', text },
        },
      },
    ],
  };
  const controller = new AbortController();
  const ai = createNimiLocalAppAIConsumptionClient({
    artifacts: {
      async uploadStream(mimeType, chunks) {
        const body: Uint8Array[] = [];
        for await (const chunk of chunks) body.push(chunk);
        const bytes = Buffer.concat(body);
        uploads.push(bytes.toString('base64'));
        return { artifactId: 'pic-' + uploads.length, mimeType, sizeBytes: bytes.length };
      },
    },
    scenario: {
      async execute(spec, options) {
        modes.push('execute');
        assert.equal(spec.type, 'text-generate');
        assert.equal(options?.timeoutMs, 300_000);
        assert.deepEqual(options?.selection, { slotId: 'director', expectedRevision: '2' });
        requests.push(spec);
        actions.push('submit');
        const items = reply(requests.length, options!.signal!);
        return {
          traceId: 'step-' + requests.length,
          output: {
            type: 'text-generate',
            finishReason: 'tool-calls',
            items,
            usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
          },
        };
      },
    },
    text: {
      async streamTurn({ selection, timeoutMs, ...payload }) {
        modes.push('stream');
        assert.ok(stream);
        assert.equal(timeoutMs, 300_000);
        assert.deepEqual(selection, { slotId: 'director', expectedRevision: '2' });
        requests.push({ type: 'text-generate', ...payload });
        actions.push('submit');
        const items = reply(requests.length, controller.signal);
        const traceId = 'step-' + requests.length;
        const events = items.map((item, itemIndex) => ({
          ...(item as object),
          itemIndex,
          traceId,
          sequence: String(itemIndex + 1),
        }));
        return stream([
          ...events,
          {
            type: 'completed',
            traceId,
            sequence: String(events.length + 1),
            finishReason: 'tool-calls',
            usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
          },
        ]);
      },
    },
  } as Parameters<typeof createNimiLocalAppAIConsumptionClient>[0]);
  const scope = {
    signal: controller.signal,
    client: {
      ai,
      aiConfig: {
        async get(input: unknown) {
          assert.deepEqual(input, { slotId: 'director' });
          return config;
        },
      },
    },
  } as unknown as NimiAppScope;
  async function adapter() {
    return createDirector(
      scope,
      await describeDirector(scope),
      async () => {
        actions.push('before');
      },
      async (usage) => {
        actions.push(usage ? 'receipt ' + usage.input + '/' + usage.output : 'receipt without usage');
      },
      undefined,
      (event) => observations.push(event),
    );
  }
  return { scope, adapter, config, use, text, controller, uploads, requests, actions, modes, observations };
}

test('durable tool loop sends real PNG bytes and preserves ordered replay with execute', () => loop());
test('the same durable tool loop exchanges owned images and exact signatures over streaming', () =>
  loop(respond));

async function loop(stream?: Open) {
  const f = fixture((step) => [continuity, call('call_0', step * 10)], stream);
  const { models, model } = await f.adapter();
  const registry = createRegistry();
  const tool = defineTool({
    ...preview,
    async execute({ time }) {
      f.actions.push('pose ' + time);
      return {
        output: [{ type: 'text', text: '左袖 ' + time }, ...(time === 10 ? [outline, mask, mask] : [mask])],
        control: { terminate: time === 30 },
      };
    },
  });
  registry.install(defineExtension({ name: 'poses', tools: [tool] }));
  const ctx = BACKGROUND_CONTEXT;
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      settings: {
        retry: { enabled: false },
        compaction: { enabled: false },
        toolExecution: 'sequential',
      },
    },
    ctx,
  );
  try {
    const root = await harness.root(ctx, { agent: { model, instructions: '检查左袖', maxTurns: 4 } });
    const input = await root.submit(
      { type: 'input', content: [{ type: 'text', text: '原画' }, original] },
      ctx,
    );
    const result = await input.wait(ctx);
    assert.deepEqual(
      f.actions,
      [10, 20, 30].flatMap((t) => ['before', 'submit', 'receipt 11/7', 'pose ' + t]),
    );
    assert.equal(result.status, 'done');
    assert.deepEqual(f.modes, Array(3).fill(stream ? 'stream' : 'execute'));
    assert.deepEqual(f.uploads, [original.data, outline.data, mask.data]);
    assert.deepEqual(
      f.requests.map((r) =>
        r.messages.flatMap((m) =>
          (m.parts ?? []).flatMap((p) => (p.type === 'artifact-ref' ? [p.artifactId] : [])),
        ),
      ),
      [['pic-1'], ['pic-1', 'pic-2', 'pic-3'], ['pic-1', 'pic-3']],
    );
    assert.match(f.requests[0].messages[0].text, /检查左袖/);
    assert.equal(f.requests[0].tools?.[0].name, 'pose');
    assert.equal(f.requests[0].toolChoice, 'required');
    assert.deepEqual(f.requests[1].messages.find((m) => m.role === 'assistant')?.turnItems, [
      { type: 'output', output: continuity },
      { type: 'output', output: call('call_0', 10) },
      {
        type: 'tool-result',
        toolResult: { toolCallId: 'call_0', toolName: 'pose', result: { text: '左袖 10' }, isError: false },
      },
    ]);
    const sent = JSON.stringify(f.requests[2]);
    assert.doesNotMatch(sent, /左袖 10/);
    assert.match(sent, /左袖 20/);
    assert.ok(!sent.includes(original.data));
  } finally {
    await harness.close(ctx);
  }
}

const context = {
  tools: [preview],
  messages: [{ role: 'user' as const, content: [original], timestamp: 0 }],
};

test('a reasoning-capable production step leaves room for the final tool on both transports', async () => {
  for (const stream of [undefined, respond]) {
    for (const efforts of [[], ['low'], ['high'], ['xhigh']]) {
      const f = fixture(() => [call('one', 10)], stream);
      Object.assign(f.text, { reasoning: { efforts } });
      const { models } = await f.adapter();
      const result = await models.completeSimple(models.getModels()[0], context);
      assert.equal(result.stopReason, 'toolUse');
      assert.equal(f.requests[0].maxTokens, efforts.length && efforts[0] !== 'low' ? 32768 : 16384);
    }
  }
});

test('a verified empty length finish is distinct from an interrupted stream', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture(
      () => [],
      async () =>
        respond([
          {
            type: 'failed',
            reasonCode: 'ai-text-output-incomplete',
            actionHint: 'review_text_output_budget',
            traceId: 'step-1',
            sequence: '1',
            ...(uncertain
              ? { interruption: { cause: 'unspecified', resubmitDisposition: 'outcome-uncertain' } }
              : {}),
          },
        ]),
    );
    const { models } = await f.adapter();
    const result = await models.completeSimple(models.getModels()[0], context);
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage!, uncertain ? /未收到完整/ : /用完.*输出额度/);
    assert.deepEqual(f.actions, ['before', 'submit', ...(uncertain ? [] : ['receipt without usage'])]);
  }
});

test('mode is chosen before each request using public stream, tool and replay capability', async () => {
  for (const disabled of ['stream', 'tool'] as const) {
    const f = fixture(() => [call('one', 10)], respond);
    if (disabled === 'tool') f.use.supportsStream = false;
    else f.text.supportsStreaming = false;
    const { models } = await f.adapter();
    assert.equal((await models.completeSimple(models.getModels()[0], context)).stopReason, 'toolUse');
    assert.deepEqual(f.modes, ['execute']);
    f.use.supportsSync = false;
    await assert.rejects(f.adapter(), /工具/);
  }
  for (const supported of [true, false]) {
    const f = fixture(() => [continuity, call('one', 10)], respond);
    f.use.supportsSync = supported;
    f.text.replay.acceptedCarriers[0].executionModes = ['sync'];
    const { models } = await f.adapter();
    const model = models.getModels()[0];
    const first = await models.completeSimple(model, context);
    assert.equal(first.stopReason, 'toolUse');
    const result = await models.completeSimple(model, {
      ...context,
      messages: [
        ...context.messages,
        first,
        {
          role: 'toolResult',
          toolCallId: 'one',
          toolName: 'pose',
          content: [outline],
          isError: false,
          timestamp: 1,
        },
      ],
    });
    assert.equal(result.stopReason, supported ? 'toolUse' : 'error');
    assert.deepEqual(f.modes, supported ? ['stream', 'execute'] : ['stream']);
    if (!supported) assert.match(result.errorMessage!, /签名/);
  }
});

test('tool arguments stay private until a single terminal and a clean end, with one usage receipt', async () => {
  const terminal = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = fixture(
    () => [{ type: 'delta', text: '一' }, { type: 'delta', text: '步' }, continuity, call('one', 40)],
    async (events) => ({
      events: (async function* () {
        yield events[0];
        for (const event of events.slice(1)) {
          if (event.itemIndex !== undefined) event.itemIndex = Number(event.itemIndex) - 1;
          yield event;
        }
        terminal.resolve();
        await release.promise;
      })(),
      cancel: async () => {},
    }),
  );
  const { models } = await f.adapter();
  const pending = models.completeSimple(models.getModels()[0], context);
  await terminal.promise;
  assert.deepEqual(f.actions, ['before', 'submit']);
  assert.deepEqual(
    f.observations.map((o) => o.phase),
    ['started', 'first'],
  );
  release.resolve();
  const result = await pending;
  assert.equal(result.stopReason, 'toolUse');
  assert.equal(result.responseId, 'step-1');
  assert.equal(result.usage.totalTokens, 18);
  assert.deepEqual(result.content, [
    { type: 'text', text: '一步' },
    { type: 'thinking', thinking: '', redacted: true, thinkingSignature: JSON.stringify(continuity.carrier) },
    { type: 'toolCall', name: 'pose', id: 'one', arguments: { time: 40 } },
  ]);
  assert.deepEqual(f.actions, ['before', 'submit', 'receipt 11/7']);
  assert.deepEqual(
    f.observations.map(({ elapsedMs, ...o }) => {
      assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
      return o;
    }),
    [
      { mode: 'stream', phase: 'started' },
      { mode: 'stream', phase: 'first' },
      { mode: 'stream', phase: 'completed', traceId: 'step-1' },
    ],
  );
});

test('broken streams never issue a proposal or switch route; a real terminal still counts once', async () => {
  for (const fault of ['cut', 'sequence', 'trace', 'duplicate', 'late', 'close', 'schema', 'multiple']) {
    const f = fixture(
      () =>
        fault === 'multiple' ? [call('a', 10), call('b', 20)] : [call('a', fault === 'schema' ? -1 : 10)],
      async (events) => {
        if (fault === 'cut') events.pop();
        if (fault === 'sequence') events[1].sequence = '3';
        if (fault === 'trace') events[1].traceId = 'another';
        if (fault === 'duplicate') events.push({ ...events[1], sequence: '3' });
        if (fault === 'late') events.push({ ...events[0], itemIndex: 1, sequence: '3' });
        const response = await respond(events);
        if (fault === 'close')
          response.cancel = async () => {
            throw Error('private');
          };
        return response;
      },
    );
    const { models } = await f.adapter();
    const result = await models.completeSimple(models.getModels()[0], context);
    assert.equal(result.stopReason, 'error', fault);
    assert.deepEqual(result.content, []);
    assert.doesNotMatch(result.errorMessage!, /private/);
    assert.deepEqual(f.modes, ['stream']);
    const known = !['cut', 'sequence', 'trace'].includes(fault);
    assert.deepEqual(f.actions, ['before', 'submit', ...(known ? ['receipt 11/7'] : [])], fault);
  }
});

test('a rejected stream and an uncertain interruption preserve different production receipts', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture(
      () => [],
      async () =>
        respond([
          {
            type: 'failed',
            reasonCode: 'ai-input-invalid',
            actionHint: '',
            traceId: 'step-1',
            sequence: '1',
            ...(uncertain
              ? { interruption: { cause: 'unspecified', resubmitDisposition: 'outcome-uncertain' } }
              : {}),
          },
        ]),
    );
    const { models } = await f.adapter();
    const result = await models.completeSimple(models.getModels()[0], context);
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage!, uncertain ? /可能计费/ : /输入校验/);
    assert.deepEqual(f.actions, ['before', 'submit', ...(uncertain ? [] : ['receipt without usage'])]);
    assert.deepEqual(f.modes, ['stream']);
    assert.deepEqual(
      f.observations.map((o) => o.phase),
      ['started', 'failed'],
    );
  }
});

test('stopping during open, stopping after a proposal and the absolute SDK deadline retire a late stream once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stop of ['open', 'partial', 'timeout']) {
    const began = Promise.withResolvers<void>();
    const opened = Promise.withResolvers<void>();
    const partial = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let closed = 0;
    const f = fixture(
      () => [call('pending', 30)],
      async (events) => {
        began.resolve();
        await opened.promise;
        return {
          events: (async function* () {
            yield events[0];
            partial.resolve();
            await release.promise;
            yield events[1];
          })(),
          cancel: async () => {
            closed++;
          },
        };
      },
    );
    const { models } = await f.adapter();
    const pending = models.completeSimple(models.getModels()[0], context);
    await began.promise;
    if (stop !== 'open') {
      t.mock.timers.tick(160_000);
      opened.resolve();
      await partial.promise;
    }
    if (stop === 'timeout') t.mock.timers.tick(140_000);
    else f.controller.abort();
    const result = await pending;
    assert.equal(result.stopReason, stop === 'timeout' ? 'error' : 'aborted');
    if (stop === 'timeout') assert.match(result.errorMessage!, /超时/);
    opened.resolve();
    release.resolve();
    await flush();
    assert.equal(closed, 1);
    assert.deepEqual(f.modes, ['stream']);
    assert.deepEqual(f.actions, ['before', 'submit']);
    assert.deepEqual(result.content, []);
    assert.equal(f.observations.at(-1)?.phase, stop === 'timeout' ? 'failed' : 'aborted');
  }
});

test('multi-tool turns avoid a forced union but still require exactly one valid action', async () => {
  const both = { ...context, tools: [preview, { ...preview, name: 'inspect' }] };
  const first = call('chosen', 100);
  for (const reply of [
    [first],
    [call('invalid', -1)],
    [first, call('second', 120)],
    [{ type: 'text', text: 'looks good' }],
  ]) {
    const f = fixture(() => reply);
    const { models } = await f.adapter();
    const result = await models.completeSimple(models.getModels()[0], both);
    assert.equal(f.requests[0].toolChoice, 'auto');
    assert.deepEqual(
      f.requests[0].tools?.map((t) => t.name),
      ['pose', 'inspect'],
    );
    if (reply[0] === first && reply.length === 1) assert.equal(result.stopReason, 'toolUse');
    else {
      assert.equal(result.stopReason, 'error');
      assert.deepEqual(result.content, []);
    }
  }
  const onlyRequired = fixture(() => [first]);
  onlyRequired.use.supportedToolChoiceModes = ['required'];
  const { models } = await onlyRequired.adapter();
  assert.equal((await models.completeSimple(models.getModels()[0], both)).stopReason, 'toolUse');
  assert.equal(onlyRequired.requests[0].toolChoice, 'required');
});

test('a compacted brush trial keeps its measured effect apart from a committed change', async () => {
  const f = fixture((step) => [call('pose-' + step, 650)]);
  const { models } = await f.adapter();
  const messages: Message[] = [...context.messages];
  for (const [i, data] of [
    {
      take: 2,
      layer: 'p4',
      applied: false,
      previewId: 46732,
      rest: { pixels: 0 },
      motionChanges: { pixels: 80, bounds: [1, 2, 8, 10] },
    },
    { take: 3, layer: 'p4', applied: true },
    { take: 3, focus: 'face' },
    undefined,
  ].entries()) {
    const reply = await models.completeSimple(models.getModels()[0], { ...context, messages });
    assert.equal(reply.stopReason, 'toolUse', reply.errorMessage);
    if (data)
      messages.push(reply, {
        role: 'toolResult',
        toolCallId: 'pose-' + (i + 1),
        toolName: 'pose',
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(data) }],
        timestamp: i + 1,
      });
  }
  const records = f.requests[3].messages.find((m) => m.text?.includes('此前的制作记录'))!.text;
  assert.doesNotMatch(records, /46732|previewId/);
  const [trial, saved] = records
    .split('\n')
    .slice(1)
    .map((t) => JSON.parse(t));
  assert.equal(trial.applied, false);
  assert.equal(trial.layer, 'p4');
  assert.equal(trial.restPixels, 0);
  assert.equal(trial.motionPixels, 80);
  assert.deepEqual(trial.motionBounds, [1, 2, 8, 10]);
  assert.equal(saved.applied, true);
  assert.equal(saved.take, 3);
  assert.equal(saved.layer, 'p4');
});

test('later local edits keep the last completed review without reviving earlier work or refused instructions', async () => {
  const f = fixture((step) => [call('current-' + step, 775)]);
  const { models } = await f.adapter();
  const messages: Message[] = [...context.messages];
  const model = models.getModels()[0];
  const reply = await models.completeSimple(model, { ...context, messages });
  const review = (id: string, summary: string, failed = false) => {
    messages.push(
      {
        ...reply,
        content: [{ type: 'toolCall', id, name: 'finish_take', arguments: { verdict: 'review', summary } }],
      },
      {
        role: 'toolResult',
        toolCallId: id,
        toolName: 'finish_take',
        isError: failed,
        timestamp: 1,
        content: [
          {
            type: 'text',
            text: JSON.stringify(failed ? { message: 'check_face required' } : { status: 'review', take: 3 }),
          },
        ],
      },
    );
  };
  review('old', '已经修好的帽子');
  review('confirmed', '袖口松开时露出白边，请检查发丝与手腕。');
  review('refused', '未获确认的修改', true);
  messages.push({ role: 'user', content: '继续检查', timestamp: 2 }, reply, {
    role: 'toolResult',
    toolName: 'pose',
    toolCallId: 'current-1',
    isError: false,
    timestamp: 3,
    content: [{ type: 'text', text: '核对右袖' }, mask],
  });
  const next = await models.completeSimple(model, { ...context, messages });
  assert.equal(next.stopReason, 'toolUse', next.errorMessage);
  const sent = JSON.stringify(f.requests.at(-1)!.messages);
  assert.match(sent, /袖口松开时露出白边，请检查发丝与手腕/);
  assert.doesNotMatch(sent, /已经修好的帽子|未获确认的修改|confirmed|refused/);
  assert.match(sent, /核对右袖/);
});

test('a new inspection sends the source and latest sheet without replaying the initial motion sheet', async () => {
  const f = fixture(() => [call('step', 650)]);
  const { models } = await f.adapter();
  const messages: Message[] = [{ role: 'user', content: [original, outline], timestamp: 0 }];
  const first = await models.completeSimple(models.getModels()[0], { ...context, messages });
  assert.equal(first.stopReason, 'toolUse');
  messages.push(first, {
    role: 'toolResult',
    toolCallId: 'step',
    toolName: 'pose',
    isError: false,
    content: [{ type: 'text', text: '新选区' }, mask],
    timestamp: 1,
  });
  const second = await models.completeSimple(models.getModels()[0], { ...context, messages });
  assert.equal(second.stopReason, 'toolUse');
  assert.deepEqual(f.uploads, [original.data, outline.data, mask.data]);
  const sent = JSON.stringify(f.requests[1]);
  assert.match(sent, /pic-1/);
  assert.match(sent, /pic-3/);
  assert.doesNotMatch(sent, /pic-2/);
});

test('known input rejection and an uncertain timeout leave different receipts, no upstream content', async () => {
  for (const code of ['AI_INPUT_INVALID', 'OPERATION_TIMEOUT']) {
    const f = fixture(() => {
      throw Object.assign(new Error('REDACT-ME'), {
        reasonCode: code,
        diagnostic: {
          layer: 'upstream_or_engine',
          upstreamStatus: 400,
          upstreamMessage: 'REDACT-ME function declaration too complex',
        },
      });
    });
    const { models } = await f.adapter();
    const reply = await models.completeSimple(models.getModels()[0], context);
    assert.match(reply.errorMessage!, code === 'AI_INPUT_INVALID' ? /工具参数过于复杂/ : /超时/);
    assert.doesNotMatch(reply.errorMessage!, /REDACT-ME/);
    assert.deepEqual(
      f.actions,
      code === 'AI_INPUT_INVALID' ? ['before', 'submit', 'receipt without usage'] : ['before', 'submit'],
    );
  }
});

test('only the newest tool pair is replayed, with its exact ID even when that tool is no longer available', async () => {
  const sequence = ['draw', 'adjust', 'inspect', 'finish'];
  const f = fixture((step) => [
    { ...continuity, carrier: { ...continuity.carrier, payload: [step] } },
    {
      type: 'tool-call',
      toolCall: { id: 'id-' + step, name: sequence[step - 1], arguments: { reason: '动作' + step } },
    },
  ]);
  let enabled = sequence[0];
  const { models } = createDirector(
    f.scope,
    await describeDirector(f.scope),
    async () => {},
    async () => {},
    (name) => name === enabled,
  );
  const tools = sequence.map((name) => ({
    name,
    description: name,
    parameters: {
      type: 'object',
      required: ['reason'],
      properties: { reason: { type: 'string' } },
    },
  }));
  const messages: Message[] = [
    { role: 'user', content: [{ type: 'text', text: '保留左袖' }, original], timestamp: 0 },
  ];
  const inventory = JSON.stringify({
    take: 1,
    fitted: true,
    parts: [
      ['p8', '袖子', 'sleeve', 0, 1, 2, 3],
      ...Array(100).fill(['p9', '领子', 'old-layer', 1, 2, 3, 4]),
    ],
  });
  for (let i = 0; i < sequence.length; i++) {
    enabled = sequence[i];
    const result = await models.completeSimple(models.getModels()[0], {
      systemPrompt: '原画制作',
      tools,
      messages,
    });
    assert.equal(result.stopReason, 'toolUse', result.errorMessage);
    assert.deepEqual(
      f.requests[i].tools?.map((t) => t.name),
      [enabled],
    );
    assert.equal(
      f.requests[i].messages[0].text.split('\n').at(-1),
      'Use only a tool available for this step: ' + enabled + '.',
    );
    const text = [inventory, JSON.stringify({ message: '袖口超出画布' }), '已检查最新动作'][i];
    if (text)
      messages.push(result, {
        role: 'toolResult',
        toolName: enabled,
        toolCallId: 'id-' + (i + 1),
        isError: i === 1,
        content: [{ type: 'text', text }, ...(i === 0 ? [outline, mask] : [])],
        details: { localPath: 'unshared' },
        timestamp: i + 1,
      });
  }
  assert.match(JSON.stringify(f.requests[1]), /old-layer/);
  const correcting = JSON.stringify(f.requests[2]);
  assert.match(correcting, /p8/);
  assert.match(correcting, /袖子/);
  assert.doesNotMatch(correcting, /unshared|old-layer|sleeve/);
  const sent = JSON.stringify(f.requests[3]);
  assert.doesNotMatch(sent, /old-layer|unshared|id-1|id-2/);
  for (const value of [
    '保留左袖',
    '动作1',
    '动作2',
    '袖口超出画布',
    '已检查最新动作',
    'pic-1',
    'pic-2',
    'pic-3',
  ])
    assert.ok(sent.includes(value), value);
  const pair = f.requests[3].messages.flatMap((m) => m.turnItems ?? []);
  assert.deepEqual(pair, [
    { type: 'output', output: { ...continuity, carrier: { ...continuity.carrier, payload: [3] } } },
    {
      type: 'output',
      output: {
        type: 'tool-call',
        toolCall: { id: 'id-3', name: 'inspect', arguments: { reason: '动作3' } },
      },
    },
    {
      type: 'tool-result',
      toolResult: {
        toolCallId: 'id-3',
        toolName: 'inspect',
        result: { text: '已检查最新动作' },
        isError: false,
      },
    },
  ]);
});

test('no parallel or invalid proposal reaches the tool runner, even when the SDK forwards schema-invalid input', async () => {
  for (const items of [[call('a', 1), call('b', 2)], [call('a', '1')], [call('a', -1)]]) {
    const f = fixture(() => items);
    const { models } = await f.adapter();
    const result = await models.completeSimple(models.getModels()[0], context);
    assert.equal(result.stopReason, 'error');
    assert.deepEqual(result.content, []);
    assert.match(result.errorMessage!, items.length > 1 ? /多个操作/ : /工具或参数/);
    assert.equal(result.usage.totalTokens, 18);
    assert.deepEqual(f.actions, ['before', 'submit', 'receipt 11/7']);
  }
});

test('model swap, unsupported vision and a budget refusal stop before inference', async () => {
  const f = fixture(() => []);
  const choice = await describeDirector(f.scope);
  assert.equal(choice.provider, '云端 · 测试模型');
  const { models } = createDirector(
    f.scope,
    choice,
    async () => {
      throw new Error('已达到用量上限');
    },
    async () => {},
  );
  const noImage = await models.completeSimple(models.getModels()[0], {
    tools: [preview],
    messages: [{ role: 'user', content: '请看图', timestamp: 0 }],
  });
  assert.match(noImage.errorMessage!, /没有收到.*图片/);
  const run = () => models.completeSimple(models.getModels()[0], context);
  assert.match((await run()).errorMessage!, /上限/);
  f.config.revision = '3';
  assert.match((await run()).errorMessage!, /变更/);
  f.use.supportsToolResultRoundTrip = false;
  await assert.rejects(describeDirector(f.scope), /工具/);
  f.config.effectiveSelections[0].resource.cloud.target.supportedFeatures = [];
  await assert.rejects(describeDirector(f.scope), /多张/);
  assert.equal(f.requests.length, 0);
});

test('local vision uses the configured reference binding and pins its own revision, even if the slot revision stays fixed', async () => {
  const f = fixture(() => []);
  const selection = f.config.effectiveSelections[0];
  selection.capabilityProfile.inputRoles[0].role = 'reference';
  Object.assign(selection, {
    resource: {
      oneofKind: 'local',
      local: { label: '本地模型', loadoutRef: 'load', configuredFeatures: ['input.image'] },
    },
    localLoadoutRevision: 'load-3',
  });
  f.use.supportedToolChoiceModes = ['auto'];
  const choice = await describeDirector(f.scope);
  assert.deepEqual(choice.selection, {
    slotId: 'director',
    expectedRevision: '2',
    expectedLocalLoadoutRef: 'load',
    expectedLocalLoadoutRevision: 'load-3',
  });
  assert.equal(choice.toolChoice, 'auto');
  const { models } = await f.adapter();
  Object.assign(selection, { localLoadoutRevision: 'load-4' });
  const result = await models.completeSimple(models.getModels()[0], context);
  assert.match(result.errorMessage!, /变更/);
  assert.deepEqual(f.actions, []);
});

test('a second model request cannot pass the budget gate in flight, and an unrecorded receipt cannot mutate the project', async () => {
  const f = fixture(() => [call('once', 1)]);
  let signalReady!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    signalReady = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { models } = createDirector(
    f.scope,
    await describeDirector(f.scope),
    async () => {
      signalReady();
      await gate;
    },
    async () => {
      throw new Error('未能保存用量');
    },
  );
  const run = () => models.completeSimple(models.getModels()[0], context);
  const first = run();
  await started;
  assert.match((await run()).errorMessage!, /仍在进行/);
  release();
  const result = await first;
  assert.equal(result.stopReason, 'error');
  assert.deepEqual(result.content, []);
  assert.equal(result.usage.totalTokens, 18);
  assert.match(result.errorMessage!, /保存用量/);
  assert.equal(f.requests.length, 1);
});

test('aborts and lost receipts never issue a second request or return a proposal', async () => {
  for (const abort of [true, false]) {
    let observedAbort = false;
    const f = fixture((_step, signal) => {
      if (abort) {
        f.controller.abort();
        observedAbort = signal.aborted;
      }
      throw new Error('private transport data');
    });
    const { models } = await f.adapter();
    const result = await models.completeSimple(models.getModels()[0], context);
    assert.equal(observedAbort, abort);
    assert.equal(result.stopReason, abort ? 'aborted' : 'error');
    assert.deepEqual(result.content, []);
    assert.doesNotMatch(result.errorMessage!, /private/);
    assert.deepEqual(f.actions, ['before', 'submit']);
  }
});

test('a call outside the current turn is named safely without repeating the request', async () => {
  const f = fixture(() => {
    throw Object.assign(Error('private_tool'), {
      reasonCode: 'AI_TOOL_CALL_INVALID',
      diagnostic: { layer: 'wire_decode', field: 'tool_calls.undeclared' },
    });
  });
  const { models } = await f.adapter();
  const reply = await models.completeSimple(models.getModels()[0], context);
  assert.match(reply.errorMessage!, /无法使用的操作/);
  assert.doesNotMatch(reply.errorMessage!, /private_tool|tool_calls/);
  assert.equal(f.requests.length, 1);
});

test('a rejected tool with a lost receipt stays uncertain and never publishes provider arguments', async () => {
  const f = fixture(() => {
    throw Object.assign(Error('private tool arguments'), {
      reasonCode: 'AI_TOOL_CALL_INVALID',
      interruption: { resubmitDisposition: 'outcome-uncertain' },
      diagnostic: { layer: 'wire_decode', field: 'tool_calls.undeclared' },
    });
  });
  const { models } = await f.adapter();
  const reply = await models.completeSimple(models.getModels()[0], context);
  assert.match(reply.errorMessage!, /无法使用的操作/);
  assert.match(reply.errorMessage!, /未确认/);
  assert.doesNotMatch(reply.errorMessage!, /private|tool_calls/);
  assert.deepEqual(reply.content, []);
  assert.equal(f.requests.length, 1);
});

test('a size rejection is a safe new observation, not the argument contents or a retry', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture(() => {
      throw Object.assign(Error('private tool value'), {
        reasonCode: 'AI_OUTPUT_INVALID',
        diagnostic: {
          layer: 'wire_decode',
          field: 'tool_calls.parameters.maxLength',
          upstreamMessage: 'private upstream text',
        },
        ...(uncertain ? { interruption: { resubmitDisposition: 'outcome-uncertain' } } : {}),
      });
    });
    const { models } = await f.adapter();
    const result = await models.completeSimple(models.getModels()[0], context);
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage!, /文字过长/);
    assert.doesNotMatch(result.errorMessage!, /private|tool_calls/);
    assert.equal(result.errorMessage!.includes('未确认'), uncertain);
    assert.deepEqual(f.actions, ['before', 'submit', ...(uncertain ? [] : ['receipt without usage'])]);
  }
});

test('an invalid tool call reports its stage without echoing prompts or submitting it again', async () => {
  const f = fixture(() => {
    throw Object.assign(new Error('private transport data'), {
      reasonCode: 'AI_OUTPUT_INVALID',
      diagnostic: { layer: 'wire_decode', field: 'tool_calls', upstreamMessage: 'sensitive original' },
    });
  });
  const { models } = await f.adapter();
  const result = await models.completeSimple(models.getModels()[0], context);
  assert.equal(result.stopReason, 'error');
  assert.match(result.errorMessage!, /工具调用/);
  assert.doesNotMatch(result.errorMessage!, /private|sensitive/);
  assert.deepEqual(f.actions, ['before', 'submit', 'receipt without usage']);
  assert.equal(result.content.length, 0);
});
