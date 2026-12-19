import type { NimiAppScope } from '@nimiplatform/app-shell';
import type {
  NimiLocalAppFunctionTool,
  NimiLocalAppTextMessage,
  NimiLocalAppTextPart,
  NimiLocalAppTextTurnItem,
} from '@nimiplatform/sdk/app';
import type {
  AssistantMessage,
  ImageContent,
  JsonObject,
  Message,
  Model,
  StreamFunction,
  ToolCall,
} from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { compile } from '@earendil-works/pi-schema';
import { requestTurn, type DirectorObservation } from './model-stream';

export type { DirectorObservation } from './model-stream';

const slotId = 'director';
class DirectorIssue extends Error {}
const modelChanged = '制作模型已变更，请重新确认模型和费用。';

function reasonCode(error: unknown) {
  const code = (error as { reasonCode?: string } | undefined)?.reasonCode;
  return typeof code === 'string' ? code.toLowerCase().replaceAll('_', '-') : '';
}

function disposition(error: unknown) {
  const e = error as
    | {
        interruption?: { resubmitDisposition?: string };
        actionHint?: string;
        diagnostic?: { layer?: string; field?: string; upstreamCode?: string };
      }
    | undefined;
  if (
    e?.interruption?.resubmitDisposition === 'outcome-uncertain' ||
    e?.actionHint === 'confirm_outcome_and_charges_before_new_request' ||
    e?.actionHint === 'confirm_local_execution_before_new_request'
  )
    return 'unknown';
  if (
    reasonCode(error) === 'ai-text-output-incomplete' &&
    (e?.actionHint === 'review_text_output_budget' ||
      (e?.diagnostic?.layer === 'wire_decode' &&
        e.diagnostic.field === 'finishReason' &&
        e.diagnostic.upstreamCode === 'MAX_TOKENS'))
  )
    return 'exhausted';
  if (
    e?.interruption?.resubmitDisposition === 'caller-may-resubmit' ||
    e?.actionHint === 'resubmit_request' ||
    [
      'sdk-local-app-input-invalid',
      'ai-input-invalid',
      'ai-output-invalid',
      'ai-tool-call-invalid',
      'ai-provider-auth-failed',
      'ai-provider-rate-limited',
      'ai-config-revision-conflict',
      'ai-text-behavior-unsupported',
      'ai-media-option-unsupported',
      'ai-content-filter-blocked',
    ].includes(reasonCode(error))
  )
    return 'rejected';
  return 'unknown';
}

const parameterIssues = new Map([
  ['tool_calls.undeclared', '选择了这一步无法使用的操作'],
  ['tool_calls.parameters', '格式不符'],
  ['tool_calls.parameters.type', '类型不符'],
  ['tool_calls.parameters.required', '缺少必要内容'],
  ['tool_calls.parameters.additionalProperties', '包含多余字段'],
  ['tool_calls.parameters.pattern', '写法不符'],
  ['tool_calls.parameters.minLength', '文字过短'],
  ['tool_calls.parameters.maxLength', '文字过长'],
  ['tool_calls.parameters.minItems', '选择的项目太少'],
  ['tool_calls.parameters.maxItems', '选择的项目过多'],
  ['tool_calls.parameters.minimum', '数值过小'],
  ['tool_calls.parameters.maximum', '数值过大'],
  ['tool_calls.parameters.enum', '包含不支持的选项'],
  ['tool_calls.parameters.const', '给定的值不符合要求'],
]);
function proposalError(problem: string) {
  return '制作指令' + problem + '，没有执行这一步。';
}

function toolProblem(error: unknown) {
  if (!['ai-tool-call-invalid', 'ai-output-invalid'].includes(reasonCode(error))) return;
  const diagnostic = (error as { diagnostic?: { layer?: string; field?: string } }).diagnostic;
  if (diagnostic?.layer === 'wire_decode' && parameterIssues.has(diagnostic.field ?? ''))
    return diagnostic.field;
}

function failureMessage(error: unknown) {
  if (error instanceof DirectorIssue) return error.message;
  const issue = parameterIssues.get(toolProblem(error) ?? '');
  if (issue)
    return (
      proposalError(issue) +
      (disposition(error) === 'unknown'
        ? '云端是否完成仍未确认，可能已计费。另开制作前请在 Nimi 核对用量。'
        : '')
    );
  if (disposition(error) === 'exhausted')
    return '模型用完了这一步的输出额度，没能给出完整指令。工程未改动，这一步仍可能计费。';
  if (disposition(error) === 'unknown') {
    return ['operation-timeout', 'timeout', 'ai-provider-timeout'].includes(reasonCode(error))
      ? '等待制作模型超时。这一步可能已经计费，请在 Nimi 中核对。'
      : '未收到完整的制作回执。工程未改动，仍可能计费，请在 Nimi 中核对。';
  }
  switch (reasonCode(error)) {
    case 'sdk-local-app-input-invalid':
      return '这一步的制作记录或图片引用无效，请核对当前进度。';
    case 'ai-input-invalid': {
      const d = (
        error as {
          diagnostic?: { layer?: string; upstreamStatus?: number; field?: string; upstreamMessage?: string };
        }
      ).diagnostic;
      if (d?.layer === 'upstream_or_engine') {
        const raw = typeof d.upstreamMessage === 'string' ? d.upstreamMessage : '';
        const part = /too many states|too complex|too many.*(tools|function)|schema.*complex/i.test(raw)
          ? '工具参数过于复杂'
          : /thought.?signature/i.test(raw)
            ? '无法核对上一步的签名'
            : /function.*declar|tool.?config|tools\[|parameters.?json.?schema/i.test(raw)
              ? '工具声明未被接受'
              : /tool.?call|function.?call|function.?response|turns?/i.test(raw)
                ? '调用记录未被接受'
                : '输入未被接受';
        const http =
          Number.isInteger(d.upstreamStatus) && d.upstreamStatus! >= 400 && d.upstreamStatus! <= 599
            ? '（HTTP ' + d.upstreamStatus + '）'
            : '';
        return '模型服务拒绝了这一步' + http + '。' + part + '。本步未执行。';
      }
      if (d?.layer === 'custody_or_input') return '图片或制作记录未通过校验，请检查输入。';
      return '制作请求未通过输入校验，本步没有修改工程。';
    }
    case 'ai-config-revision-conflict':
      return modelChanged;
    case 'ai-text-behavior-unsupported':
    case 'ai-media-option-unsupported':
      return '当前模型不支持这一步的图片或工具。请在 Nimi 中更换视觉模型。';
    case 'ai-output-invalid': {
      const diagnostic = (error as { diagnostic?: { layer?: string; field?: string } }).diagnostic;
      if (diagnostic?.layer === 'wire_decode') {
        if (diagnostic.field === 'tool_calls' || diagnostic.field === 'functionCall')
          return '未收到完整的制作工具调用。本步没有修改工程，请核对模型用量和思考强度。';
        if (diagnostic.field === 'candidates') return '模型没有返回制作候选，请检查原画与要求。';
        if (diagnostic.field === 'usageMetadata') return '制作服务返回的用量信息无效，请在 Nimi 中核对。';
        return '无法读取制作模型返回的结果，未执行本步。';
      }
      return '制作模型没有返回可用结果，未执行本步。请在 Nimi 中核对用量。';
    }
    case 'ai-tool-call-invalid':
      return '这一步的制作指令无效，未执行。已保存的修改仍在，继续前请先核对用量。';
    case 'ai-provider-rate-limited':
      return '制作服务暂时限流，请核对用量后再继续。';
    case 'ai-provider-auth-failed':
      return '请在 Nimi 中检查制作模型的连接凭据。';
    default:
      return '未能完成这一步，请在 Nimi 中核对模型状态和用量。';
  }
}

export async function describeDirector(scope: NimiAppScope) {
  scope.signal.throwIfAborted();
  const config = await scope.client.aiConfig.get({ slotId }).catch(() => {
    throw new DirectorIssue('暂时无法读取制作模型，请检查 Nimi 的连接。');
  });
  scope.signal.throwIfAborted();
  const selected = config.effectiveSelections.find((s) => s.capabilityContract === 'text.generate');
  const profile = selected?.capabilityProfile;
  const resource = selected?.resource;
  if (!resource || selected.state !== 'ready' || profile?.detail?.oneofKind !== 'text')
    throw new DirectorIssue('请在 Nimi 中为原画制作选择能看图和调用工具的模型。');
  const local = resource.oneofKind === 'local' ? resource.local : undefined;
  const cloud = resource.oneofKind === 'cloud' ? resource.cloud.target : undefined;
  const external = resource.oneofKind === 'external' ? resource.external.target : undefined;
  const features = local?.configuredFeatures ?? cloud?.supportedFeatures ?? external?.supportedFeatures;
  // Cloud text consumes source media. Local and external vision loadouts
  // declare their image attachment capability under reference instead.
  const images = profile.inputRoles.find(
    (r) =>
      (r.role === 'source' || (!cloud && r.role === 'reference')) &&
      r.mediaKind === 'image' &&
      r.carrierMode !== 'https_url_only' &&
      (r.maxItems === undefined || r.maxItems >= 2) &&
      (!r.acceptedMimeTypes.length || r.acceptedMimeTypes.includes('image/png')),
  );
  if (!features?.includes('input.image') || !images)
    throw new DirectorIssue('当前模型无法对比原画和试作图。请选择支持多张 PNG 图片的模型。');
  const tools = profile.detail.text.toolUse;
  const modes = tools?.supportedToolChoiceModes;
  const stream = profile.detail.text.supportsStreaming && tools?.supportsStream;
  if (
    !tools ||
    (!tools.supportsSync && !stream) ||
    !tools.supportsSingleCall ||
    !tools.supportsToolResultRoundTrip ||
    !tools.supportedToolSpecKinds.includes('function') ||
    !(modes?.includes('required') || modes?.includes('auto'))
  )
    throw new DirectorIssue('当前模型无法使用制作工具并检查结果。请选择支持工具调用的视觉模型。');
  return {
    provider: local
      ? '本机 · ' + local.label
      : cloud
        ? '云端 · ' + cloud.label
        : '外部执行器 · ' + external!.displayName,
    modelId: local?.loadoutRef ?? cloud?.target.modelId ?? external!.targetRef,
    // On reasoning models the thinking and tool arguments share one
    // output allowance. Keep the existing bound for ordinary models.
    maxOutput: profile.detail.text.reasoning?.efforts.some(
      (e) => e === 'high' || e === 'xhigh' || e === 'maximum',
    )
      ? 32_768
      : 16_384,
    revision: config.revision,
    selection: {
      slotId,
      expectedRevision: config.revision,
      ...(local && selected.localLoadoutRevision
        ? {
            expectedLocalLoadoutRef: local.loadoutRef,
            expectedLocalLoadoutRevision: selected.localLoadoutRevision,
          }
        : {}),
    },
    toolChoice: modes.includes('required') ? ('required' as const) : ('auto' as const),
    allowsSelection: modes.includes('auto'),
    stream,
    execute: tools.supportsSync,
    carriers: profile.detail.text.replay?.acceptedCarriers,
    images,
    contextWindow: profile.contextWindowTokens,
  };
}
export type DirectorChoice = Awaited<ReturnType<typeof describeDirector>>;

// A signed turn can only be sent over a mode that accepts its exact carrier.
function chooseMode(
  choice: DirectorChoice,
  messages: NimiLocalAppTextMessage[],
): DirectorObservation['mode'] {
  function compatible(mode: 'stream' | 'sync') {
    for (const message of messages) {
      for (const item of message.turnItems ?? []) {
        if (item.type !== 'output' || item.output.type !== 'reasoning-continuity') continue;
        const { kind, version } = item.output.carrier;
        if (
          !choice.carriers?.some(
            (c) => c.kind === kind && c.version === version && c.executionModes.includes(mode),
          )
        )
          return false;
      }
    }
    return true;
  }
  if (choice.stream && compatible('stream')) return 'stream';
  if (choice.execute && compatible('sync')) return 'execute';
  throw new DirectorIssue('当前模型无法沿用上一步的签名。请核对模型配置。');
}

type Picture = Extract<NimiLocalAppTextPart, { type: 'artifact-ref' }>;

// The durable transcript stays intact. Older decisions are observations,
// not assistant replies: never invent IDs or replay an old layer inventory.
function observation(
  call: ToolCall,
  text: string,
  failed: boolean,
  needsParts: boolean,
  lastReview: boolean,
) {
  const reason = call.arguments.reason;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    /* A tool can stop without a structured result. */
  }
  // A failed edit has no new layer table. Keep the last usable names and
  // IDs alongside its preview so a correction does not have to guess them.
  const parts =
    needsParts && Array.isArray(data?.parts)
      ? data.parts.flatMap((p: unknown) =>
          Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string' ? [[p[0], p[1]]] : [],
        )
      : undefined;
  // The reason describes the proposed edit. A later tool turn needs to
  // know what really changed, without replaying a spent approval handle.
  const stroke =
    !failed &&
    typeof data?.applied === 'boolean' &&
    typeof data.layer === 'string' &&
    /^p\d+$/.test(data.layer)
      ? data
      : undefined;
  const bounds = stroke?.motionChanges?.bounds;
  return JSON.stringify({
    tool: call.name,
    // After a continuation has taken its first step the prior finish call
    // becomes history. Keep its artist-facing note, never the action handle.
    previousReview:
      lastReview && data?.status === 'review' && typeof call.arguments.summary === 'string'
        ? call.arguments.summary.slice(0, 480)
        : undefined,
    reason: !stroke && typeof reason === 'string' ? reason.slice(0, 160) : undefined,
    layer: stroke?.layer,
    applied: stroke?.applied,
    restPixels: Number.isSafeInteger(stroke?.rest?.pixels) ? stroke.rest.pixels : undefined,
    motionPixels: Number.isSafeInteger(stroke?.motionChanges?.pixels)
      ? stroke.motionChanges.pixels
      : undefined,
    motionBounds:
      Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isSafeInteger) ? bounds : undefined,
    take: Number.isSafeInteger(data?.take) ? data.take : undefined,
    fitted: typeof data?.fitted === 'boolean' ? data.fitted : undefined,
    focus: typeof data?.focus === 'string' ? data.focus : undefined,
    times: Array.isArray(data?.times) ? data.times.filter(Number.isSafeInteger).slice(0, 6) : undefined,
    parts,
    failed,
    error: failed && typeof data?.message === 'string' ? data.message.slice(0, 180) : undefined,
  });
}

// Only the original and most recent visual evidence cross the model boundary.
// A tool result itself only carries JSON. Its images need a following user turn.
async function transcript(
  messages: Message[],
  attach: (image: ImageContent) => Promise<Picture | undefined>,
) {
  const output: NimiLocalAppTextMessage[] = [];
  const system = getCurrentSystemPrompt(messages);
  if (system.trim()) output.push({ role: 'system', text: system });
  const visual = messages.filter(
    (m) =>
      (m.role === 'user' || m.role === 'toolResult') &&
      Array.isArray(m.content) &&
      m.content.some((c) => c.type === 'image'),
  );
  const original = visual.find((m) => m.role === 'user');
  const latest = visual.at(-1);
  const results = messages.filter((m) => m.role === 'toolResult');
  const lastResult = results.at(-1);
  const lastReview = results.filter((m) => m.toolName === 'finish_take' && !m.isError).at(-1);
  const history: string[] = [];
  function flushHistory() {
    if (history.length) {
      output.push({ role: 'user', text: '此前的制作记录（仅作参考）\n' + history.join('\n') });
      history.length = 0;
    }
  }
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === 'system') continue;
    if (message.role === 'assistant') {
      if (message.stopReason === 'error' || message.stopReason === 'aborted') {
        // A new author-authorized decision may correct a rejected proposal.
        // Never copy provider text or reconstruct the rejected arguments.
        const previous = Array.from(parameterIssues.values()).find(
          (m) => message.errorMessage === proposalError(m),
        );
        history.push(
          previous
            ? proposalError(previous) + '请按工具声明修正，检查后再提交。'
            : '模型请求未完成，请以最后一次实际工具结果为准。',
        );
        continue;
      }
      const items: NimiLocalAppTextTurnItem[] = [];
      let call;
      for (const c of message.content) {
        if (c.type === 'text' && c.text) {
          items.push({ type: 'output', output: { type: 'text', text: c.text } });
        } else if (c.type === 'thinking' && c.thinkingSignature) {
          items.push({
            type: 'output',
            output: { type: 'reasoning-continuity', carrier: JSON.parse(c.thinkingSignature) },
          });
        } else if (c.type === 'toolCall') {
          call = c;
          items.push({
            type: 'output',
            output: { type: 'tool-call', toolCall: { id: c.id, name: c.name, arguments: c.arguments } },
          });
        }
      }
      if (call) {
        const result = messages[index + 1];
        if (result?.role !== 'toolResult' || result.toolCallId !== call.id || result.toolName !== call.name)
          throw new DirectorIssue('缺少上一步制作结果。请先核对当前进度。');
        const text = result.content
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join('\n');
        const record = { toolName: call.name, result: { text }, isError: result.isError };
        if (result !== lastResult) {
          history.push(
            observation(
              call,
              text,
              result.isError,
              result === latest && !!lastResult?.isError,
              result === lastReview,
            ),
          );
          continue;
        }
        items.push({ type: 'tool-result', toolResult: { toolCallId: call.id, ...record } });
      }
      flushHistory();
      if (items.length) output.push({ role: 'assistant', text: '', turnItems: items });
      continue;
    }
    if (message.role === 'toolResult' && message !== latest) continue;
    flushHistory();
    if (typeof message.content === 'string') {
      if (message.content.trim()) output.push({ role: 'user', text: message.content });
      continue;
    }
    const parts: NimiLocalAppTextPart[] = [];
    for (const part of message.content) {
      if (part.type === 'text') {
        if (message.role === 'user' && part.text) parts.push({ type: 'text', text: part.text });
      } else if (
        message === latest ||
        (message === original && !parts.some((p) => p.type === 'artifact-ref'))
      ) {
        const image = await attach(part);
        if (image) parts.push(image);
      }
    }
    if (parts.length) output.push({ role: 'user', text: '', parts });
  }
  flushHistory();
  return output;
}

export function createDirector(
  scope: NimiAppScope,
  choice: DirectorChoice,
  beforeCall: (signal: AbortSignal) => Promise<void>,
  afterCall: (
    usage: { input: number; output: number } | undefined,
    signal: AbortSignal,
    unavailableAction: boolean,
  ) => Promise<void>,
  available?: (name: string) => boolean,
  observe?: (event: DirectorObservation) => void,
) {
  const models = createModels();
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const selected: Model<'nimi'> = {
    provider: 'nimi',
    api: 'nimi',
    id: choice.modelId,
    name: choice.provider,
    baseUrl: '',
    input: ['text', 'image'],
    reasoning: false,
    contextWindow: choice.contextWindow ?? 0,
    maxTokens: choice.maxOutput,
    cost,
  };
  let previous = new Map<string, Picture>();
  let busy = false;
  const stream: StreamFunction = (model, context, options) => {
    const events = createAssistantMessageEventStream();
    const signal = options?.signal ? AbortSignal.any([scope.signal, options.signal]) : scope.signal;
    const response: AssistantMessage = {
      role: 'assistant',
      api: selected.api,
      model: selected.id,
      provider: selected.provider,
      stopReason: 'pending',
      timestamp: Date.now(),
      content: [],
      usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
    };
    const step = async () => {
      signal.throwIfAborted();
      const current = await describeDirector(scope);
      if (
        model.id !== choice.modelId ||
        current.modelId !== choice.modelId ||
        current.revision !== choice.revision ||
        current.selection.expectedLocalLoadoutRevision !== choice.selection.expectedLocalLoadoutRevision
      )
        throw new DirectorIssue(modelChanged);
      const tools = getCurrentTools(context.messages)
        .filter((tool) => !available || available(tool.name))
        .map(({ name, description, parameters }) => ({
          type: 'function' as const,
          name,
          description,
          inputSchema: parameters as NimiLocalAppFunctionTool['inputSchema'],
        }));
      if (!tools.length)
        throw new DirectorIssue('没有可用的分层结果，当前绘图额度或模型无法继续。请查看制作记录。');
      const pictures = new Map<string, Picture>();
      const messages = await transcript(context.messages, async ({ data, mimeType }) => {
        signal.throwIfAborted();
        if (pictures.has(data)) return;
        const rules = current.images;
        if (rules.maxItems && pictures.size >= rules.maxItems)
          throw new DirectorIssue('试作图张数超出当前模型的限制，请选择能同时查看更多图片的模型。');
        if (
          (mimeType !== 'image/png' && mimeType !== 'image/jpeg') ||
          (rules.acceptedMimeTypes.length && !rules.acceptedMimeTypes.includes(mimeType))
        )
          throw new DirectorIssue('当前模型不支持这张图片的格式。请使用 PNG。');
        let image = previous.get(data);
        if (!image) {
          const body = Uint8Array.from(atob(data), (s) => s.charCodeAt(0));
          if (rules.maxItemBytes && body.length > rules.maxItemBytes)
            throw new DirectorIssue('图片超过当前模型的输入上限，请缩小图片。');
          const ref = await scope.client.ai.artifacts.uploadStream({ body, mimeType, signal });
          image = { type: 'artifact-ref', mediaType: mimeType, artifactId: ref.artifactId };
        }
        pictures.set(data, image);
        return image;
      });
      if (!pictures.size) throw new DirectorIssue('没有收到可供检查的图片，请重新选择原画。');
      // The stored transcript describes tools from past steps. The current
      // declaration, including its drawing and editing limits, wins.
      if (available && messages[0]?.role === 'system') {
        const names = tools.map((tool) => tool.name).join(', ');
        messages[0] = {
          role: 'system',
          text: messages[0].text + '\nUse only a tool available for this step: ' + names + '.',
        };
      }
      previous = pictures;
      const mode = chooseMode(current, messages);
      signal.throwIfAborted();
      await beforeCall(signal).catch((e) => {
        throw new DirectorIssue(e.message);
      });
      signal.throwIfAborted();
      let settled = false;
      let unavailableAction = false;
      let usage: { input: number; output: number } | undefined;
      const output = await requestTurn(
        scope,
        mode,
        {
          selection: choice.selection,
          messages,
          tools,
          // A forced union of all editing operations can exceed the grammar budget.
          toolChoice: tools.length > 1 && current.allowsSelection ? 'auto' : current.toolChoice,
          maxTokens: options?.maxTokens ?? selected.maxTokens,
        },
        signal,
        (receipt) => {
          settled = true;
          response.responseId = receipt.traceId;
          if (receipt.usage?.promptTokens !== undefined && receipt.usage.completionTokens !== undefined) {
            usage = { input: receipt.usage.promptTokens, output: receipt.usage.completionTokens };
            Object.assign(response.usage, usage, { totalTokens: usage.input + usage.output });
          }
        },
        observe,
      )
        .catch((error) => {
          if (settled) throw new DirectorIssue('已收到模型回执，但回复流未正常结束。本步未修改工程。');
          if (!signal.aborted && disposition(error) !== 'unknown') {
            settled = true;
            unavailableAction = toolProblem(error) === 'tool_calls.undeclared';
          }
          throw error;
        })
        .finally(async () => {
          // Keep a real terminal receipt even if cleanup or later proposal checks fail.
          if (!settled) return;
          await afterCall(usage, signal, unavailableAction).catch((e) => {
            throw new DirectorIssue(e.message);
          });
        });
      signal.throwIfAborted();
      if (output.finishReason === 'length')
        throw new DirectorIssue('模型回复过长，未执行这一步。请缩小本次修改范围。');
      if (output.finishReason === 'content-filter')
        throw new DirectorIssue('模型未能处理本次内容，未执行这一步。');
      const calls = output.items.filter((item) => item.type === 'tool-call');
      if (!calls.length) throw new DirectorIssue('制作助手没有选择操作，已保留上一步。');
      if (calls.length > 1)
        throw new DirectorIssue('模型同时提出多个操作，本步均未执行。请从上一步继续，每次只做一项修改。');
      for (const item of output.items) {
        if (item.type === 'tool-call') {
          const call = item.toolCall;
          const tool = tools.find((t) => t.name === call.name);
          const args = call.arguments;
          if (
            !tool ||
            !args ||
            typeof args !== 'object' ||
            Array.isArray(args) ||
            !compile(tool.inputSchema).check(args)
          )
            throw new DirectorIssue('模型给出的工具或参数不符合要求，本步未执行。请从上一步继续。');
          response.content.push({
            type: 'toolCall',
            name: call.name,
            id: call.id,
            arguments: args as JsonObject,
          });
        } else if (item.type === 'text') {
          response.content.push(item);
        } else if (item.type === 'reasoning-continuity') {
          response.content.push({
            type: 'thinking',
            thinking: '',
            redacted: true,
            thinkingSignature: JSON.stringify(item.carrier),
          });
        }
      }
      response.stopReason = 'toolUse';
      events.push({ type: 'done', reason: response.stopReason, message: response });
    };
    const start = async () => {
      if (busy) throw new DirectorIssue('上一步制作仍在进行，请等待结果。');
      busy = true;
      try {
        events.push({ type: 'start', partial: response });
        await step();
      } finally {
        busy = false;
      }
    };
    void start().catch((error) => {
      response.content = [];
      response.stopReason = signal.aborted ? 'aborted' : 'error';
      response.errorMessage = signal.aborted ? '制作已停止。' : failureMessage(error);
      events.push({ type: 'error', reason: response.stopReason, error: response });
    });
    return events;
  };
  models.setProvider({
    id: selected.provider,
    name: 'Nimi',
    auth: {
      apiKey: { name: 'Nimi', resolve: async () => (scope.signal.aborted ? undefined : { auth: {} }) },
    },
    getModels: () => [selected],
    stream,
    streamSimple: stream,
  });
  return { models, model: { provider: selected.provider, modelId: selected.id } };
}
