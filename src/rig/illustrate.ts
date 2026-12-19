import type { NimiAppScope } from '@nimiplatform/app-shell';
import { z } from 'zod';
import { Archive, encode } from '../storage';

export function generationMode(current?: { id: string; name: string }, completedFor?: string) {
  return {
    initial: !current,
    notice: current ? '正在编辑「' + current.name + '」。生成结果只保留为候选，不会自动替换当前工程。' : '',
    clearCompletion: !!completedFor && completedFor !== current?.id,
  };
}

export type Format = 'png' | 'svg';
export type RequestKind = Format | 'patch';
const folders = { svg: 'rig/requests/', png: 'rig/maps/', patch: 'rig/patches/' } as const;
export const requestPath = (id: string, kind: RequestKind = 'svg') => folders[kind] + id + '.json';
export function requestKind(path: string): RequestKind {
  if (path.startsWith(folders.patch)) return 'patch';
  if (path.startsWith(folders.png)) return 'png';
  if (path.startsWith(folders.svg)) return 'svg';
  throw new Error('找回的作业身份不一致');
}
const slotId = 'illustrate';
const media = { svg: 'image/svg+xml', png: 'image/png', patch: 'image/png' } as const;
const request = z.strictObject({
  id: z.uuid(),
  revision: z.string().min(1),
  provider: z.string(),
  reference: z.string().min(1),
  mask: z.string().min(1).optional(),
  instruction: z.string(),
  time: z.number(),
});
export type Request = z.infer<typeof request>;
export async function describe(scope: NimiAppScope) {
  const config = await scope.client.aiConfig.get({ slotId });
  const effective = config.effectiveSelections.find((s) => s.capabilityContract === 'image.generate');
  const profile = effective?.capabilityProfile,
    resource = effective?.resource;
  if (!resource || effective?.state !== 'ready' || profile?.detail?.oneofKind !== 'image') {
    throw new Error('请在 Nimi 中选择可用的绘图模型');
  }
  const image = profile.detail.image;
  const formats = (['png', 'svg'] as const).filter((f) => image.supportedOutputFormats.includes(f));
  if (!formats.length) throw new Error('请选择能生成 PNG 分区图或分层 SVG 的绘图模型。');
  const roles = profile.inputRoles.filter(
    (r) =>
      r.mediaKind === 'image' &&
      (r.carrierMode === 'artifact_only' || r.carrierMode === 'artifact_or_https_url') &&
      (r.minItems ?? 0) <= 1 &&
      r.maxItems !== 0 &&
      (!r.acceptedMimeTypes.length || r.acceptedMimeTypes.includes('image/png')),
  );
  const source = roles.find((r) => r.role === 'source');
  const reference = roles.find((r) => r.role === 'reference');
  const base = reference ?? source;
  if (!base) throw new Error('当前模型不支持本地 PNG 参考图');
  const mask = roles.find((r) => r.role === 'mask');
  // A patch is exactly two owned artifacts. Do not infer mask support
  // from a provider name, or turn an ordinary reference into a mask.
  const paired = [source, reference].find(
    (r) => r && profile.inputRoles.every((other) => !other.minItems || other === r || other === mask),
  );
  const provider =
    resource.oneofKind === 'local'
      ? '本机 · ' + resource.local.label
      : resource.oneofKind === 'cloud'
        ? '云端 · ' + resource.cloud.target.label
        : '外部执行器 · ' + resource.external.target.displayName;
  return {
    provider,
    revision: config.revision,
    role: base.role as 'reference' | 'source',
    ...(base.maxItemBytes !== undefined && { itemLimit: base.maxItemBytes }),
    ...(mask && paired && formats.includes('png') && image.maxN !== 0
      ? {
          mask: {
            role: paired.role as 'source' | 'reference',
            baseLimit: paired.maxItemBytes,
            limit: mask.maxItemBytes,
          },
        }
      : {}),
    limit: image.maxTotalInputBytes,
    formats,
    sizes: image.supportedSizes,
    ratios: image.supportedAspectRatios ?? [],
  };
}
export type Choice = Awaited<ReturnType<typeof describe>>;

export function canvasOptions(choice: Pick<Choice, 'sizes' | 'ratios'>, width: number, height: number) {
  const ratios = choice.ratios
    .map((value) => ({ value, ratio: value.split(':').map(Number) }))
    .filter((x) => x.ratio.length === 2 && x.ratio.every((n) => n > 0));
  const options = choice.sizes
    .map((value) => ({ value, ratio: value.split('x').map(Number) }))
    .filter((x) => x.ratio.length === 2 && x.ratio.every((n) => n > 0));
  const distance = (x: { ratio: number[] }) =>
    Math.abs(Math.log((x.ratio[0] * height) / (x.ratio[1] * width)));
  const nearest = (set: typeof options) => set.sort((a, b) => distance(a) - distance(b))[0];
  return {
    size:
      nearest(options)?.value ??
      choice.sizes.find((s) => s === '1K') ??
      choice.sizes.find((s) => s !== 'auto') ??
      '',
    aspectRatio: nearest(ratios)?.value ?? '',
  };
}

export async function pngSize(blob: Blob) {
  if (blob.type !== 'image/png' || blob.size < 33) throw new Error('请选择完整的 PNG 文件。');
  const header = new DataView(await blob.slice(0, 24).arrayBuffer());
  if (
    header.getUint32(0) !== 0x89504e47 ||
    header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452
  )
    throw new Error('PNG 文件格式错误。');
  return { width: header.getUint32(16), height: header.getUint32(20) };
}

// Confirm the caller's canvas frame from the two IHDRs before either upload.
async function checkPatchInput(blob: Blob, dimensions: { w: number; h: number }, limit?: number) {
  if (limit && blob.size > limit) throw new Error('底图或蒙版超过该模型的输入上限。');
  const { width, height } = await pngSize(blob);
  if (
    dimensions.w <= 0 ||
    dimensions.h <= 0 ||
    width !== dimensions.w ||
    height !== dimensions.h
  )
    throw new Error('底图、蒙版和所选画布尺寸必须相同。');
}

export async function submit(
  scope: NimiAppScope,
  choice: Choice,
  png: Blob,
  instruction: string,
  signal: AbortSignal,
  onPersist: (r: Request) => unknown,
  format: Format = 'svg',
  dimensions = { w: 864, h: 1152 },
  mask?: Blob,
) {
  if (!choice.formats.includes(format))
    throw new Error('当前绘图模型不支持 ' + format.toUpperCase() + ' 输出。');
  const { storage, ai } = scope.client;
  if (choice.limit && png.size + (mask?.size ?? 0) > choice.limit)
    throw new Error('图片总大小超过该模型的输入上限。');
  if (!mask && choice.itemLimit && png.size > choice.itemLimit)
    throw new Error('参考图超过绘图模型的单张大小上限。');
  signal.throwIfAborted();
  let role = choice.role;
  if (mask) {
    if (format !== 'png' || !choice.mask) throw new Error('当前绘图配置不支持带蒙版的 PNG 补画。');
    role = choice.mask.role;
    await Promise.all([
      checkPatchInput(png, dimensions, choice.mask.baseLimit),
      checkPatchInput(mask, dimensions, choice.mask.limit),
    ]);
    signal.throwIfAborted();
  }
  const next = await describe(scope);
  if (JSON.stringify(next) !== JSON.stringify(choice))
    throw new Error('绘图配置已更改，请重新核对模型与费用');
  signal.throwIfAborted();
  const ref = await ai.artifacts.uploadStream({ body: png, mimeType: 'image/png', signal });
  signal.throwIfAborted();
  const stencil = mask
    ? await ai.artifacts.uploadStream({ body: mask, mimeType: 'image/png', signal })
    : undefined;
  signal.throwIfAborted();
  const r: Request = {
    id: crypto.randomUUID(),
    revision: choice.revision,
    provider: choice.provider,
    reference: ref.artifactId,
    ...(stencil ? { mask: stencil.artifactId } : {}),
    instruction,
    time: Date.now(),
  };
  await new Archive(storage.assets).write(requestPath(r.id, mask ? 'patch' : format), encode(r));
  signal.throwIfAborted();
  await onPersist(r);
  signal.throwIfAborted();
  const { job } = await ai.scenarioJobs.submit(
    {
      type: 'image-generate',
      inputs: [
        { role, mediaKind: 'image', ref: { artifactId: r.reference } },
        ...(r.mask
          ? [{ role: 'mask' as const, mediaKind: 'image' as const, ref: { artifactId: r.mask } }]
          : []),
      ],
      prompt: instruction,
      negativePrompt: '',
      n: 1,
      ...canvasOptions(choice, dimensions.w, dimensions.h),
      quality: '',
      style: '',
      outputFormat: format,
    },
    { clientSubmissionId: r.id, selection: { slotId, expectedRevision: r.revision } },
  );
  return { job, request: r };
}

export async function requests(scope: NimiAppScope) {
  const archive = new Archive(scope.client.storage.assets);
  const paths = (await Promise.all(Object.values(folders).map((prefix) => archive.list(prefix))))
    .flat()
    .filter((a) => a.relativePath.endsWith('.json'));
  return paths.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const candidatePath = (id: string, kind: RequestKind) =>
  kind === 'patch' ? folders.patch + id + '.png' : 'rig/candidates/' + id + '.' + kind;
// A review only uses the exact local image that was already delivered.
// It cannot look up or resubmit the earlier drawing.
export async function savedDrawing(
  scope: NimiAppScope,
  kind: 'png' | 'patch',
  requestId: string,
  digest: string,
) {
  const id = z.uuid().parse(requestId);
  const archive = new Archive(scope.client.storage.assets);
  const label = kind === 'patch' ? '睁眼补画' : '分区图';
  const [job, result] = await Promise.all([
    archive.read(requestPath(id, kind)),
    archive.read(candidatePath(id, kind)),
  ]).catch(() => {
    throw new Error('无法读取这次的' + label + '。请核对本机存档。');
  });
  const r = request.parse(JSON.parse(new TextDecoder().decode(job.bytes)));
  if (r.id !== id || !!r.mask !== (kind === 'patch') || result.digest !== 'sha256:' + digest)
    throw new Error('已保存的' + label + '与制作记录不符。请重新核对。');
  return result.bytes;
}

export async function storeResult(
  scope: NimiAppScope,
  id: string,
  bytes: Uint8Array<ArrayBuffer>,
  kind: RequestKind = 'svg',
) {
  await new Archive(scope.client.storage.assets).write(
    candidatePath(id, kind),
    bytes,
    undefined,
    undefined,
    media[kind],
  );
}

export async function recover(scope: NimiAppScope, path: string, format: RequestKind = requestKind(path)) {
  const { bytes } = await new Archive(scope.client.storage.assets).read(path);
  const r = request.parse(JSON.parse(new TextDecoder().decode(bytes)));
  if ((format === 'patch') !== !!r.mask || requestPath(r.id, format) !== path)
    throw new Error('找回的作业身份不一致');
  const storage = scope.client.storage.assets;
  const local = candidatePath(r.id, format);
  const { assets } = await storage.list({ prefix: local });
  if (assets.some((asset) => asset.relativePath === local)) {
    const { bytes } = await new Archive(storage).read(local);
    return { r, bytes, job: undefined };
  }
  const { job } = await scope.client.ai.scenarioJobs.lookupSubmission(r.id);
  return { r, job, bytes: undefined };
}

export type ArtworkJob = Awaited<ReturnType<typeof submit>>['job'];
const pending = (job: ArtworkJob) => ['submitted', 'queued', 'running'].includes(job.status);

function waiting(job: ArtworkJob, label: string) {
  const stage =
    job.status === 'submitted' ? '已提交，等待处理' : job.status === 'queued' ? '正在排队' : '正在' + label;
  const { progressPercent: percent, progressCurrentStep: step, progressTotalSteps: total } = job;
  if (percent > 0 && percent < 100) return stage + ' · ' + percent + '%';
  if (job.status === 'running' && percent === 100) return '正在等待' + label + '结果…';
  if (step > 0 && step < total) return stage + ' · 第 ' + step + ' 步，共 ' + total + ' 步';
  return stage + '…';
}

// Provider detail, upstream messages and identifiers can contain private inputs.
// Only known SDK reason tokens and numeric HTTP statuses belong in diagnostics.
const remedies: Record<string, string> = {
  'ai-provider-rate-limited': '绘图服务暂时限流，请核对用量后再决定是否继续。',
  'ai-provider-unavailable': '绘图服务暂不可用，请检查模型连接。',
  'ai-provider-auth-failed': '绘图服务认证失败，请在 Nimi 中检查模型凭据。',
  'ai-model-not-ready': '绘图模型尚未就绪，请在 Nimi 中检查模型状态。',
  'ai-input-invalid': '绘图服务未接受输入，请核对参考图和制作要求。',
  'ai-output-invalid': '绘图服务没有返回可用的结果。',
  'ai-content-filter-blocked': '绘图服务未接受本次内容，请检查参考图和制作要求。',
  'ai-provider-timeout': '绘图服务响应超时，请先查找原请求。',
};
export class ArtworkIssue extends Error {
  constructor(
    message: string,
    readonly diagnostic: string,
    readonly invalidOutput = false,
    readonly terminal?: 'failed' | 'canceled',
    readonly inputLimit = false,
    readonly referenceScale?: number,
  ) {
    super(message);
  }
}
function jobIssue(job: ArtworkJob, message?: string, label = '分层') {
  const reason = Object.hasOwn(remedies, job.reasonCode) ? job.reasonCode : '';
  const status = job.diagnostic?.upstreamStatus;
  const http = status && Number.isInteger(status) && status >= 100 && status <= 599 ? 'HTTP ' + status : '';
  // A timeout, lost acknowledgement or damaged download cannot settle
  // the paid request. Only the original service job can establish failure.
  let terminal: ArtworkIssue['terminal'];
  if (job.jobId && job.interruption?.resubmitDisposition !== 'outcome-uncertain') {
    if (job.status === 'failed') terminal = 'failed';
    if (
      job.status === 'canceled' &&
      (job.stopOutcome === 'confirmed' || job.stopOutcome === 'not-dispatched')
    )
      terminal = 'canceled';
  }
  // Never display provider text. Only a confirmed context rejection
  // justifies changing the reference used for a future partition.
  const inputLimit =
    terminal === 'failed' &&
    reason === 'ai-input-invalid' &&
    job.diagnostic?.layer === 'upstream_or_engine' &&
    status === 400 &&
    /\binput token count exceeds the maximum number of tokens allowed\b/i.test(
      job.diagnostic.upstreamMessage,
    );
  // Counts are not a conversion between tokens and pixels. For a large
  // overrun use the reported budget fraction as a conservative side-length
  // cap on the one permitted smaller guide. Limit the extra reduction to
  // one more halving so even an extreme count can't turn it into one pixel.
  const counts = inputLimit && job.diagnostic.upstreamMessage.match(
    /input token count exceeds the maximum number of tokens allowed\s*\(([1-9]\d{0,9})\)\s*;\s*input token count:\s*([1-9]\d{0,9})(?=\s|$|\.(?:\s|$))/i,
  );
  const referenceScale = counts && Number(counts[2]) > Number(counts[1])
    ? Math.max(0.25, Math.min(0.5, Number(counts[1]) / Number(counts[2])))
    : undefined;
  return new ArtworkIssue(
    message ??
      (inputLimit ? '绘图服务报告输入超过上限。原画已保留。' : remedies[reason]) ??
      label + (job.status === 'timeout' ? '超时，请先查找原请求。' : '失败，请检查绘图模型和参考图。'),
    [job.status, reason, http].filter(Boolean).join(' · '),
    terminal === 'failed' && job.reasonCode === 'ai-output-invalid',
    terminal,
    inputLimit,
    referenceScale,
  );
}

const unconfirmed = '取消未获确认，作业可能仍在运行或计费，请按原请求核对。';
function stopMessage(job: ArtworkJob) {
  if (job.status === 'completed') return '绘图服务已完成处理，请按原请求取回并检查结果，核对实际费用。';
  if (job.status === 'failed' || job.status === 'timeout')
    return '作业失败或超时，请按原请求核对结果和实际费用。';
  if (job.stopOutcome === 'not-dispatched') return '已取消，任务尚未发往绘图服务。';
  if (job.stopOutcome === 'confirmed') return '绘图服务已确认取消，请核对已产生的费用。';
  return unconfirmed;
}

// Only an explicit stop reaches this path. If the submit receipt was
// lost, resolve the persisted identity without issuing a second request.
export async function cancelArtwork(
  scope: NimiAppScope,
  submissionId: string,
  known?: ArtworkJob,
  settle?: (issue: ArtworkIssue) => Promise<unknown>,
) {
  const jobs = scope.client.ai.scenarioJobs;
  let job: ArtworkJob;
  try {
    scope.signal.throwIfAborted();
    job = known ?? (await jobs.lookupSubmission(submissionId)).job;
    if (pending(job) && job.jobId) {
      scope.signal.throwIfAborted();
      const id = job.jobId;
      job = (await jobs.cancel(id, 'Stopped artwork generation')).job;
      if (job.jobId !== id) return unconfirmed;
    }
  } catch {
    return unconfirmed;
  }
  const issue = jobIssue(job, job.status === 'canceled' ? stopMessage(job) : undefined);
  if (issue.terminal && settle) {
    scope.signal.throwIfAborted();
    try {
      await settle(issue);
    } catch {
      return issue.message + ' 本机记录未确认保存，请重新打开核对。';
    }
  }
  return issue.terminal ? issue.message : stopMessage(job);
}

export async function result(
  scope: NimiAppScope,
  job: ArtworkJob,
  signal: AbortSignal,
  progress: (value: string) => void,
  format: RequestKind = 'svg',
) {
  const mime = media[format];
  const label = format === 'patch' ? '补画' : '分层';
  const { scenarioJobs, artifacts } = scope.client.ai;
  signal.throwIfAborted();
  if (pending(job)) {
    const id = job.jobId;
    if (!id) throw jobIssue(job, '未取得' + label + '回执，请从「找回原始分层稿」查找原请求。');
    let last = '';
    function observe(next: ArtworkJob) {
      signal.throwIfAborted();
      if (next.jobId !== id) throw jobIssue(job, label + '回执不匹配，请从「找回原始分层稿」查找原请求。');
      job = next;
      if (!pending(job)) return;
      const text = waiting(job, label);
      if (text !== last) progress(text);
      last = text;
    }
    observe(job);
    const events = await scenarioJobs.subscribe(id);
    let detached = false;
    const stop = () => {
      if (detached) return;
      detached = true;
      void events.cancel().catch(() => {});
    };
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', stop, { once: true });
      observe((await scenarioJobs.get(id)).job);
      if (pending(job))
        for await (const event of events) {
          observe(event.job);
          if (!pending(job)) break;
        }
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
  }
  signal.throwIfAborted();
  if (job.status === 'canceled') throw jobIssue(job, stopMessage(job));
  if (pending(job)) throw jobIssue(job, label + '结果尚未确认，请从「找回原始分层稿」查找原请求。');
  if (job.status !== 'completed') throw jobIssue(job, undefined, label);
  const primary = job.artifacts.find((a) => a.mimeType === mime && a.artifactRole !== 'preview');
  if (!primary)
    throw jobIssue(
      job,
      '未收到 ' + (format === 'patch' ? 'PNG' : format.toUpperCase()) + ' 主文件，请检查绘图模型的输出格式。',
    );
  progress('正在读取' + label + '结果…');
  const art = await artifacts.read(primary.artifactId);
  signal.throwIfAborted();
  if (art.mimeType !== mime || !art.sizeBytes || art.bytes.length !== art.sizeBytes)
    throw jobIssue(job, label + '文件格式错误或不完整，请按原请求重新读取。');
  return new Uint8Array(art.bytes);
}
