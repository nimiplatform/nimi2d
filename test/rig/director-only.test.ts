import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../../src/glb';
import { choices, produce } from '../../src/rig/agent/run';
import { Production } from '../../src/rig/agent/record';
import { available, productionTools } from '../../src/rig/agent/tools';
import { start } from '../../src/rig/document';
import type { Active } from '../../src/rig/project';
import { structure } from '../../src/rig/rig';
import { buildFigure } from '../../src/rig/stage';

const noop = () => {};
const file = new File(['source'], '原画.png');
const limits = { maxCalls: 6, maxDrawings: 0 };
const paid = ['separate_ink', 'draw_layers', 'paint_open_eyes', 'restore_hidden'];
const source = { width: 80, height: 80 } as HTMLCanvasElement;

function local() {
  const reads: string[] = [];
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const state = { drawing: false, vision: true, requests: 0 };
  const denied = () => {
    state.requests++;
    throw Error('unexpected AI request');
  };
  const inputRoles = [
    { role: 'reference', mediaKind: 'image', carrierMode: 'artifact_only', acceptedMimeTypes: ['image/png'] },
  ];
  const toolUse = {
    supportsSync: true,
    supportsSingleCall: true,
    supportsToolResultRoundTrip: true,
    supportedToolSpecKinds: ['function'],
    supportedToolChoiceModes: ['required'],
  };
  const assets = {
    async list({ prefix }: { prefix: string }) {
      return {
        assets: [...files.keys()]
          .filter((p) => p.startsWith(prefix))
          .map((relativePath) => ({ relativePath, updatedAt: '2026' })),
      };
    },
    async write({ relativePath, body }: { relativePath: string; body: Uint8Array<ArrayBuffer> }) {
      files.set(relativePath, body.slice());
      return { sha256: 'sha256:' + (await sha256(body)) };
    },
    async read({ relativePath }: { relativePath: string }) {
      const data = files.get(relativePath)!;
      return { body: [data], asset: { sizeBytes: data.length, sha256: 'sha256:' + (await sha256(data)) } };
    },
  };
  const scope = {
    signal: new AbortController().signal,
    client: {
      storage: { assets },
      ai: { artifacts: { uploadStream: denied }, scenarioJobs: { submit: denied, lookupSubmission: denied } },
      aiConfig: {
        async get({ slotId }: { slotId: string }) {
          reads.push(slotId);
          const text = slotId === 'director';
          if (!text && slotId !== 'illustrate') throw new Error(slotId);
          const selection = {
            capabilityContract: text ? 'text.generate' : 'image.generate',
            state: 'ready',
            resource: {
              oneofKind: 'local',
              local: { label: slotId, loadoutRef: slotId, configuredFeatures: ['input.image'] },
            },
            capabilityProfile: {
              inputRoles,
              detail: text
                ? { oneofKind: 'text', text: { toolUse } }
                : {
                    oneofKind: 'image',
                    image: { supportedOutputFormats: ['png', 'svg'], supportedSizes: [] },
                  },
            },
          };
          return {
            revision: text ? 'v1' : 'i1',
            effectiveSelections: (text ? state.vision : state.drawing) ? [selection] : [],
          };
        },
      },
    },
  } as unknown as NimiAppScope;
  return { scope, reads, files, state };
}

async function take(): Promise<Active> {
  const texture = {
    width: 10,
    height: 10,
    getContext: () => ({
      getImageData: () => ({ width: 10, height: 10, data: new Uint8ClampedArray(400).fill(255) }),
    }),
  } as unknown as HTMLCanvasElement;
  const layers = ['face', 'body'].map((name, i) => ({
    id: 'p' + i,
    name,
    x: 16,
    y: 16 + 8 * i,
    w: 10,
    h: 10,
    texture,
  }));
  const page = { w: 80, h: 80, layers, warnings: [] };
  const figure = buildFigure(page, structure(page, []));
  return {
    ...(await start(Uint8Array.of(1, 2, 3), '作品', 'svg')),
    page,
    figure,
    original: figure,
    basis: figure.basis,
    textures: new Map(),
  };
}

test('editing a saved take reads only the director and keeps the zero drawing budget across reopen', async () => {
  const { scope, reads, state } = local();
  const config = await choices(scope, false);
  assert.deepEqual(reads, ['director']);
  assert.ok(!('illustrator' in config));
  const base = await take();
  const job = await Production.start(scope, file, '缩短眨眼停顿', config, limits, noop, {
    take: base,
    feedback: { stageReference: true, at: 890 },
  });
  const restored = await Production.read(scope, job.current.id, noop);
  assert.equal(restored.current.editBase?.project, base.doc.id);
  assert.equal(restored.current.editBase?.at, 890);
  assert.ok(!('illustrator' in restored.current) && !('illustrationRevision' in restored.current));
  assert.equal(restored.current.maxDrawings, 0);
  state.drawing = true;
  const both = await choices(scope);
  for (const model of [undefined, both.illustrator]) {
    const names = productionTools(restored, source, model, scope.signal, noop, () => false)
      .snapshot()
      .tools()
      .map((t) => t.tool.name);
    assert.ok(names.includes('direct_motion') && available(restored, 'direct_motion', model));
    for (const name of paid) {
      assert.equal(available(restored, name, model), false);
      assert.ok(!names.includes(name));
    }
  }
  await assert.rejects(restored.update({ maxDrawings: 1 }), /额度/);
  await assert.rejects(
    restored.update({ illustrator: '替换', illustrationRevision: 'i2', maxDrawings: 1 }),
    /另开/,
  );
  await assert.rejects(restored.update({ painting: { request: crypto.randomUUID(), task: 1 } }), /额度/);
  await assert.rejects(
    produce(restored, both, { signal: scope.signal, pause: () => false, progress: noop }),
    /不一致/,
  );
  assert.equal(state.requests, 0);
});

test('a missing image model cannot silently turn an illustration or paid restoration into a motion edit', async () => {
  const { scope, files, state } = local();
  await assert.rejects(choices(scope), /绘图模型/);
  const config = await choices(scope, false),
    seed = await take();
  await assert.rejects(Production.start(scope, file, '新画', config, limits, noop), /绘图模型/);
  await assert.rejects(
    Production.start(scope, file, '修补', config, { ...limits, maxDrawings: 1 }, noop, { take: seed }),
    /绘图模型/,
  );
  await assert.rejects(
    Production.start(scope, file, '补眼', config, limits, noop, { take: seed, eyesOnly: true }),
    /绘图模型/,
  );
  assert.equal(files.size, 0);
  state.vision = false;
  await assert.rejects(choices(scope, false), /看图/);
  assert.equal(state.requests, 0);
});

test('a previously obtained drawing tool cannot submit after losing its authorized budget', async () => {
  const { scope, state } = local();
  state.drawing = true;
  const config = await choices(scope);
  const job = await Production.start(scope, file, '分层', config, { ...limits, maxDrawings: 1 }, noop);
  const slot = config.illustrator!;
  const registered = productionTools(job, source, slot, scope.signal, noop, () => false)
    .snapshot()
    .tools();
  const tool = registered.find((t) => t.tool.name === 'draw_layers')!.tool;
  assert.ok(available(job, 'draw_layers', slot));
  assert.equal(available(job, 'draw_layers', { ...slot, revision: 'i2' }), false);
  await assert.rejects(
    produce(job, await choices(scope, false), { signal: scope.signal, pause: () => false, progress: noop }),
    /不一致/,
  );
  await job.update({ maxDrawings: 0 });
  const result = await tool.execute(
    { plan: 'Trace the reference in separate layers.', reason: '检查绘图许可' },
    { taskId: 1 } as ToolExecutionApi,
    BACKGROUND_CONTEXT,
  );
  assert.ok(result.isError);
  assert.match(JSON.stringify(result.output), /没有授权/);
  assert.equal(job.current.drawings, 0);
  assert.equal(state.requests, 0);
});

test('a revision with a separate repair allowance never offers to redraw the whole original', async () => {
  const { scope, state } = local();
  state.drawing = true;
  const config = await choices(scope);
  const job = await Production.start(scope, file, '修补遮挡', config, { ...limits, maxDrawings: 1 }, noop, {
    take: await take(),
    feedback: { stageReference: false, at: 720 },
  });
  const tools = productionTools(job, source, config.illustrator, scope.signal, noop, () => false)
    .snapshot()
    .tools();
  for (const name of ['draw_layers', 'separate_ink']) {
    assert.equal(available(job, name, config.illustrator), false);
    assert.ok(!tools.some((t) => t.tool.name === name));
  }
  assert.equal(state.requests, 0);
});
