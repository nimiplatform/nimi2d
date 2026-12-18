import type { NimiAppScope } from '@nimiplatform/app-shell';
import { z } from 'zod';
import { sha256 } from './glb';
import { advice, makeBlink, makeSuggestion, type PartnerReceipt, type Project, type Patch } from './project';

type Work = NimiAppScope['client']['agentWork'];
export type Partner = Awaited<ReturnType<Work['listReferences']>>[number];

const instructions = `Respond ONLY with JSON {"changes":[...]}. Use ONLY requested changes to the listening clip supplied in the source.
Valid changes: {"kind":"lean","value":degrees from 0 to 25}, {"kind":"nod","value":degrees from -15 to 15},
{"kind":"hold","id":"existing blink UUID","value":integer milliseconds 1 to 3000},
{"kind":"insert","start":integer milliseconds}. For a new blink allow 275ms plus a gap before the next one.
Use existing IDs, never an index. Never repeat the same field. Looking at the viewer is automatic.
For a lighter lean only reduce lean, no head, eye or blink edits. Return an empty changes array if unsupported.`;
const response = z.strictObject({
  changes: z
    .array(z.union([z.strictObject({ kind: z.literal('insert'), start: z.int() }), advice.shape.changes.element]))
    .max(12),
});

export function proposal(
  base: Pick<Project, 'current'>,
  agent: string,
  prompt: string,
  output: string,
  workId: string,
) {
  const source = output
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  const result = response.parse(JSON.parse(source));
  if (!result.changes.length) throw new Error('伙伴无法在现有控制范围内完成这项修改。');
  const changes: Patch[] = result.changes.map((op) => {
    if (op.kind !== 'insert') return op;
    if (!('start' in op)) throw new Error('伙伴返回了未授权的新增眨眼控制。');
    return { kind: 'insert', blink: makeBlink(op.start) };
  });
  return makeSuggestion(base, 'AI · ' + agent, prompt, changes, workId);
}
export async function askPartner(
  scope: NimiAppScope,
  agent: Partner,
  base: Project,
  prompt: string,
  signal: AbortSignal,
  onExecution: (receipt: PartnerReceipt) => Promise<void> | void,
) {
  const work = scope.client.agentWork;
  const requestId = crypto.randomUUID();
  const agentHandle = agent.agentHandle;
  const ownerDigest = await digest(agent);
  scope.signal.throwIfAborted();
  signal.throwIfAborted();
  const started = await work
    .start({
      agentHandle,
      requestId,
      prompt,
      work: {
        workId: requestId,
        instructions,
        tools: [],
        sources: [
          {
            sourceId: 'motion',
            title: 'Listening clip in milliseconds and degrees',
            content: JSON.stringify(base.current.motion),
          },
        ],
      },
    })
    .catch(async (error) => {
      scope.signal.throwIfAborted();
      // Only the direct or managed start refusal is decisive. SDK error
      // extraction can also infer a reason from an unstructured message.
      if (
        (error?.reasonCode === 'AGENT_BUSY' || error?.reasonCode === 'agent-busy') &&
        error.interruption?.resubmitDisposition !== 'outcome-uncertain'
      )
        throw new PartnerBusy('伙伴正忙，请求未受理。请稍后再提交。');
      // A lost start acknowledgement is recoverable only while this same
      // agent exposes our execution and its exact work ID can be confirmed.
      const status = await work.status({ agentHandle }).catch(() => null);
      const id = status?.ownExecutionId;
      if (!id) throw error;
      scope.signal.throwIfAborted();
      const active = await work.get({ agentHandle, executionId: id }).catch(() => null);
      if (active?.executionId !== id || active.workId !== requestId) throw error;
      scope.signal.throwIfAborted();
      return { executionId: id, observed: active };
    });
  const { executionId } = started;
  const receipt: PartnerReceipt = {
    projectId: base.id,
    bodySha256: base.bodySha256,
    base: base.current,
    workId: requestId,
    request: prompt,
    ownerDigest,
    executionId,
  };
  await onExecution(receipt);
  if ('observed' in started && started.observed.state !== 'running') {
    return result(scope, agent, receipt, 'read', started.observed);
  }
  const ref = { agentHandle, executionId };
  const watching = AbortSignal.any([signal, scope.signal]);
  let subscription: Awaited<ReturnType<Work['subscribe']>> | undefined;
  let observed: Execution | undefined;
  let stopTool = false;
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  async function observe() {
    const stream = await work.subscribe(ref);
    if (watching.aborted) {
      await stream.cancel();
      return;
    }
    subscription = stream;
    for await (const event of stream) {
      if (watching.aborted) break;
      if (event.type === 'tool-call' || (event.type === 'snapshot' && event.execution.state === 'waiting_tool')) {
        stopTool = true;
        break;
      }
      if (event.type === 'snapshot' && event.execution.state !== 'running') {
        observed = event.execution;
        break;
      }
    }
  }
  if (!watching.aborted) {
    watching.addEventListener('abort', stop, { once: true });
    try {
      // Stream loss and subscription cleanup do not establish a work outcome.
      await Promise.race([observe().catch(() => {}), stopped]);
    } finally {
      watching.removeEventListener('abort', stop);
      void subscription?.cancel().catch(() => {});
    }
  }
  scope.signal.throwIfAborted();
  const cancel = signal.aborted || stopTool;
  if (cancel && !observed) observed = await work.cancel(ref).catch(() => undefined);
  return result(scope, agent, receipt, cancel ? 'cancel-sent' : 'read', observed);
}

type Execution = Awaited<ReturnType<Work['get']>>;
export class PartnerBusy extends Error {}
export class WorkEnded extends Error {}

function digest(agent: Partner) {
  // Match only a freshly listed handle from the original technical session.
  return sha256(new TextEncoder().encode(agent.agentHandle));
}

export async function recoverPartner(
  scope: NimiAppScope,
  project: Project,
  receipt: PartnerReceipt,
  cancel = false,
) {
  if (project.id !== receipt.projectId || project.bodySha256 !== receipt.bodySha256)
    throw new Error('任务不属于这个工程。');
  scope.signal.throwIfAborted();
  const agents = await scope.client.agentWork.listReferences();
  for (const agent of agents) {
    if ((await digest(agent)) === receipt.ownerDigest)
      return result(scope, agent, receipt, cancel ? 'cancel' : 'read');
  }
  throw new Error('原会话或伙伴已不可用，无法确认结果。');
}

async function result(
  scope: NimiAppScope,
  agent: Partner,
  receipt: PartnerReceipt,
  intent: 'read' | 'cancel' | 'cancel-sent',
  observed?: Execution,
) {
  const work = scope.client.agentWork;
  const ref = { agentHandle: agent.agentHandle, executionId: receipt.executionId };
  async function read(fallback?: Execution) {
    scope.signal.throwIfAborted();
    const current = await work.get(ref).catch(() => fallback);
    scope.signal.throwIfAborted();
    if (!current || current.executionId !== receipt.executionId || current.workId !== receipt.workId)
      throw new Error('无法核对原任务，结果未知。');
    return current;
  }
  let current = await read(observed);
  if (
    intent !== 'cancel-sent' &&
    (current.state === 'waiting_tool' || (intent === 'cancel' && current.state === 'running'))
  ) {
    current = await read(await work.cancel(ref).catch(() => undefined));
    intent = 'cancel-sent';
  }
  if (current.state === 'running' || current.state === 'waiting_tool') {
    throw new Error(intent === 'cancel-sent' ? '尚未确认取消，伙伴仍在处理。' : '伙伴仍在处理，请稍后核对。');
  }
  if (current.state === 'cancelled') throw new WorkEnded('伙伴任务已取消。');
  if (current.state === 'failed') throw new WorkEnded('伙伴任务失败。' + (current.message || current.reasonCode));
  try {
    return proposal(
      { current: receipt.base },
      agent.displayName,
      receipt.request,
      current.outputText,
      receipt.workId,
    );
  } catch (error) {
    throw new WorkEnded('伙伴任务已结束，未生成有效候选。' + (error instanceof Error ? error.message : ''));
  }
}
