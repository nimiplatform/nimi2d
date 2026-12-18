import { test } from 'node:test';
import assert from 'node:assert/strict';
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
import { createDirector, describeDirector } from '../../src/rig/agent/model';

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

// The real SDK owns request and projection checks. Only the transport is offline.
function fixture(reply: (step: number, signal: AbortSignal) => unknown[]) {
  const uploads: string[] = [];
  const requests: Step[] = [];
  const actions: string[] = [];
  const use = {
    supportsSync: true,
    supportsSingleCall: true,
    supportsToolResultRoundTrip: true,
    supportedToolSpecKinds: ['function'],
    supportedToolChoiceModes: ['auto', 'required'],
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
          detail: { oneofKind: 'text', text: { toolUse: use } },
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
        assert.equal(spec.type, 'text-generate');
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
    );
  }
  return { scope, adapter, config, use, controller, uploads, requests, actions };
}

test('durable tool loop sends real PNG bytes as owned references, preserves ordered replay and replaces only old previews', async () => {
  const f = fixture((step) => [continuity, call('call_0', step * 10)]);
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
});

const context = {
  tools: [preview],
  messages: [{ role: 'user' as const, content: [original], timestamp: 0 }],
};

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
