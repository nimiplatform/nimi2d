import type { NimiAppScope } from '@nimiplatform/app-shell';
import type {
  NimiLocalAppTextOutputItem,
  NimiLocalAppTextTurnEvent,
  NimiLocalAppTextTurnInput,
  NimiLocalAppTextTurnSpecInput,
} from '@nimiplatform/sdk/app';

type Completed = Extract<NimiLocalAppTextTurnEvent, { type: 'completed' }>;
type Receipt = Pick<Completed, 'traceId' | 'usage'>;
export type DirectorObservation = {
  mode: 'stream' | 'execute';
  phase: 'started' | 'first' | 'completed' | 'failed' | 'aborted';
  elapsedMs: number;
  traceId?: string;
};

// The SDK owns one deadline from open through the final event. A user stop
// also ends our wait if the Host has not returned the subscription yet.
async function streamTurn(
  scope: NimiAppScope,
  input: NimiLocalAppTextTurnInput,
  signal: AbortSignal,
  first: () => void,
  received: (receipt: Receipt) => void,
) {
  const opening = scope.client.ai.text.streamTurn(input);
  let rejectStop!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectStop = reject;
  });
  function stop() {
    rejectStop(signal.reason);
    void opening.then((subscription) => subscription.cancel()).catch(() => {});
  }
  async function read() {
    const subscription = await opening;
    signal.throwIfAborted();
    const items: NimiLocalAppTextOutputItem[] = [];
    let trace: string | undefined;
    let end: Completed | undefined;
    // The public client validates sequence, item order and the single terminal.
    // No proposal leaves this function before the iterator itself finishes.
    for await (const event of subscription) {
      signal.throwIfAborted();
      if (trace !== undefined && event.traceId !== trace) throw new Error('Mismatched production turn');
      if (event.type === 'failed') throw event;
      if (event.type === 'completed') {
        received(event);
        end = event;
        continue;
      }
      if (trace === undefined) {
        trace = event.traceId;
        first();
      }
      const index = event.itemIndex;
      if (event.type === 'delta') {
        const previous = items[index];
        items[index] = { type: 'text', text: (previous?.type === 'text' ? previous.text : '') + event.text };
      } else if (event.type === 'tool-call') {
        items[index] = { type: 'tool-call', toolCall: event.toolCall };
      } else if (event.type === 'reasoning-continuity') {
        items[index] = { type: 'reasoning-continuity', carrier: event.carrier };
      }
    }
    if (!end) throw new Error('Missing production receipt');
    return { traceId: end.traceId, finishReason: end.finishReason, items };
  }
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await Promise.race([read(), stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export async function requestTurn(
  scope: NimiAppScope,
  mode: DirectorObservation['mode'],
  input: NimiLocalAppTextTurnSpecInput & Pick<NimiLocalAppTextTurnInput, 'selection'>,
  signal: AbortSignal,
  received: (receipt: Receipt) => void,
  observe?: (event: DirectorObservation) => void,
) {
  const start = performance.now();
  const report = (phase: DirectorObservation['phase'], traceId?: string) => {
    try {
      observe?.({
        mode,
        phase,
        elapsedMs: Math.round(performance.now() - start),
        ...(traceId && { traceId }),
      });
    } catch {
      // A detached progress panel cannot change a paid request or its receipt.
    }
  };
  report('started');
  const timeoutMs = 300_000;
  try {
    signal.throwIfAborted();
    if (mode === 'stream') {
      const result = await streamTurn(
        scope,
        { ...input, timeoutMs },
        signal,
        () => report('first'),
        received,
      );
      report('completed', result.traceId);
      return result;
    }
    const { selection, ...spec } = input;
    const { output, traceId } = await scope.client.ai.scenario.execute(
      { type: 'text-generate', ...spec },
      { signal, selection, timeoutMs },
    );
    if (output.type !== 'text-generate') throw new Error('Expected a production turn');
    received({ traceId, usage: output.usage });
    report('completed', traceId);
    return output;
  } catch (error) {
    report(signal.aborted ? 'aborted' : 'failed');
    throw error;
  }
}
