import type { NimiAppScope } from '@nimiplatform/app-shell';
import type { NimiLocalAppClient } from '@nimiplatform/sdk/app';
import { z } from 'zod';
import { sha256 } from './glb';
import { makeSuggestion, offer, type Project } from './project';
import { encode } from './storage';

type Provider = NimiLocalAppClient['integration'];
type Call = Awaited<ReturnType<Provider['pollProvider']>>['calls'][number];
const key = z.strictObject({ projectId: z.uuid(), requestId: z.uuid() });
const submit = key.extend({ revision: z.int().positive(), lean: z.number().min(0).max(25) });
const inputFields = { projectId: { type: 'string' }, requestId: { type: 'string' } };
function schema(properties: object) {
  return JSON.stringify({
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  });
}
const outputSchemaJson = schema({ requestId: { type: 'string' }, savedRevision: { type: 'integer' } });
const commands = [
  {
    name: 'motion.propose',
    displayName: '建议倾听角度',
    effect: 'write',
    description:
      'Save a lean candidate only for the project ID and revision shared by the author. Use a new request UUID. Does not apply edits or run AI.',
    inputSchemaJson: schema({
      ...inputFields,
      revision: { type: 'integer', minimum: 1 },
      lean: { type: 'number', minimum: 0, maximum: 25 },
    }),
  },
  {
    name: 'motion.receipt',
    displayName: '核对动作建议',
    description:
      'Look up your own saved motion suggestion by project ID and request UUID. Reads no model or project contents.',
    effect: 'read',
    inputSchemaJson: schema(inputFields),
  },
].map((op) => ({ ...op, outputSchemaJson, retryPolicy: 'none', supportsCancel: false } as const));

// The operation key partitions receipts by the Runtime-supplied consumer identity.
// Portable copies get a new project ID, so importing one never transfers receipt access.
export async function receiveSuggestion(
  project: Project,
  call: Pick<Call, 'inputJson' | 'operation' | 'consumerRef' | 'consumerDisplayName'>,
) {
  const json = JSON.parse(call.inputJson);
  const suggestion = call.operation === 'motion.propose' ? submit.parse(json) : undefined;
  const request = suggestion ?? key.parse(json);
  if (!call.consumerRef || request.projectId !== project.id || !commands.some((c) => c.name === call.operation))
    throw new Error('project unavailable');
  const operation = await sha256(encode([call.consumerRef, project.id, request.requestId]));
  const existing =
    project.candidates.find((c) => c.receipt?.operation === operation) ??
    project.decisions.find((d) => d.candidate.receipt?.operation === operation)?.candidate;
  const result = (savedRevision: number) => ({ requestId: request.requestId, savedRevision });
  if (existing?.receipt) {
    if (
      suggestion &&
      (existing.changes[0]?.kind !== 'lean' ||
        existing.changes[0].value !== suggestion.lean ||
        existing.receipt.savedRevision !== suggestion.revision + 1)
    )
      throw new Error('request already used');
    return { project, result: result(existing.receipt.savedRevision) };
  }
  if (!suggestion || suggestion.revision !== project.revision)
    throw new Error('revision or operation unavailable');
  const candidate = makeSuggestion(
    project,
    '应用 · ' + call.consumerDisplayName.slice(0, 150),
    '倾听时前倾 ' + suggestion.lean + '°',
    [{ kind: 'lean', value: suggestion.lean }],
  );
  const next = offer(project, { ...candidate, receipt: { operation, savedRevision: project.revision + 1 } });
  return { project: next, result: result(next.revision) };
}

function native(client: NimiAppScope['client']): client is NimiLocalAppClient {
  return 'auth' in client;
}

// Runtime reuses the target for studio.motion in this Host session. Finish
// withdrawing the previous project before registering another under that ID.
export function createSuggestionReceiver(scope: NimiAppScope) {
  let idle = Promise.resolve();
  return (signal: AbortSignal, ready: () => void, handle: (call: Call) => Promise<unknown>) => {
    const current = idle.then(() => {
      if (!signal.aborted) return serve(scope, signal, ready, handle);
    });
    idle = current.catch(() => {});
    return current;
  };
}

// The author explicitly opens one project for proposals. Runtime checks the
// separate connection and operation grants for every caller.
async function serve(
  scope: NimiAppScope,
  signal: AbortSignal,
  ready: () => void,
  handle: (call: Call) => Promise<unknown>,
) {
  if (!native(scope.client)) throw new Error('跨应用建议需要本机桌面版本。');
  const api = scope.client.integration;
  const { targetRef } = await api.registerProvider({
    integrationId: 'studio.motion',
    displayName: 'Nimi 2D Studio',
    operations: commands,
    skill:
      'Ask the author for the open project UUID and revision in Studio. Use motion.receipt after a lost reply.',
  });
  let stopped: Promise<unknown> | undefined;
  const stop = () => {
    if (!scope.signal.aborted) {
      stopped = api.unregisterProvider({ targetRef });
      void stopped.catch(() => {});
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) return;
    ready();
    while (!signal.aborted) {
      const { calls, canceledCallIds } = await api.pollProvider({ waitMs: 20000 });
      for (const call of calls) {
        if (signal.aborted) return;
        if (call.targetRef !== targetRef || canceledCallIds.includes(call.callId)) continue;
        let resultJson = '',
          errorCode = '';
        try {
          resultJson = JSON.stringify(await handle(call));
        } catch {
          errorCode = 'MOTION_REQUEST_UNAVAILABLE';
        }
        if (signal.aborted) return;
        const receipt = await api.completeProvider({ callId: call.callId, resultJson, errorCode });
        if (!receipt.accepted) throw new Error('对方未确认结果，请按原请求核对。');
      }
    }
  } finally {
    signal.removeEventListener('abort', stop);
    if (!stopped) stop();
    await stopped;
  }
}
