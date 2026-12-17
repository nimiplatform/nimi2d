import type { NimiAppScope } from '@nimiplatform/app-shell';
import { z } from 'zod';
import { sha256 } from '../glb';
import { Archive, encode } from '../storage';

export function generationMode(current?: { id: string; name: string }, completedFor?: string) {
  return {
    initial: !current,
    notice: current ? '正在编辑「' + current.name + '」。生成结果只保留为候选，不会自动替换当前工程。' : '',
    clearCompletion: !!completedFor && completedFor !== current?.id,
  };
}

const prefix = 'rig/requests/';
export const requestPath = (id: string) => prefix + id + '.json';
const slotId = 'illustrate';
const mime = 'image/svg+xml';
const recipe = `Create one layered, editable SVG of the person in the reference. Keep the proportions, face, pose, and wardrobe.
Transparent 864 by 1152 canvas. Front-facing full figure with visible separation of arms. Complete the skin behind the hair, eyes and mouth, neck under the chin, shoulders under sleeves and torso under clothes. Overlap the joints.
Static path, rect, circle, ellipse, polygon, linearGradient, radialGradient and clipPath only. No styles, images, scripts, text, use or external URLs. Use presentation attributes. All visible marks must be under named g elements.
Give each part a distinct id in back-to-front order: back_hair, leg_R, leg_L, arm_R, arm_L, sleeve_R, sleeve_L, body_inner, shirt, collar, ear_R, ear_L, face_base, eye_R_sclera, eye_R_iris, eye_R_highlight, eye_R_lashes, eye_L_sclera, eye_L_iris, eye_L_highlight, eye_L_lashes, brow_R, brow_L, nose, mouth_closed, hair_bangs. L means character's left, viewer's right.
Add three opacity="0" alternate groups with actual aligned art for eye_R_closed, eye_L_closed and mouth_open. Never draw facial features on face_base. Keep neck skin separate from fabric.
Additional art direction: `;

const request = z.strictObject({
  id: z.uuid(),
  revision: z.string().min(1),
  provider: z.string(),
  reference: z.string(),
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
  if (!image.supportedOutputFormats.includes('svg'))
    throw new Error('当前模型不支持 SVG 输出，请更换绘图模型');
  const roles = profile.inputRoles.filter(
    (r) =>
      r.mediaKind === 'image' &&
      r.carrierMode !== 'https_url_only' &&
      r.maxItems !== 0 &&
      (!r.acceptedMimeTypes.length || r.acceptedMimeTypes.includes('image/png')),
  );
  const role = roles.some((r) => r.role === 'reference')
    ? 'reference'
    : roles.some((r) => r.role === 'source')
      ? 'source'
      : undefined;
  if (!role) throw new Error('当前模型不支持本地 PNG 参考图');
  const provider =
    resource.oneofKind === 'local'
      ? '本机 · ' + resource.local.label
      : resource.oneofKind === 'cloud'
        ? '云端 · ' + resource.cloud.target.label
        : '外部执行器 · ' + resource.external.target.displayName;
  return {
    provider,
    revision: config.revision,
    role: role as 'reference' | 'source',
    limit: image.maxTotalInputBytes,
    size:
      image.supportedSizes.find((s) => s === '864x1152') ||
      image.supportedSizes.find((s) => s !== 'auto') ||
      '',
  };
}
export type Choice = Awaited<ReturnType<typeof describe>>;
export async function submit(
  scope: NimiAppScope,
  choice: Choice,
  png: Blob,
  instruction: string,
  signal: AbortSignal,
  onPersist: (r: Request) => void,
) {
  const { storage, ai } = scope.client;
  if (choice.limit && png.size > choice.limit) throw new Error('参考图超过该模型的输入上限');
  const next = await describe(scope);
  if (JSON.stringify(next) !== JSON.stringify(choice))
    throw new Error('绘图配置已更改，请重新核对模型与费用');
  signal.throwIfAborted();
  const ref = await ai.artifacts.uploadStream({ body: png, mimeType: 'image/png', signal });
  signal.throwIfAborted();
  const r: Request = {
    id: crypto.randomUUID(),
    revision: choice.revision,
    provider: choice.provider,
    reference: ref.artifactId,
    instruction,
    time: Date.now(),
  };
  await storage.assets.write({
    relativePath: requestPath(r.id),
    body: encode(r),
    mediaType: 'application/json',
  });
  signal.throwIfAborted();
  onPersist(r);
  signal.throwIfAborted();
  const { job } = await ai.scenarioJobs.submit(
    {
      type: 'image-generate',
      inputs: [{ role: choice.role, mediaKind: 'image', ref: { artifactId: r.reference } }],
      prompt: recipe + instruction,
      negativePrompt: '',
      n: 1,
      size: choice.size,
      aspectRatio: '',
      quality: '',
      style: '',
      outputFormat: 'svg',
    },
    { clientSubmissionId: r.id, selection: { slotId, expectedRevision: r.revision } },
  );
  return { job, request: r };
}

export async function requests(scope: NimiAppScope) {
  const paths = [];
  let cursor = '';
  do {
    const page = await scope.client.storage.assets.list({ prefix, ...(cursor ? { cursor } : {}) });
    paths.push(...page.assets);
    cursor = page.nextCursor;
  } while (cursor);
  return paths.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const candidatePath = (id: string) => 'rig/candidates/' + id + '.svg';
export async function storeResult(scope: NimiAppScope, id: string, svg: Uint8Array<ArrayBuffer>) {
  const storage = scope.client.storage.assets;
  const relativePath = candidatePath(id);
  const sha = 'sha256:' + (await sha256(svg));
  try {
    const stored = await storage.write({ relativePath, body: svg, mediaType: mime });
    if (stored.sha256 !== sha) throw new Error('候选原稿校验失败');
  } catch (e) {
    const stored = await new Archive(storage).read(relativePath).catch(() => null);
    if (stored?.digest !== sha) throw e;
  }
}

export async function recover(scope: NimiAppScope, path: string) {
  const { bytes } = await new Archive(scope.client.storage.assets).read(path);
  const r = request.parse(JSON.parse(new TextDecoder().decode(bytes)));
  if (requestPath(r.id) !== path) throw new Error('找回的作业身份不一致');
  const storage = scope.client.storage.assets;
  const local = candidatePath(r.id);
  const { assets } = await storage.list({ prefix: local });
  if (assets.some((asset) => asset.relativePath === local)) {
    const { bytes } = await new Archive(storage).read(local);
    return { r, svg: bytes, job: undefined };
  }
  const { job } = await scope.client.ai.scenarioJobs.lookupSubmission(r.id);
  return { r, job, svg: undefined };
}

export type ArtworkJob = Awaited<ReturnType<typeof submit>>['job'];
const pending = (job: ArtworkJob) => ['submitted', 'queued', 'running'].includes(job.status);

const unconfirmed = '取消未获确认，作业可能仍在运行或计费，请按原请求核对。';
function stopMessage(job: ArtworkJob) {
  if (job.status === 'completed') return '作业已完成，请按原请求找回结果并核对实际费用。';
  if (job.status === 'failed' || job.status === 'timeout')
    return '作业失败或超时，请按原请求核对结果和实际费用。';
  if (job.stopOutcome === 'not-dispatched') return '已取消，任务尚未发往绘图服务。';
  if (job.stopOutcome === 'confirmed') return '绘图服务已确认取消，请核对已产生的费用。';
  return unconfirmed;
}

// Only an explicit stop reaches this path. If the submit receipt was
// lost, resolve the persisted identity without issuing a second request.
export async function cancelArtwork(scope: NimiAppScope, submissionId: string, known?: ArtworkJob) {
  const jobs = scope.client.ai.scenarioJobs;
  try {
    scope.signal.throwIfAborted();
    const job = known ?? (await jobs.lookupSubmission(submissionId)).job;
    if (!pending(job) || !job.jobId) return stopMessage(job);
    scope.signal.throwIfAborted();
    return stopMessage((await jobs.cancel(job.jobId, 'Stopped artwork generation')).job);
  } catch {
    return unconfirmed;
  }
}

export async function result(
  scope: NimiAppScope,
  job: ArtworkJob,
  signal: AbortSignal,
  progress: (value: string) => void,
) {
  const { scenarioJobs, artifacts } = scope.client.ai;
  if (pending(job)) {
    if (!job.jobId) throw new Error('提交结果不明，请按原请求找回');
    const events = await scenarioJobs.subscribe(job.jobId);
    let detached = false;
    const stop = () => {
      if (detached) return;
      detached = true;
      void events.cancel().catch(() => {});
    };
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', stop, { once: true });
      job = (await scenarioJobs.get(job.jobId)).job;
      signal.throwIfAborted();
      if (pending(job))
        for await (const event of events) {
          signal.throwIfAborted();
          job = event.job;
          progress('正在制作 · ' + job.progressPercent + '%');
          if (!pending(job)) break;
        }
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
  }
  signal.throwIfAborted();
  if (job.status === 'canceled') throw new Error(stopMessage(job));
  if (job.status !== 'completed')
    throw new Error([job.status, job.reasonCode, job.reasonDetail].filter(Boolean).join(' · '));
  const primary = job.artifacts.find((a) => a.mimeType === mime && a.artifactRole !== 'preview');
  if (!primary) throw new Error('作业结束，未收到分层 SVG');
  const art = await artifacts.read(primary.artifactId);
  if (art.mimeType !== mime || art.bytes.length !== art.sizeBytes)
    throw new Error('作业结果类型错误或不完整');
  return new Uint8Array(art.bytes);
}
