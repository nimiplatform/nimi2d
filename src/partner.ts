import type { NimiAppScope } from '@nimiplatform/app-shell';
import { z } from 'zod';
import { advice, makeBlink, makeSuggestion, type Project, type Patch } from './project';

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

export function proposal(base: Project, agent: string, prompt: string, output: string, workId: string) {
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
  onExecution: (id: string) => void,
) {
  const work = scope.client.agentWork;
  const requestId = crypto.randomUUID();
  const agentHandle = agent.agentHandle;
  signal.throwIfAborted();
  const { executionId } = await work.start({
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
  });
  const ref = { agentHandle, executionId };
  onExecution(executionId);
  let canceled: Promise<unknown> | undefined;
  const cancel = () => {
    canceled = work.cancel(ref);
    void canceled.catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    signal.throwIfAborted();
    const stream = await work.subscribe(ref);
    try {
      for await (const event of stream) {
        signal.throwIfAborted();
        if (
          event.type === 'tool-call' ||
          (event.type === 'snapshot' && event.execution.state === 'waiting_tool')
        ) {
          cancel();
          throw new Error('意外的工具调用，任务已请求停止。');
        }
        if (event.type === 'snapshot' && event.execution.state !== 'running') break;
      }
    } finally {
      await stream.cancel();
    }
    const final = await work.get(ref);
    signal.throwIfAborted();
    if (final.workId !== requestId || final.state !== 'succeeded')
      throw new Error(final.message || final.reasonCode || '无法确认任务结束，请先核对执行状态。');
    return proposal(base, agent.displayName, prompt, final.outputText, requestId);
  } finally {
    signal.removeEventListener('abort', cancel);
    if (canceled) await canceled;
  }
}
