import type {
  NimiAppScope,
  NimiScopeChangeReason,
  NimiShellRequireRuntimeOptions,
} from '@nimiplatform/app-shell';
import { VRMUtils, type VRM } from '@pixiv/three-vrm';
import { ZodError, type ZodNumber } from 'zod';
import { inspectBody, sha256, type Body } from './glb';
import {
  connectionNotice,
  isDesktopNativeClient,
  isNimiConnectionRequiredError,
} from './nimi-runtime';
import {
  atTime,
  blinkPreviewTime,
  exportMotion,
  posturePreviewTime,
  shareGaze,
  unavailableExpression,
  type ExpressionSupport,
} from './motion';
import { blinkChange, expressionChange, eyeLockChange, insertClip, type Clip } from './timeline';
import { projectTitle } from './library';
import { importBlinks } from './import-blinks';
import { askPartner, PartnerBusy, recoverPartner, WorkEnded, type Partner } from './partner';
import {
  createProject,
  edit,
  travel,
  makeBlink,
  endOf,
  expressionEnd,
  makeExpression,
  faceLabel,
  numericFields,
  removeExpression,
  type Expression,
  type Preset,
  offer,
  hasSuggestion,
  decide,
  remaining,
  preview,
  proposedBlink,
  conflict,
  blinkIssue,
  projectSchema,
  type Motion,
  type Project,
  type Blink,
  type Patch,
  type PartnerReceipt,
  type Suggestion,
  type Decision,
} from './project';
import {
  Stage,
  headEffect,
  lockedGaze,
  loadModel,
  reviewChanges,
  expressionSupport,
  expressionReview,
} from './stage';
import { Archive, encode, type OpenProject } from './storage';
import { MotionView, type MotionCursor, type MotionDraft } from './motion-view';
import { createSuggestionReceiver, receiveSuggestion } from './integration';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => get<HTMLButtonElement>(id);
const input = (id: string) => get<HTMLInputElement>(id);
const select = (id: string) => get<HTMLSelectElement>(id);
const seconds = (ms: number) => (ms / 1000).toFixed(3);
const describe = (op: Patch, m: Motion) => {
  switch (op.kind) {
    case 'lean':
      return '前倾 ' + m.lean + '° → ' + op.value + '°';
    case 'nod':
      return '低头 ' + m.nod + '° → ' + op.value + '°';
    case 'hold': {
      const index = m.blinks.findIndex((b) => b.id === op.id);
      const b = m.blinks[index];
      return b ? `第 ${index + 1} 次眨眼 · ${b.start} ms · 停顿 ${b.hold} → ${op.value} ms` : '原眨眼已移除';
    }
    case 'insert':
      return '在 ' + op.blink.start + ' ms 添加眨眼';
  }
};
// Excluding a nod can change what the remaining lean does to the head.
// Keep each exclusion's reason, and honour an explicit retry of that choice.
export function reviewSelection(
  selected: number[],
  previous: (string | null)[],
  review: (indices: number[]) => (string | null)[],
) {
  const warnings = review(selected);
  for (;;) {
    const kept = selected.filter((i) => !warnings[i] || warnings[i] === previous[i]);
    if (!kept.length || kept.length === selected.length) return { kept, warnings };
    selected = kept;
    const next = review(kept);
    for (const i of kept) warnings[i] = next[i];
  }
}
const action = (title: string, fn: () => void) => {
  const b = document.createElement('button');
  b.textContent = title;
  b.onclick = fn;
  return b;
};
export function notice(text: string, error = false) {
  get('notice').textContent = text;
  get('notice').classList.toggle('error', error);
}
export function report(error: unknown) {
  if (isNimiConnectionRequiredError(error)) {
    notice(error.result.prompted ? '' : connectionNotice(error.result), !error.result.prompted);
    return;
  }
  notice(
    error instanceof ZodError
      ? '输入有误 · ' + error.issues[0].message
      : error instanceof Error
        ? error.message
        : String(error),
    true,
  );
}
function confirm(title: string, message: string) {
  const d = get<HTMLDialogElement>('dialog');
  get('dialogTitle').textContent = title;
  get('dialogBody').textContent = message;
  d.returnValue = 'cancel';
  d.showModal();
  return new Promise<boolean>((resolve) =>
    d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true }),
  );
}
function download(name: string, data: Uint8Array<ArrayBuffer>) {
  const link = document.createElement('a');
  link.download = name;
  link.href = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}
export class RequestForm {
  draft?: MotionDraft;
  message = '';
  failed?: string;
  partner?: Partner;
  archiveCheck?: 'reading' | 'failed';

  // Recover the same session handle and binding even after a list reorder.
  recipient(available: readonly Partner[]) {
    const selected = this.partner;
    if (!selected) return;
    return available.find(
      (p) => p.agentHandle === selected.agentHandle && p.agentBinding === selected.agentBinding,
    );
  }

  async readPending(archive: Pick<Archive, 'outstanding'>, project: Project) {
    this.archiveCheck = 'reading';
    try {
      const pending = await archive.outstanding(project);
      this.archiveCheck = undefined;
      return pending;
    } catch {
      this.archiveCheck = 'failed';
    }
  }
}
export interface MotionHost {
  getScope(): NimiAppScope | null;
  requireScope(options: NimiShellRequireRuntimeOptions, signal?: AbortSignal): Promise<NimiAppScope>;
  isDesktopCarrier(): boolean;
  onPrivateClosed?: () => void;
}
type LocalForm = RequestForm & { view: MotionView; revisit?: boolean };
type Session = OpenProject & {
  body: Body;
  model: VRM;
  support: ExpressionSupport;
  form: LocalForm;
  origin: 'local' | 'managed';
  persisted: boolean;
  lastSaved?: OpenProject;
  bodyBytes?: Uint8Array<ArrayBuffer>;
};

// A shelf selection rechecks both files even if the editor is still mounted.
// An unresolved initial write can also reopen as a candidate at the same digest.
export async function readMotionForOpen(archive: Archive, file: string, active?: OpenProject) {
  const saved = await archive.open(file);
  const data = await archive.body(saved.project.bodySha256);
  if (active?.digest === saved.digest && active.project.current.id === saved.project.current.id) return;
  return { ...saved, data };
}

export function motionQueue(signal: AbortSignal, opened: () => number) {
  let updating = Promise.resolve();
  function enqueue<T>(work: () => Promise<T>) {
    const pending = updating.then(() => {
      signal.throwIfAborted();
      return work();
    });
    updating = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
  function inProject<T>(work: () => Promise<T>) {
    // An edit can change the current revision while this command waits.
    // An open, including reopening the same document, replaces its owner.
    const owner = opened();
    return enqueue(() => {
      if (owner !== opened()) throw new Error('工程已切换，未执行上个工程的操作。');
      return work();
    });
  }
  return { enqueue, inProject };
}

export function createEditor(host: MotionHost, enter: () => void, notifySaved: () => void) {
  const lifetime = new AbortController();
  let currentScope: NimiAppScope | null = host.getScope();
  const activeArchive = (s: NimiAppScope | null = currentScope) =>
    s && !s.signal.aborted ? new Archive(s.client.storage.assets) : null;
  let session: Session | undefined;
  let stage: Stage | undefined;
  let viewed: Motion | undefined;
  let compared: { item: Suggestion; split: boolean } | undefined;
  let gazeTrial: { base: Project['current']; motion: Motion; split: boolean } | undefined;
  let previewTitle = '';
  let selectedExpression = '';
  let selected = '',
    time = 0,
    timelineChoice = 0,
    playing = false,
    frame = 0,
    position = 0,
    opened = 0;
  const promptField = get<HTMLTextAreaElement>('prompt');
  const forms = new Map<string, LocalForm>();
  let task: { form: RequestForm; controller?: AbortController } | undefined;
  const candidateChecks: { review: () => void; controls: () => void }[] = [];
  const viewWarning = document.createElement('p');
  viewWarning.setAttribute('role', 'alert');
  viewWarning.hidden = true;
  document.querySelector('.propertyBody')!.prepend(viewWarning);
  const receipts = new Map<string, PartnerReceipt>();
  const tracking = document.createElement('div');
  get('workState').after(tracking);
  let receiverScope: NimiAppScope | null = null;
  let serve: ReturnType<typeof createSuggestionReceiver> | undefined;
  let sharing: { controller: AbortController; ready: boolean } | undefined;
  let partners: readonly Partner[] = [];
  const { enqueue, inProject } = motionQueue(lifetime.signal, () => opened);
  let opening = 0;
  const current = () => session!.project.current.motion;
  // Keep the latest input visible while previous saves settle. Writes are
  // still serialized and rebased by object ID on the last committed frame.
  let draft: Motion | undefined;
  const displayed = () => draft ?? current();
  const active = () => displayed().blinks.find((b) => b.id === selected)!;
  function run(work: () => Promise<void>) {
    return inProject(work).catch((e) => {
      if (!lifetime.signal.aborted) report(e);
    });
  }
  function updateCrossApp() {
    const crossApp = get('crossApp');
    const desktop = host.isDesktopCarrier();
    crossApp.hidden = !desktop;
    if (!desktop) stopSharing();
  }
  function updateAddress() {
    button('connect').textContent = !sharing ? '接收建议' : sharing.ready ? '停止接收' : '正在连接…';
    get('address').textContent =
      sharing?.ready && session ? session.project.id + ' · 修订 ' + session.project.revision : '';
  }
  function stopSharing() {
    sharing?.controller.abort();
    sharing = undefined;
    updateAddress();
  }
  async function ensurePersisted(s: NimiAppScope): Promise<OpenProject> {
    if (!session) throw new Error('没有打开的动作工程。');
    const archive = new Archive(s.client.storage.assets);
    if (!session.persisted) {
      if (!session.bodyBytes) throw new Error('请重新打开原始 VRM 后再保存到 Nimi。');
      await archive.storeBody(session.bodyBytes);
      const saved = await archive.save(session.project);
      lifetime.signal.throwIfAborted();
      if (!session) throw new Error('工程已关闭。');
      session = {
        ...session,
        ...saved,
        origin: 'managed',
        persisted: true,
        lastSaved: saved,
        bodyBytes: undefined,
      };
      session.form.view.attach(archive);
      saveView(session.form);
      notifySaved();
      motionActions();
      return saved;
    }
    if (session.lastSaved && session.lastSaved.project.revision < session.project.revision) {
      const saved = await archive.save(session.project, session.lastSaved);
      lifetime.signal.throwIfAborted();
      if (!session) throw new Error('工程已关闭。');
      session = { ...session, ...saved, lastSaved: saved };
      session.form.view.attach(archive);
      notifySaved();
      motionActions();
      return saved;
    }
    session.form.view.attach(archive);
    return session.lastSaved ?? { project: session.project, digest: session.digest };
  }
  async function share() {
    if (sharing) {
      stopSharing();
      return;
    }
    if (!session) return;
    if (!host.isDesktopCarrier()) {
      report(new Error('跨应用建议仅在桌面端 Nimi 中可用。'));
      return;
    }
    let s: NimiAppScope;
    try {
      s = await host.requireScope({ feature: '接收其他应用的建议', action: 'partners' }, lifetime.signal);
      if (!isDesktopNativeClient(s.client)) throw new Error('跨应用建议需要本机桌面版本。');
      await enqueue(() => ensurePersisted(s));
    } catch (error) {
      if (!lifetime.signal.aborted) report(error);
      return;
    }
    if (!session || lifetime.signal.aborted || s.signal.aborted) return;
    if (receiverScope !== s || !serve) {
      receiverScope = s;
      serve = createSuggestionReceiver(s);
    }
    const projectId = session.project.id;
    const receiver = { controller: new AbortController(), ready: false };
    sharing = receiver;
    updateAddress();
    const signal = AbortSignal.any([lifetime.signal, s.signal, receiver.controller.signal]);
    const ready = () => {
      receiver.ready = true;
      updateAddress();
    };
    try {
      await serve(signal, ready, (call) =>
        enqueue(async () => {
          signal.throwIfAborted();
          if (!session || session.project.id !== projectId) throw new Error('当前工程已改变。');
          const { project, result } = await receiveSuggestion(session.project, call);
          signal.throwIfAborted();
          if (project !== session.project) await commit(project, true);
          return result;
        }),
      );
    } catch (error) {
      if (!signal.aborted) report(error);
    } finally {
      if (sharing === receiver) stopSharing();
    }
  }
  function pause() {
    if (playing) remember();
    playing = false;
    cancelAnimationFrame(frame);
    button('play').ariaLabel = button('play').textContent = '播放';
  }
  function draw(preview?: Motion) {
    if (!session || !stage) return;
    const m = preview ?? viewed ?? displayed();
    time = Math.min(time, m.duration);
    const baseline = input('split').checked
      ? viewed
        ? current()
        : session.project.original.motion
      : undefined;
    get('splitLabel').hidden = !baseline;
    get('splitLabel').textContent = viewed ? '左 · 当前    右 · 对照' : '左 · 原版    右 · 当前';
    const f = stage.show(
      m,
      time,
      +input('happy').value,
      +input('aa').value,
      input('protect').checked,
      baseline,
    );
    // The locked eye curve keeps its own entry and return times. Report
    // the displayed frame, including transient edits and the compared take.
    if (m.locked) {
      const { warning, text } = lockedGaze(f ?? atTime(session.body, m, time));
      const gaze = get('gaze');
      gaze.classList.toggle('warn', warning);
      if (gaze.textContent !== text) gaze.textContent = text;
    }
    get('clock').textContent = seconds(time) + ' / ' + seconds(m.duration) + ' s';
    const scrub = input('scrub');
    scrub.value = String(time);
    get('playhead').style.left = (100 * time) / m.duration + '%';
    scrub.ariaValueText = scrub.value + ' 毫秒';
    if (f && !get('telemetry').hidden)
      get('telemetry').textContent =
        '前倾 ' +
        f.spine.toFixed(1) +
        '°   ·   眨眼形变 ' +
        Math.round(f.blinkMorph * 100) +
        '%   ·   笑容形变 ' +
        Math.round(f.happyMorph * 100) +
        '%   ·   张口形变 ' +
        Math.round(f.aaMorph * 100) +
        '%   ·   注视偏差 ' +
        Math.abs(f.error).toFixed(2) +
        '°';
  }
  function seek(ms: number, scrubbing = false) {
    timelineChoice++;
    pause();
    time = ms;
    draw();
    remember(scrubbing);
  }
  function previewPosture(m: Motion) {
    pause();
    if (!timelineChoice) time = posturePreviewTime(m);
    draw(m);
    remember(true);
  }
  function play(until?: number) {
    if (playing) {
      pause();
      return;
    }
    if (!session) return;
    timelineChoice++;
    const m = viewed ?? displayed();
    const end = until ?? m.duration;
    if (time >= m.duration) time = 0;
    playing = true;
    button('play').ariaLabel = button('play').textContent = '暂停';
    let last = performance.now();
    function tick(now: number) {
      time = Math.min(end, time + Math.max(0, now - last) * Number(select('speed').value));
      last = now;
      draw();
      if (time >= end) pause();
      else frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }
  function load(work: (ticket: number) => Promise<void>) {
    const ticket = ++opening;
    button('motionTab').disabled = get('motion').inert = true;
    notice('正在打开动作…');
    void enqueue(async () => {
      if (ticket === opening) await work(ticket);
    })
      .catch((e) => {
        if (ticket === opening && !lifetime.signal.aborted) report(e);
      })
      .finally(() => {
        if (ticket === opening) button('motionTab').disabled = get('motion').inert = false;
      });
  }
  function open(file: string) {
    load(async (ticket) => {
      const s = await host.requireScope({ feature: '打开动作工程', action: 'storage' }, lifetime.signal);
      const archive = new Archive(s.client.storage.assets);
      const saved = await readMotionForOpen(archive, file, session?.persisted ? session.lastSaved ?? session : undefined);
      if (ticket !== opening) return;
      const project = saved?.project ?? session!.project;
      const form = forms.get(project.id);
      form?.view.attach(archive);
      let latest = await form?.view.reopen(project);
      if (ticket !== opening) return;
      if (latest && form?.view.unsaved) {
        const replace = await confirm(
          '读取「' + projectTitle(project.name) + '」保存的草稿和选择？',
          '确认会丢弃这个窗口未保存的草稿、勾选和编辑位置。点「返回」可查看未保存的内容。',
        );
        if (ticket !== opening) return;
        if (!replace) latest = undefined;
      }
      if (saved) return mount(saved.project, saved.data, ticket, saved.digest, latest, s);
      if (!session) return;
      if (latest) {
        Object.assign(session.form, latest);
        restorePosition(session);
      } else {
        enter();
        showViewWarning(session.form);
      }
      if (session.form.archiveCheck === 'failed') await checkPending();
    });
  }
  function pick(transfer?: Project) {
    const files = input('files');
    files.value = '';
    files.accept = '.vrm';
    files.multiple = false;
    files.onchange = () => {
      const set = [...(files.files ?? [])];
      files.value = '';
      if (set.length) importFiles(set, false, transfer);
    };
    files.click();
  }
  function importFiles(set: File[], importProject = true, transfer?: Project) {
    load(async (ticket) => {
      const model = set.find((f) => /\.vrm$/i.test(f.name)),
        doc = set.find((f) => /\.json$/i.test(f.name));
      if (!model || set.length !== (importProject ? 2 : 1) || (importProject && !doc))
        throw new Error('请同时选择工程 JSON 和原始 VRM，或选择一个 .nrig 工程。');
      if (model.size > 64 * 1024 * 1024 || (doc && doc.size > 64 * 1024 * 1024))
        throw new Error('最大文件大小为 64 MiB。');
      notice('正在打开角色…');
      const bytes = new Uint8Array(await model.arrayBuffer());
      const project = doc
        ? { ...projectSchema.parse(JSON.parse(await doc.text())), id: crypto.randomUUID() }
        : createProject(model.name.replace(/\.vrm$/i, ''), await sha256(bytes), transfer?.current.motion);
      if (transfer && (session?.project !== transfer || viewed))
        throw new Error('当前动作已改变，请重新选择。');
      await mount(project, bytes, ticket);
    });
  }
  type Track = MotionCursor['track'];
  let track: Track = 'body';
  let activePanel: MotionCursor['panel'] = 'inspect';
  let editPosition: (MotionCursor & { timelineChoice: number; scrollTop: number }) | undefined;
  let delayed: number | undefined;
  function showViewWarning(form: LocalForm) {
    if (lifetime.signal.aborted || session?.form !== form) return;
    viewWarning.textContent = form.view.warning;
    viewWarning.hidden = !form.view.warning;
  }
  function saveView(form: LocalForm) {
    void form.view.save(form.draft).then(() => showViewWarning(form));
  }
  function remember(defer = false) {
    if (!session) return;
    const { form } = session;
    const place = editPosition ?? { time, panel: activePanel, track, selected, selectedExpression };
    form.view.cursor = {
      time: Math.round(place.time),
      panel: place.panel,
      track: place.track,
      selected: place.selected,
      selectedExpression: place.selectedExpression,
    };
    clearTimeout(delayed);
    delayed = undefined;
    if (defer) delayed = window.setTimeout(flushView, 180);
    else saveView(form);
  }
  function flushView() {
    if (session && delayed !== undefined) {
      clearTimeout(delayed);
      delayed = undefined;
      saveView(session.form);
    }
  }
  function leaveView() {
    if (playing) remember();
    else flushView();
  }
  function panel(view: MotionCursor['panel']) {
    activePanel = view;
    for (const b of document.querySelectorAll<HTMLButtonElement>('#properties [data-view]')) {
      const show = b.dataset.view === view;
      b.setAttribute('aria-pressed', String(show));
      get(b.dataset.view!).hidden = !show;
    }
    get('telemetry').hidden = view !== 'mix' || !get<HTMLDetailsElement>('metrics').open;
    document.querySelector('.propertyBody')!.scrollTop = 0;
    if (!get('telemetry').hidden) draw();
  }
  function inspect(which: Track, reveal = true) {
    track = which;
    if (reveal) panel('inspect');
    for (const b of document.querySelectorAll<HTMLButtonElement>('#inspect [data-track]')) {
      b.setAttribute('aria-pressed', String(b.dataset.track === which));
      get(b.dataset.track + 'Fields').hidden = b.dataset.track !== which;
    }
    button('blinkTrack').setAttribute('aria-pressed', String(which === 'eye'));
    button('bodyTrack').setAttribute('aria-pressed', String(which === 'body'));
    button('posture').setAttribute('aria-pressed', String(which === 'body'));
  }
  async function mount(
    project: Project,
    data: Uint8Array<ArrayBuffer>,
    ticket: number,
    digest?: string,
    latest?: Pick<LocalForm, 'view' | 'draft'>,
    explicitScope?: NimiAppScope,
  ) {
    const body = inspectBody(data);
    if (body.limitations.length) throw new Error(body.limitations.join(' '));
    if ((await sha256(data)) !== project.bodySha256)
      throw new Error('身体与工程摘要不匹配，请选择原始 VRM。');
    const model = await loadModel(data);
    let form = forms.get(project.id);
    const liveArchive = activeArchive(explicitScope ?? currentScope);
    const origin: 'local' | 'managed' = digest ? 'managed' : 'local';
    let persisted = Boolean(digest);
    let savedDigest = digest ?? '';
    try {
      lifetime.signal.throwIfAborted();
      if (!digest && liveArchive) {
        await liveArchive.storeBody(data);
        savedDigest = (await liveArchive.save(project)).digest;
        persisted = true;
      }
      if (!form) {
        const view = new MotionView(persisted ? liveArchive ?? undefined : undefined, project);
        form = Object.assign(new RequestForm(), { view });
        form.draft = await view.restore(project);
      } else if (persisted && liveArchive) {
        form.view.attach(liveArchive);
      }
      lifetime.signal.throwIfAborted();
      // Loading the model can outlive a newer choice on the project shelf.
      if (ticket !== opening) {
        VRMUtils.deepDispose(model.scene);
        return;
      }
      stage ??= new Stage(get('canvas'));
      stage.set(model, body);
    } catch (e) {
      VRMUtils.deepDispose(model.scene);
      throw e;
    }
    stopSharing();
    pause();
    flushView();
    if (latest) Object.assign(form, latest);
    if (form.draft?.workId && hasSuggestion(project, form.draft.workId)) form.draft = undefined;
    const support = expressionSupport(model);
    forms.set(project.id, form);
    session = {
      project,
      digest: savedDigest,
      body,
      model,
      support,
      form,
      origin: persisted ? 'managed' : 'local',
      persisted,
      lastSaved: persisted ? { project, digest: savedDigest } : undefined,
      bodyBytes: persisted ? undefined : data,
    };
    for (const preset of ['happy', 'aa'] as const) {
      input(preset).disabled = !support[preset];
      input(preset).value = '0';
    }
    input('protect').checked = false;
    input('protect').disabled = !support.happy;
    button('addHappy').disabled = !support.happy;
    button('addAa').disabled = !support.aa;
    button('motionName').textContent = projectTitle(project.name);

    get('identity').textContent = body.meta.name + ' · ' + body.meta.authors.join(', ');
    get('rights').textContent =
      'VRM 1.0 · ' +
      (body.meta.allowRedistribution
        ? '模型声明允许再分发，请核实具体用途。'
        : '请在目标端选取有权使用的原模型。');
    const missing = (['happy', 'aa'] as const).filter((k) => !support[k]).map((k) => faceLabel[k]);
    get('warnings').textContent = missing.length
      ? '此身体缺少有效的' + missing.join('、') + '形变。'
      : body.warnings.join(' ');
    restorePosition(session);
    if (!get('motion').hidden) {
      notice(persisted ? '动作已保存到本机' : '当前为本地编辑 · 可随时导出 VRMA 或工程 JSON');
    }
    if (persisted && liveArchive) await checkPending();
  }
  function restorePosition({ form, project }: Session) {
    position++;
    opened++;
    const cursor = form.view.cursor;
    time = Math.min(cursor?.time ?? 0, project.current.motion.duration);
    timelineChoice = cursor ? 1 : 0;
    editPosition = undefined;
    draft = undefined;
    selected = cursor?.selected ?? project.current.motion.blinks.at(-1)!.id;
    selectedExpression = cursor?.selectedExpression ?? '';
    promptField.value = form.draft?.text ?? '';
    showViewWarning(form);
    restorePartner();
    input('auto').checked = false;
    viewed = undefined;
    enter();
    inspect(cursor?.track ?? 'body', false);
    panel(cursor?.panel ?? 'inspect');
    refresh();
  }
  async function checkPending() {
    if (!session || !session.persisted) return;
    const archive = activeArchive();
    if (!archive) return;
    const activeScope = currentScope;
    const { project, form } = session;
    const reading = form.readPending(archive, project);
    workControls();
    const found = await reading;
    if (lifetime.signal.aborted || activeScope?.signal.aborted) return;
    if (session?.form !== form) return;
    if (found) for (const receipt of found) receipts.set(receipt.workId, receipt);
    workControls();
    const pending = pendingWork();
    if (!task && !form.archiveCheck && pending.length === 1) void ask(pending[0]).catch(report);
  }
  async function commit(next: Project, sameView = false) {
    if (!session) return;
    const archive = session.persisted ? activeArchive() : null;
    if (archive) {
      if (!get('motion').hidden) notice('正在保存…');
      const saved = await archive.save(next, session.lastSaved);
      await present(saved, sameView, undefined, true);
    } else {
      await present({ project: next, digest: session.digest }, sameView, undefined, false);
    }
  }
  async function present(saved: OpenProject, sameView: boolean, submitted?: Motion, synced = true) {
    if (lifetime.signal.aborted || !session) return;
    const next = saved.project;
    session = {
      ...session,
      ...saved,
      ...(synced ? { persisted: true, lastSaved: saved } : {}),
    };
    if (synced) notifySaved();
    button('motionName').textContent = projectTitle(next.name);
    updateAddress();
    // An older acknowledgement must not repaint over a newer manual edit.
    if (submitted && draft !== submitted) return;
    if (submitted) draft = undefined;
    if (!sameView) {
      position++;
      if (!submitted) viewed = undefined;
      pause();
      refresh();
      remember();
    } else {
      candidates(true);
      input('auto').disabled = true;
      input('auto').parentElement!.hidden = true;
      input('auto').checked = false;
    }
    motionActions();
    if (!get('motion').hidden) {
      notice(
        synced
          ? '动作已保存到本机'
          : session.persisted
            ? '已更新本地预览 · 连接 Nimi 后可保存，或直接导出 VRMA / JSON'
            : '当前为本地编辑 · 可随时导出 VRMA 或工程 JSON',
      );
    }
  }
  function editError(error: unknown, reason: string) {
    return error instanceof ZodError && error.issues[0].code === 'custom'
      ? new Error('未保存 · ' + reason + ' · ' + error.issues[0].message)
      : error;
  }
  function motionActions() {
    // Export and candidate review both depend on the committed revision.
    button('backup').disabled = !!draft;
    button('deliver').disabled =
      !!draft || !!viewed || !!unavailableExpression(session!.body, current(), session!.support);
    const needsSync =
      !!session && (!session.persisted || (session.lastSaved?.project.revision ?? 0) < session.project.revision);
    const saveBtn = button('saveMotion');
    saveBtn.hidden = !needsSync;
    saveBtn.disabled = !!draft;
    for (const card of candidateChecks) card.controls();
  }
  function update(fn: (m: Motion) => Motion, reason: string, target?: number | 'posture', added?: Clip) {
    if (!session || viewed) return;
    const key = opened,
      cursor = timelineChoice;
    let submitted: Motion;
    try {
      submitted = projectSchema.shape.current.shape.motion.parse(fn(displayed()));
    } catch (error) {
      refresh(true);
      report(editError(error, reason));
      return;
    }
    const before = displayed();
    draft = submitted;
    motionActions();
    if (added) {
      if ('preset' in added) {
        selectedExpression = added.id;
        inspect('face');
      } else {
        selected = added.id;
        inspect('eye');
      }
    }
    if (
      added ||
      !!submitted.locked !== !!before.locked ||
      submitted.blinks.length < before.blinks.length ||
      (submitted.expressions?.length ?? 0) < (before.expressions?.length ?? 0)
    )
      refresh(true);
    notice(session.persisted && activeArchive() ? '正在保存…' : '');
    run(async () => {
      if (!session || key !== opened) return;
      try {
        const nextProject = edit(session.project, fn(current()), reason);
        const archive = session.persisted ? activeArchive() : null;
        if (archive) {
          const saved = await archive.save(nextProject, session.lastSaved);
          await present(saved, false, submitted, true);
        } else {
          await present({ project: nextProject, digest: session.digest }, false, submitted, false);
        }
        if (lifetime.signal.aborted || key !== opened || viewed || draft || cursor !== timelineChoice) return;
        if (target === 'posture' && !timelineChoice) previewPosture(current());
        else if (typeof target === 'number') seek(target);
      } catch (e) {
        if (lifetime.signal.aborted || key !== opened) return;
        if (draft === submitted) {
          draft = undefined;
          refresh(true);
        }
        throw editError(e, reason);
      }
    });
  }
  function addClip(clip: Clip, reason: string, target: number) {
    update((m) => insertClip(m, clip), reason, target, clip);
  }
  function modifyBlink(change: Partial<Omit<Blink, 'id'>>, reason: string) {
    const seekTo = { ...active(), ...change };
    update(blinkChange(selected, change), reason, seekTo.start + seekTo.close + seekTo.hold / 2);
  }
  const tracks = get('faceTracks');
  const trackHint = get('trackHint');
  const defaultHint = trackHint.textContent;
  const readOnly = document.createElement('legend');
  get('controls').prepend(readOnly);
  const seePose = action('查看姿态', () => seek(posturePreviewTime(viewed ?? displayed())));
  seePose.id = 'seePose';
  seePose.title = '定位到动作中能看清眼神的姿态';
  select('speed').after(seePose);
  const tryGaze = action('试试头眼配合', () => {
    if (!session || draft || viewed) return;
    const motion = shareGaze(session.body, current());
    if (!motion) return;
    gazeTrial = { base: session.project.current, motion, split: input('split').checked };
    input('split').checked = true;
    select('compare').selectedIndex = -1;
    show(motion, '头眼配合');
    // Show the whole blink, then leave both gazes visible for comparison.
    const holdsPose = (b: Blink) => b.start >= motion.enter && endOf(b) <= motion.duration - motion.leave;
    const blink = motion.blinks.find((b) => b.id === selected && holdsPose(b)) ?? motion.blinks.find(holdsPose);
    if (blink) {
      seek(Math.max(0, blink.start - 2 * blink.close));
      play(endOf(blink));
    } else {
      seek(0);
      play(posturePreviewTime(motion));
    }
  });
  tryGaze.id = 'tryGaze';
  tryGaze.title = '并排试放。让头部配合，减少眨眼时露出的眼白。';
  get('gaze').after(tryGaze);
  const useGaze = action('采用头眼配合', () => {
    const trial = gazeTrial;
    if (!trial) return;
    void run(async () => {
      if (!session || gazeTrial !== trial || viewed !== trial.motion) return;
      if (draft || trial.base !== session.project.current || current().locked)
        throw new Error('动作已变化，请返回编辑后重新试放。');
      await commit(edit(session.project, { ...current(), nod: trial.motion.nod }, '头眼配合'));
    });
  });
  useGaze.className = 'primary';
  button('returnEdit').after(useGaze);
  // Keep each hit target at its own time. Let narrow labels use a free
  // gap without covering a neighbour, or the hint line for dense tracks.
  function fitCaptions() {
    trackHint.textContent = defaultHint;
    if (!tracks.clientWidth) return;
    const room = 36; // Two 12px glyphs, inline padding and a gap.
    for (const preset of ['happy', 'aa']) {
      const markers = Array.from(
        tracks.querySelectorAll<HTMLButtonElement>('button[data-preset="' + preset + '"]'),
        (button) => ({ button, start: button.offsetLeft, width: button.offsetWidth }),
      );
      let left = 0;
      for (const [i, { button, start, width }] of markers.entries()) {
        const end = start + width;
        const right = markers[i + 1]?.start ?? tracks.clientWidth;
        const side =
          width >= room
            ? 'inside'
            : right - end >= room
              ? 'after'
              : start - left >= room
                ? 'before'
                : 'compact';
        button.dataset.caption = side;
        left = end + (side === 'after' ? room : 0);
        if (side === 'compact' && button.getAttribute('aria-pressed') === 'true')
          trackHint.textContent = '已选片段 · ' + button.title;
      }
    }
  }
  const trackSize = new ResizeObserver(fitCaptions);
  trackSize.observe(tracks);
  function dragClip(button: HTMLButtonElement, clip: Blink | Expression) {
    button.onpointerdown = (event) => {
      if (event.button !== 0 || viewed) return;
      const timeline = button.parentElement!;
      const width = timeline.clientWidth,
        m = current(),
        min = 'preset' in clip ? 0 : 1;
      const max =
        m.duration -
        ('preset' in clip ? clip.enter + clip.hold + clip.leave : clip.close + clip.hold + clip.open + 1);
      let moved = false,
        start = clip.start;
      button.setPointerCapture(event.pointerId);
      button.onpointermove = (e) => {
        const dx = e.clientX - event.clientX;
        if (!moved && Math.abs(dx) < 4) return;
        moved = true;
        start = Math.max(min, Math.min(max, clip.start + Math.round((dx * m.duration) / width)));
        button.style.left = (100 * start) / m.duration + '%';
        trackHint.textContent = '起点 ' + start + ' ms';
      };
      button.onpointerup = button.onpointercancel = (e) => {
        button.onpointermove = null;
        if (!moved) return;
        button.style.left = (100 * clip.start) / m.duration + '%';
        trackHint.textContent = '';
        const prevent = (click: Event) => click.stopImmediatePropagation();
        button.addEventListener('click', prevent, { once: true, capture: true });
        setTimeout(() => button.removeEventListener('click', prevent, true), 0);
        if (e.type === 'pointercancel' || start === clip.start || m !== current() || viewed) return;
        if ('preset' in clip) {
          selectedExpression = clip.id;
          inspect('face');
          update(expressionChange(clip.id, { start }), '移动' + faceLabel[clip.preset], start + clip.enter);
        } else {
          selected = clip.id;
          inspect('eye');
          modifyBlink({ start }, '移动眨眼');
        }
      };
    };
  }
  function show(m?: Motion, title = '', suggestion?: Suggestion) {
    if (!session) return;
    if (compared && (!m || viewed !== m) && compared.item !== suggestion) {
      input('split').checked = compared.split;
      compared = undefined;
    }
    if (gazeTrial && gazeTrial.motion !== m) {
      input('split').checked = gazeTrial.split;
      gazeTrial = undefined;
    }
    if (suggestion && !compared) {
      compared = { item: suggestion, split: input('split').checked };
      input('split').checked = true;
    }
    useGaze.hidden = !gazeTrial;
    // Exploring a candidate or an old revision must not change where the
    // author was working, including when the compared clip is shorter.
    viewed = m;
    if (m) {
      editPosition ??= {
        time,
        timelineChoice,
        panel: activePanel,
        track,
        selected,
        selectedExpression,
        scrollTop: document.querySelector('.propertyBody')!.scrollTop,
      };
    } else if (editPosition) {
      ({ time, timelineChoice, selected, selectedExpression } = editPosition);
      inspect(editPosition.track, false);
      if (activePanel !== editPosition.panel) panel(editPosition.panel);
      document.querySelector('.propertyBody')!.scrollTop = editPosition.scrollTop;
      editPosition = undefined;
    }
    previewTitle = title;
    if (!m) select('compare').value = 'current';
    pause();
    position++;
    get<HTMLFieldSetElement>('controls').disabled = !!m;
    readOnly.textContent = m ? '对照数值 · 只读' : '';
    readOnly.hidden = !m;
    button('insert').disabled = !!m;
    button('addHappy').disabled = !!m || !session.support.happy;
    button('addAa').disabled = !!m || !session.support.aa;
    button('returnEdit').hidden = !m;
    select('compare').hidden = !!m && select('compare').selectedIndex < 0;
    motionActions();
    workControls();
    get('badge').hidden = !m;
    get('badge').textContent = m ? '对照 · ' + title : '';
    const clip = m ?? displayed();
    fields(clip);
    input('scrub').max = String(clip.duration);
    const a = (1000 * clip.enter) / clip.duration,
      b = 1000 * (1 - clip.leave / clip.duration);
    get('posture')
      .querySelector('path')!
      .setAttribute(
        'd',
        `M0 24 C${a / 2} 24 ${a / 2} 5 ${a} 5 H${b} C${(b + 1000) / 2} 5 ${(b + 1000) / 2} 24 1000 24`,
      );
    get('ticks').replaceChildren(
      ...Array.from({ length: 6 }, (_, i) => {
        const tick = document.createElement('span');
        tick.textContent = ((clip.duration * i) / 5000).toFixed(2) + 's';
        return tick;
      }),
    );
    get('clips').replaceChildren(
      ...clip.blinks.map((b, i) => {
        const mark = action(String(i + 1), () => selectBlink(b));
        if (!m) dragClip(mark, b);
        mark.title = '第 ' + (i + 1) + ' 次眨眼 · 闭合停顿 ' + b.hold + ' ms';
        mark.setAttribute('aria-label', mark.title);
        mark.style.left = (100 * b.start) / clip.duration + '%';
        mark.style.width = (100 * (b.open + b.close + b.hold)) / clip.duration + '%';
        mark.setAttribute('aria-pressed', String(track === 'eye' && b.id === selected));
        return mark;
      }),
    );
    tracks.replaceChildren();
    for (const [id, key] of [
      ['trackHappy', 'happy'],
      ['trackAa', 'aa'],
    ] as const) {
      button(id).disabled = !clip.expressions?.some((c) => c.preset === key);
      button(id).setAttribute(
        'aria-pressed',
        String(
          track === 'face' &&
            clip.expressions?.some((c) => c.preset === key && c.id === selectedExpression) === true,
        ),
      );
    }
    for (const e of clip.expressions ?? []) {
      const marker = action('', () => selectExpression(e));
      if (!m) dragClip(marker, e);
      marker.title = faceLabel[e.preset] + ' · ' + e.start + '–' + expressionEnd(e) + ' ms';
      marker.setAttribute('aria-label', marker.title);
      const label = document.createElement('span');
      label.textContent = faceLabel[e.preset];
      marker.append(label);
      marker.dataset.preset = e.preset;
      marker.style.left = 'min(' + (e.start * 100) / clip.duration + '%, 100% - 8px)';
      marker.style.width = ((expressionEnd(e) - e.start) * 100) / clip.duration + '%';
      marker.setAttribute('aria-pressed', String(track === 'face' && e.id === selectedExpression));
      tracks.append(marker);
    }
    fitCaptions();
    draw();
  }
  function field(
    parent: 'angles' | 'blink' | 'expressionFields',
    label: string,
    value: number,
    unit: string,
    rule: ZodNumber,
    change: (v: number) => void,
    previewAngle?: 'lean' | 'nod' | 'targetCm',
  ) {
    const section = get(parent);
    const range = rule.minValue + '–' + rule.maxValue + (unit === 'ms' || unit === 'cm' ? ' ' : '') + unit;
    let control = section.querySelector<HTMLInputElement>(`input[name="${label}"]`);
    if (!control) {
      const row = document.createElement(previewAngle ? 'div' : 'label'),
        u = document.createElement('span');
      u.textContent = unit || range;
      if (!unit) u.style.width = 'auto';
      control = document.createElement('input');
      control.type = 'number';
      control.name = label;
      control.min = String(rule.minValue);
      control.max = String(rule.maxValue);
      control.step = rule.isInt ? '1' : unit ? '0.1' : '0.01';
      control.title = range;
      if (previewAngle) {
        row.className = 'poseField';
        control.ariaLabel = label + ' ' + unit;
      }
      if (parent === 'expressionFields') control.setAttribute('aria-label', '表情' + label);
      row.append(label, control, u);
      section.append(row);
    }
    // A previous save may finish after Tab, even in the middle of typing a sign or decimal.
    const owner = parent === 'blink' ? selected : parent === 'expressionFields' ? selectedExpression : opened;
    if (
      control !== document.activeElement ||
      !control.dataset.typing ||
      control.dataset.owner !== String(owner)
    ) {
      control.value = String(value);
      control.dataset.owner = String(owner);
      delete control.dataset.typing;
    }
    control.oninput = () => {
      control.dataset.typing = 'true';
    };
    const valid = (v: number) => {
      if (rule.safeParse(v).success) return true;
      control.value = String(value);
      if (control === document.activeElement) control.select();
      const prefix =
        parent === 'blink'
          ? select('selectBlink').selectedOptions[0].text + '眨眼 · '
          : parent === 'expressionFields'
            ? select('selectExpression').selectedOptions[0].text + ' · '
            : '';
      const expected = rule.isInt ? `须为 ${range} 的整数` : `须在 ${range} 范围内`;
      const key = opened;
      run(async () => {
        if (key === opened) notice(`未保存 · ${prefix}${label}${expected}。`, true);
      });
      return false;
    };
    control.onchange = () => {
      delete control.dataset.typing;
      const v = control.valueAsNumber;
      if (!valid(v)) return;
      const rail = control.parentElement?.querySelector<HTMLInputElement>('[type=range]');
      if (rail) {
        rail.value = String(v);
        rail.ariaValueText = rail.value + ' ' + unit;
      }
      change(v);
    };
    if (previewAngle) {
      const row = control.parentElement!;
      let rail = row.querySelector<HTMLInputElement>('[type=range]');
      if (!rail) {
        rail = document.createElement('input');
        Object.assign(rail, { type: 'range', min: control.min, max: control.max, step: control.step });
        rail.ariaLabel = '拖动调整' + label;
        control.before(rail);
      }
      rail.value = String(value);
      rail.ariaValueText = rail.value + ' ' + unit;
      rail.oninput = () => {
        if (!stage || viewed) return;
        rail.ariaValueText = rail.value + ' ' + unit;
        control.value = rail.value;
        previewPosture({ ...displayed(), [previewAngle]: rail.valueAsNumber });
      };
      rail.onchange = () => change(rail.valueAsNumber);
    }
    return valid;
  }
  function selectBlink(b: Blink) {
    selected = b.id;
    inspect('eye');
    show(viewed, previewTitle);
    seek(blinkPreviewTime(b, viewed ? current() : undefined));
  }
  function selectExpression(e: Expression) {
    selectedExpression = e.id;
    inspect('face');
    show(viewed, previewTitle);
    seek(Math.round(e.start + e.enter + e.hold / 2));
  }
  function addExpression(preset: Preset) {
    if (!session || viewed || !session.support[preset]) return;
    const start = Math.round(time),
      m = displayed();
    const clips = m.expressions?.filter((e) => e.preset === preset) ?? [];
    const end = clips.find((e) => e.start > start)?.start ?? m.duration;
    if (clips.some((e) => e.start <= start && start < expressionEnd(e)) || end - start < 3) {
      notice('请将时间轴移到没有' + faceLabel[preset] + '片段的空白位置。', true);
      return;
    }
    const e = makeExpression(preset, start, end - start);
    if (session.body.preset?.[preset]?.isBinary) e.weight = 1;
    addClip(e, '添加' + faceLabel[preset], start + e.enter + Math.floor(e.hold / 2));
  }
  function expressionControls(m: Motion) {
    if (!session) return;
    const options = m.expressions ?? [];
    const e = options.find((c) => c.id === selectedExpression) ?? options.at(-1);
    selectedExpression = e?.id ?? '';
    get('expressionEdit').hidden = !e;
    get('noExpression').hidden = !!e;
    const selector = select('selectExpression');
    selector.replaceChildren(
      ...options.map(
        (clip) =>
          new Option(
            faceLabel[clip.preset] + ' · ' + clip.start + '–' + expressionEnd(clip) + ' ms',
            clip.id,
            false,
            clip.id === e?.id,
          ),
      ),
    );
    const notes = get('expressionNotes');
    notes.textContent = expressionReview(session.model, session.body, m);
    notes.hidden = !notes.textContent;
    const overlapping =
      e?.preset === 'aa' && !notes.hidden
        ? options.filter(
            (s) =>
              s.preset === 'happy' && !s.protect && s.start < expressionEnd(e) && expressionEnd(s) > e.start,
          )
        : [];
    const editSmile = button('editSmile');
    editSmile.hidden = overlapping.length !== 1;
    editSmile.onclick = () => {
      selectedExpression = overlapping[0].id;
      refresh();
      input('protectExpression').focus();
    };
    if (!e) return;
    const change = (
      patch:
        | Partial<Pick<Expression, 'start' | 'enter' | 'hold' | 'leave' | 'weight'>>
        | { protect: boolean },
    ) => {
      const next = { ...e, ...patch };
      update(
        expressionChange(e.id, patch),
        '调整' + faceLabel[e.preset],
        'protect' in patch ? undefined : Math.round(next.start + next.enter + next.hold / 2),
      );
    };
    for (const [key, label] of [
      ['start', '起点'],
      ['enter', '进入'],
      ['weight', '强度'],
      ['hold', '保持'],
      ['leave', '回正'],
    ] as const) {
      field(
        'expressionFields',
        label,
        e[key],
        key === 'weight' ? '' : 'ms',
        numericFields.expression[key],
        (v) => change({ [key]: v }),
      );
    }
    get('protectExpressionRow').hidden = e.preset !== 'happy';
    input('protectExpression').checked = e.preset === 'happy' && e.protect;
    input('protectExpression').onchange = () => change({ protect: input('protectExpression').checked });
    button('removeExpression').onclick = () =>
      update((live) => removeExpression(live, e.id), '移除' + faceLabel[e.preset]);
  }
  function refresh(unchanged = false) {
    if (!session) return;
    const p = session.project;
    button('undo').disabled = !p.past.length;
    button('redo').disabled = !p.future.length;
    const previousView = select('compare').value;

    select('compare').replaceChildren(
      new Option('当前版本', 'current'),
      new Option('原始动作', 'original'),
      ...p.past
        .slice()
        .reverse()
        .map((v) => new Option(v.reason + ' · ' + new Date(v.time).toLocaleTimeString(), v.id)),
    );
    input('auto').disabled = p.revision !== 1;
    input('auto').parentElement!.hidden = p.revision !== 1;
    if (input('auto').disabled) input('auto').checked = false;
    if (viewed) select('compare').value = previousView;
    show(viewed, previewTitle);
    if (!unchanged) candidates();
  }
  function fields(m: Motion) {
    if (!session) return;
    const b = m.blinks.find((blink) => blink.id === selected) ?? m.blinks.at(-1)!;
    selected = b.id;
    button('remove').disabled = m.blinks.length <= 1;
    for (const [key, label, unit] of [
      ['lean', '前倾', '°'],
      ['nod', '低头', '°'],
      ['targetCm', '目标高度', 'cm'],
      ['enter', '进入', 'ms'],
      ['leave', '回正', 'ms'],
    ] as const)
      field(
        'angles',
        label,
        m[key],
        unit,
        numericFields.angles[key],
        (v) => update((m) => ({ ...m, [key]: v }), label + '调整', 'posture'),
        key === 'enter' || key === 'leave' ? undefined : key,
      );
    if (!m.locked)
      field('angles', '片段长度', m.duration, 'ms', numericFields.angles.duration, (duration) =>
        update((m) => ({ ...m, duration }), '调整片段长度'),
      );
    else get('angles').querySelector('input[name="片段长度"]')?.closest('label')?.remove();
    input('lock').checked = !!m.locked;
    tryGaze.hidden = !!viewed || !shareGaze(session.body, m);
    if (!m.locked) {
      const target = atTime(session.body, m, m.enter);
      const effect = headEffect(target);
      get('gaze').classList.toggle('warn', !!effect);
      get('gaze').textContent =
        '保持注视 · 眼球补偿 ' + target.required.toFixed(2) + '°' + (effect ? ' · ' + effect : '');
      if (gazeTrial) {
        const prior = atTime(session.body, gazeTrial.base.motion, m.enter);
        get('gaze').textContent =
          `抬头 ${(prior.head - target.head).toFixed(1)}°，眼球上转 ${Math.abs(prior.required).toFixed(1)}° → ${Math.abs(target.required).toFixed(1)}°。` +
          `注视偏差 ${Math.abs(target.error).toFixed(2)}°，眨眼时长不变。`;
      }
    }
    select('selectBlink').replaceChildren(
      ...m.blinks.map((b, i) => new Option('第 ' + (i + 1) + ' 次', b.id, false, b.id === selected)),
    );
    for (const [key, label] of [
      ['start', '起点'],
      ['close', '闭眼'],
      ['hold', '闭合停顿'],
      ['open', '睁眼'],
      ['weight', '力度'],
    ] as const) {
      const valid = field(
        'blink',
        label,
        b[key],
        key === 'weight' ? '' : 'ms',
        numericFields.blink[key],
        (v) => modifyBlink({ [key]: v }, '眨眼 · ' + label),
      );
      if (key === 'hold')
        button('extend').onclick = () => {
          const hold = active().hold + Number(select('stepMs').value);
          if (valid(hold)) modifyBlink({ hold }, '延长眨眼停顿');
        };
    }
    expressionControls(m);
  }
  function review(candidate: Suggestion, selected = candidate.changes.map((_, i) => i)) {
    return reviewChanges(session!.model, session!.body, current(), candidate, selected, {
      happy: +input('happy').value,
      aa: +input('aa').value,
      relaxSmile: input('protect').checked,
    });
  }
  function requestHeading(source: string, text: string) {
    const heading = document.createElement('strong');
    heading.textContent = source;
    if (!text) return heading;
    const details = document.createElement('details'),
      summary = document.createElement('summary'),
      request = document.createElement('p');
    details.className = 'request';
    summary.append(heading, '　原始要求');
    request.textContent = text;
    details.append(summary, request);
    return details;
  }
  function candidates(append = false) {
    const { project: p, form } = session!;
    const { excluded } = form.view;
    const panel = get('candidates');
    get('pending').textContent = p.candidates.length ? String(p.candidates.length) : '';
    const cards = (items: (Suggestion | Decision)[]) =>
      items.map((item) => {
        const prior = 'candidate' in item ? item : undefined;
        const c = 'candidate' in item ? item.candidate : item;
        const indices = prior && remaining(prior);
        const key = c.id;
        const skipped = excluded.get(key) ?? new Set<number>();
        excluded.set(key, skipped);
        const article = document.createElement('article');
        article.append(requestHeading(c.source, c.request));
        const boxes = c.changes.map((op, i) => {
          if (indices && !indices.includes(i)) return;
          const label = document.createElement('label'),
            description = document.createTextNode(''),
            check = document.createElement('input');
          check.type = 'checkbox';
          check.checked = !skipped.has(i) && (op.kind === 'insert' || !conflict(current(), c, op));
          check.onchange = () => {
            // Only the author's own exclusions persist. A warning is
            // recalculated against the current motion on every reopen.
            if (check.checked) skipped.delete(i);
            else skipped.add(i);
            if (viewed && compared?.item !== c) show();
            checkEffects();
            // Keep both faces at the frame the author is comparing.
            if (compared?.item === c) {
              if (choices().length) compareSelected();
              else show();
            }
            remember();
          };
          label.append(check, description);
          article.append(label);
          return { check, description };
        });
        const choices = () => boxes.flatMap((box, i) => (box?.check.checked ? [i] : []));
        let previous: (string | null)[] = [];
        function checkEffects() {
          const checked = choices();
          const { kept, warnings } = reviewSelection(checked, previous, (ids) => review(c, ids));
          // Recheck after excluding new warnings. A shorter hold may have
          // been the only thing making room for a selected insertion.
          const changes = kept.map((i) => c.changes[i]);
          boxes.forEach((box, i) => {
            if (!box) return;
            const { check, description } = box;
            const issue = blinkIssue(current(), c.changes[i], changes);
            check.disabled = !!issue;
            check.checked = !issue && kept.includes(i);
            const warning = issue ?? warnings[i];
            description.data = describe(c.changes[i], current()) + (warning ? ' · ' + warning : '');
          });
          previous = warnings;
          controls();
          if (compared?.item === c && choices().length !== checked.length) {
            show();
            notice('勾选内容已变，请重新对照。');
          }
          return warnings;
        }
        const available = () => boxes.flatMap((box, i) => box && !box.check.disabled ? [i] : []);
        function compareSelected() {
          const selected = choices();
          const ids = selected.length ? selected : available();
          const starting = compared?.item !== c;
          try {
            const candidate = preview(p, c, ids);
            select('compare').selectedIndex = -1;
            show(candidate, selected.length ? '伙伴候选' : '仅试看，未勾选', c);
            if (starting && (time === 0 || time === candidate.duration)) {
              const blink = ids.map((i) => proposedBlink(current(), c.changes[i])).find(Boolean);
              seek(blink ? blinkPreviewTime(blink, current()) : posturePreviewTime(candidate));
            }
          } catch (e) {
            show();
            report(e);
          }
        }
        const row = document.createElement('div');
        row.className = 'row';
        const selectedActions = [
          action('对照', compareSelected),
          action('采用', () =>
            run(async () => {
              if (session?.project.current !== p.current) throw new Error('工程已改变，请重新检查。');
              const effects = checkEffects();
              const ids = choices();
              if (!ids.length) throw new Error('请勾选要采用的修改。');
              const warnings = ids.filter((i) => effects[i]).map((i) => boxes[i]!.description.data);
              if (warnings.length && !(await confirm('确认冲突项', warnings.join('\n')))) return;
              if (session?.project.current !== p.current) throw new Error('工程已改变，请重新检查。');
              const next = decide(session.project, prior ?? key, ids, true);
              await commit(next);
              if (next.current === p.current && !get('motion').hidden) notice('已采用，动作与当前版本一致。');
            }),
          ),
        ];
        const dismiss = prior
          ? undefined
          : action('暂不采用', () =>
              run(async () => {
                if (session?.project.current === p.current) await commit(decide(session.project, key, [], false));
              }),
            );
        function controls() {
          const [compare, accept] = selectedActions;
          const empty = !choices().length;
          compare.textContent = empty ? '先看效果' : '对照';
          compare.disabled = !!draft || !available().length;
          accept.disabled = !!draft || empty;
          if (dismiss) dismiss.disabled = !!draft;
        }
        checkEffects();
        candidateChecks.push({ review: checkEffects, controls });
        row.append(...selectedActions);
        if (dismiss) row.append(dismiss);
        article.append(row);
        return article;
      });
    // Keep earlier suggestions collapsed until requested. A late arrival
    // must not rebuild either set of checkboxes under the author's cursor.
    if (!append) {
      panel.replaceChildren();
      candidateChecks.length = 0;
      const history = p.decisions.filter((d) => remaining(d).length).reverse();
      if (history.length) {
        const past = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = '再看未采用的建议';
        past.append(summary);
        panel.append(past);
        past.ontoggle = () => {
          if (past.parentElement !== panel) return;
          form.revisit = past.open;
          if (past.open && !past.querySelector('article')) {
            past.append(...cards(history));
            motionActions();
          }
        };
        past.open = !!form.revisit;
      } else form.revisit = false;
    }
    const past = panel.querySelector(':scope > details');
    const shown = panel.querySelectorAll(':scope > article').length;
    for (const article of cards(p.candidates.slice(shown))) panel.insertBefore(article, past);
    motionActions();
  }
  function pendingWork() {
    const project = session?.project;
    if (!project) return [];
    return [...receipts.values()].filter(
      (r) => r.projectId === project.id && !hasSuggestion(project, r.workId),
    );
  }
  async function forget(receipt: PartnerReceipt, archiveOverride?: Archive) {
    const target = archiveOverride ?? activeArchive();
    if (!target) {
      const s = await host.requireScope({ feature: '更新伙伴任务记录', action: 'storage' }, lifetime.signal);
      await new Archive(s.client.storage.assets).forget(receipt);
    } else {
      await target.forget(receipt);
    }
    receipts.delete(receipt.workId);
  }
  async function finish(
    receipt: PartnerReceipt,
    message: string,
    initial?: OpenProject,
    activeScope?: NimiAppScope,
  ) {
    const archive = activeArchive(activeScope ?? currentScope);
    try {
      await forget(receipt, archive ?? undefined);
    } catch {
      if (initial && archive) {
        (activeScope ?? currentScope)?.signal.throwIfAborted();
        const actual = await archive.open('motion/projects/' + initial.project.id + '.json');
        (activeScope ?? currentScope)?.signal.throwIfAborted();
        if (actual.digest !== initial.digest) throw new Error('工程已更新，请重新打开。');
        if (actual.project.candidates.some((c) => c.id === receipt.workId)) {
          await present(actual, !!viewed, undefined, true);
          message = '未能确认初次采用，已保留候选。';
        }
      } else message += '本地核对记录尚未移除。';
    }
    return message;
  }
  function restorePartner() {
    if (!partners.length || !session) return;
    const target = select('partner');
    const match = session.form.recipient(partners);
    target.options[0].text = session.form.partner && !match ? '原伙伴不可用，请重新选择' : '选择一位伙伴';
    target.selectedIndex = match ? partners.indexOf(match) + 1 : 0;
  }
  function selectedPartner() {
    const visible = partners[select('partner').selectedIndex - 1];
    return visible === session?.form.recipient(partners) ? visible : undefined;
  }
  function updateSubmit(pending = pendingWork()) {
    if (!session) return;
    button('submit').disabled =
      !!viewed ||
      !!task ||
      !!session.form.archiveCheck ||
      pending.length > 0 ||
      !selectedPartner() ||
      !promptField.value.trim();
  }
  function workControls() {
    if (!session) return;
    const pending = pendingWork();
    const here = task?.form === session.form;
    const { archiveCheck } = session.form;
    get('workState').textContent =
      archiveCheck === 'failed'
        ? '无法读取伙伴任务记录。请重试后再提交。'
        : archiveCheck === 'reading'
          ? '正在核对伙伴任务…'
          : task && !here
            ? '正在处理另一个工程的请求。'
            : session.form.message;
    get('pending').textContent = here
      ? '处理中'
      : pending.length || archiveCheck === 'failed'
        ? '待核对'
        : session.project.candidates.length
          ? String(session.project.candidates.length)
          : '';
    button('cancel').hidden = !here || !task?.controller || task.controller.signal.aborted;
    updateSubmit(pending);
    tracking.replaceChildren();
    if (archiveCheck === 'failed')
      tracking.append(
        action('重新读取任务', () =>
          run(async () => {
            if (session?.form.archiveCheck === 'failed') await checkPending();
          }),
        ),
      );
    if (archiveCheck || task) return;
    if (session.form.failed && !pending.length)
      tracking.append(requestHeading('上次请求', session.form.failed));
    for (const receipt of pending) {
      const article = document.createElement('article');
      const row = document.createElement('div');
      row.className = 'row';
      row.style.flexWrap = 'wrap';
      row.append(
        action('核对原任务', () => void ask(receipt).catch(report)),
        action('请求取消', () => void ask(receipt, true).catch(report)),
        action('停止跟踪', () =>
          run(async () => {
            if (
              !(await confirm(
                '停止跟踪这次建议？',
                '只移除本地核对记录，不会取消伙伴任务。原任务可能仍在执行并产生费用，之后无法从这里找回结果。',
              ))
            )
              return;
            lifetime.signal.throwIfAborted();
            await forget(receipt);
            if (session?.project.id === receipt.projectId)
              session.form.message = '已停止本地跟踪。原任务结果未确认。';
            workControls();
          }),
        ),
      );
      article.append(requestHeading('待核对', receipt.request), row);
      tracking.append(article);
    }
  }
  async function ask(previous?: PartnerReceipt, cancel = false) {
    if (!session || task || session.form.archiveCheck || (!previous && (viewed || pendingWork().length))) return;
    const before = position;
    const auto = !previous && input('auto').checked;
    const prompt = previous?.request ?? promptField.value.trim();
    const agent = selectedPartner();
    if (!previous && !agent) throw new Error('请先选择可用伙伴。');
    if (!prompt) throw new Error('请先输入希望伙伴修改的内容。');
    const s = await host.requireScope({ feature: '请伙伴调整动作', action: 'partners' }, lifetime.signal);
    const archive = new Archive(s.client.storage.assets);
    if (!session || session.form.archiveCheck) return;
    if (!session.persisted || (session.lastSaved && session.lastSaved.project.revision < session.project.revision)) {
      await enqueue(() => ensurePersisted(s));
    }
    if (!session) return;
    const { project: base, form } = session;
    // Keep the submitted revision separate from later typing, even if the
    // author retypes the same words before a slow receipt arrives.
    if (!previous) form.draft = { text: promptField.value };
    else if (!form.draft) {
      form.draft = { text: previous.request, workId: previous.workId };
      promptField.value = previous.request;
    }
    const submitted = form.draft;
    form.failed = undefined;
    let receipt = previous,
      tracked = false;
    const controller = new AbortController();
    task = { form, controller: previous ? undefined : controller };
    form.message = previous ? '正在核对原任务，不会重新提交。' : '正在提交建议请求…';
    workControls();
    try {
      const candidate = previous
        ? await recoverPartner(s, base, previous, cancel)
        : await askPartner(s, agent!, base, prompt, controller.signal, async (r) => {
            receipt = r;
            submitted.workId = r.workId;
            receipts.set(r.workId, r);
            s.signal.throwIfAborted();
            if (submitted === form.draft) saveView(form);
            if (!controller.signal.aborted) form.message = '伙伴正在处理。你可以继续手动编辑。';
            workControls();
            try {
              await archive.track(r);
              tracked = true;
            } catch {
              form.message = '任务已提交，核对记录暂时无法保存。请勿关闭 Studio。';
              if (!s.signal.aborted) workControls();
            }
          });
      s.signal.throwIfAborted();
      await enqueue(async () => {
        const visible = session?.project.id === base.id;
        const open = visible ? session!.lastSaved ?? session! : await archive.open('motion/projects/' + base.id + '.json');
        const untouched = () => {
          s.signal.throwIfAborted();
          return auto && tracked && before === position && visible && !viewed && !controller.signal.aborted;
        };
        const needsReview = untouched() && review(candidate).some(Boolean);
        let next = offer(open.project, candidate, {
          initialRevision: base.revision,
          untouched: untouched(),
          validated: !!session && !session.body.limitations.length && !needsReview,
        });
        let initial: OpenProject | undefined;
        let deferred = false;
        if (next !== open.project) {
          if (next.current !== open.project.current) {
            const saved = await archive.saveInitial(open, next, offer(open.project, candidate), untouched);
            next = saved.project;
            await present(saved, next.current === open.project.current, undefined, true);
            deferred = !!saved.deferred;
            if (next.current !== open.project.current) initial = saved;
          } else if (visible) await commit(next, true);
          else {
            await archive.save(next, open);
            notifySaved();
          }
        }
        s.signal.throwIfAborted();
        const warning = receipt && !deferred ? await finish(receipt, '', initial, s) : '';
        s.signal.throwIfAborted();
        form.message = '';
        if (form.draft?.workId === candidate.id) {
          form.draft = undefined;
          if (visible) promptField.value = '';
          saveView(form);
        }
        if (visible && !get('motion').hidden && (initial || warning))
          notice(warning || '已自动采用到本地', !!warning);
      });
    } catch (e) {
      if (lifetime.signal.aborted || s.signal.aborted) return;
      if (form.draft?.text.trim() !== prompt) form.failed = prompt;
      if (e instanceof PartnerBusy) {
        form.message = e.message;
        if (before === position) {
          workControls();
          get('workState').scrollIntoView({ block: 'nearest' });
        }
      } else if (e instanceof WorkEnded && receipt) {
        form.message = await finish(receipt, e.message, undefined, s);
      } else {
        form.message = receipt
          ? '结果尚未确认。请核对原任务，不会重新提交。'
          : '未取得任务回执。请核对伙伴与用量，没有自动重试。';
        if (before === position && !get('motion').hidden) report(e);
      }
    } finally {
      task = undefined;
      if (!lifetime.signal.aborted) workControls();
    }
  }
  function bind() {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) leaveView();
    }, { signal: lifetime.signal });
    window.addEventListener('pagehide', leaveView, { signal: lifetime.signal });
    for (const event of ['pointerdown', 'keydown', 'input', 'change', 'click', 'wheel']) {
      get('motion').addEventListener(event, () => {
        position++;
      });
    }
    for (const b of document.querySelectorAll<HTMLButtonElement>('#properties [data-view]'))
      b.onclick = () => {
        panel(b.dataset.view as MotionCursor['panel']);
        remember();
      };
    for (const b of document.querySelectorAll<HTMLButtonElement>('#inspect [data-track]'))
      b.onclick = () => {
        inspect(b.dataset.track as Track);
        show(viewed, previewTitle);
        remember();
      };
    button('blinkTrack').onclick = () => {
      const blink = (viewed ?? displayed()).blinks.find((b) => b.id === selected);
      if (blink) selectBlink(blink);
    };
    for (const [id, key] of [
      ['trackHappy', 'happy'],
      ['trackAa', 'aa'],
    ] as const)
      button(id).onclick = () => {
        const clip = (viewed ?? displayed()).expressions?.find((e) => e.preset === key);
        if (clip) selectExpression(clip);
      };
    const timeline = get('tracks');
    const seekAt = (event: PointerEvent) => {
      const box = timeline.getBoundingClientRect();
      seek(
        Math.round(
          Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * (viewed ?? displayed()).duration,
        ),
        true,
      );
    };
    timeline.onpointerdown = (event) => {
      if ((event.target as HTMLElement).closest('button,input')) return;
      timeline.setPointerCapture(event.pointerId);
      seekAt(event);
    };
    timeline.onpointermove = (event) => {
      if (timeline.hasPointerCapture(event.pointerId)) seekAt(event);
    };
    timeline.onlostpointercapture = flushView;
    button('posture').onclick = button('bodyTrack').onclick = () => {
      inspect('body');
      show(viewed, previewTitle);
      previewPosture(viewed ?? displayed());
    };
    button('returnEdit').onclick = () => {
      select('compare').value = 'current';
      show();
    };
    get('metrics').ontoggle = () => {
      get('telemetry').hidden = !get<HTMLDetailsElement>('metrics').open;
      draw();
    };
    button('clearMix').onclick = () => {
      input('happy').value = input('aa').value = '0';
      input('protect').checked = false;
      draw();
        candidateChecks.forEach((card) => card.review());
    };
    button('motionName').onclick = () => {
      const dialog = get<HTMLDialogElement>('rename');
      const field = dialog.querySelector('input')!,
        project = session!.project;
      field.maxLength = 200;
      field.value = projectTitle(project.name);
      dialog.returnValue = 'cancel';
      dialog.showModal();
      field.select();
      dialog.addEventListener(
        'close',
        () => {
          const name = field.value.trim();
          if (dialog.returnValue !== 'ok' || !name || name === projectTitle(project.name)) return;
          run(async () => {
            if (session?.project.id !== project.id) return;
            await commit({ ...session.project, name, revision: session.project.revision + 1 }, true);
          });
        },
        { once: true },
      );
    };
    button('addHappy').onclick = () => addExpression('happy');
    button('addAa').onclick = () => addExpression('aa');
    select('selectExpression').onchange = () => {
      const e = displayed().expressions?.find((c) => c.id === select('selectExpression').value);
      if (e) selectExpression(e);
    };
    button('fromMotion').onclick = () => {
      const files = input('files'),
        selectedProject = session!.project;
      files.accept = '.vrma';
      files.multiple = false;
      files.value = '';
      files.onchange = () => {
        const file = files.files?.[0];
        files.value = '';
        if (!file) return;
        run(async () => {
          if (file.size > 64 * 1024 * 1024) throw new Error('动画文件超过 64 MiB。');
          const blinks = importBlinks(new Uint8Array(await file.arrayBuffer()), selectedProject.bodySha256);
          if (
            !(await confirm(
              '替换眨眼轨道',
              '将从动作文件导入 ' +
                blinks.length +
                ' 次眨眼，精度为 1 毫秒。仅替换眨眼，不导入头部、身体及注视。可撤销。',
            ))
          )
            return;
          if (session?.project !== selectedProject || viewed) throw new Error('已切换工程或预览。');
          await commit(edit(selectedProject, { ...current(), blinks }, '导入眨眼'));
        });
      };
      files.click();
    };
    button('connect').onclick = () => void share();
    button('transfer').onclick = () =>
      run(async () => {
        if (!session || viewed) throw new Error('请先返回当前版本。');
        if (current().locked) throw new Error('局部眼球曲线与原身体绑定。请先解锁并确认注视目标。');
        if (
          await confirm(
            '为另一位角色另存动作',
            '将以当前动作建立新工程，保留眨眼时序并根据新身体重新计算注视。原工程和候选保留不变。请在新身体上检查动作和表情叠加。',
          )
        ) {
          pick(session.project);
        }
      });
    button('new').onclick = () => pick();
    button('reset').onclick = () => stage?.reset();
    button('play').onclick = () => play();
    button('stop').onclick = () => seek(0);
    input('scrub').oninput = () => seek(+input('scrub').value, true);
    input('scrub').onchange = flushView;
    input('split').oninput = () => draw();
    for (const key of ['happy', 'aa', 'protect'])
      input(key).oninput = () => {
        draw();
        candidateChecks.forEach((card) => card.review());
      };
    input('lock').onchange = () =>
      update(eyeLockChange(displayed(), input('lock').checked), '切换眼球锁定');
    select('selectBlink').onchange = () => {
      selected = select('selectBlink').value;
      refresh();
      seek(active().start + active().close);
    };
    button('insert').onclick = () => {
      const b = makeBlink(Math.max(1, Math.round(time)));
      addClip(b, '新增眨眼', b.start + b.close);
    };
    button('remove').onclick = () => update(blinkChange(selected, null), '移除眨眼');
    button('undo').onclick = () => run(() => commit(travel(session!.project, 'past')));
    button('redo').onclick = () => run(() => commit(travel(session!.project, 'future')));
    select('compare').onchange = () => {
      const p = session!.project,
        k = select('compare').value;
      const version = k === 'original' ? p.original : p.past.find((v) => v.id === k);
      show(version?.motion, version?.reason);
    };
    get('exports').onclick = () => get('exports').hidePopover();
    button('backup').onclick = () => {
      const key = opened;
      // Use the same queue as VRMA delivery so the backup includes an
      // adoption, undo or rename still waiting for storage acknowledgement.
      void run(async () => {
        if (!session || key !== opened) throw new Error('已切换工程，请重新选择要导出的工程。');
        const p = session.project;
        download(p.name + '.json', encode(p));
        notice('工程包括手改、AI 指令和候选。请另存原始 VRM。');
      });
    };
    button('deliver').onclick = () =>
      run(async () => {
        const { body, project: p } = session!;
        if (
          !(await confirm(
            '导出 VRMA 动画',
            '播放这段动作需要原始角色文件「' +
              body.meta.name +
              '」。' +
              expressionReview(session!.model, body, p.current.motion) +
              (input('happy').valueAsNumber || input('aa').valueAsNumber
                ? '试演中的叠加效果不会写入文件。'
                : '') +
              '导出不会更换伙伴当前作品。',
          ))
        )
          return;
        lifetime.signal.throwIfAborted();
        download(p.name + '.vrma', exportMotion(body, p.bodySha256, p.current.motion, session!.support));
        notice('播放时请搭配原始角色文件。');
      });
    button('saveMotion').onclick = () =>
      run(async () => {
        if (!session) return;
        const s = await host.requireScope({ feature: '保存动作工程到 Nimi', action: 'storage' }, lifetime.signal);
        await ensurePersisted(s);
        if (!get('motion').hidden) notice('动作已保存到本机');
      });
    promptField.oninput = () => {
      if (session) session.form.draft = { text: promptField.value };
      remember(true);
      updateSubmit();
    };
    promptField.onchange = flushView;
    select('partner').onchange = () => {
      if (session) session.form.partner = partners[select('partner').selectedIndex - 1];
      restorePartner();
      updateSubmit();
    };
    get('ask').onsubmit = (e) => {
      e.preventDefault();
      void ask().catch(report);
    };
    button('cancel').onclick = () => {
      if (!task?.controller || task.form !== session?.form) return;
      task.controller.abort();
      task.form.message = '已请求取消，正在核对结果。';
      workControls();
    };
  }
  bind();
  updateCrossApp();

  function setPartnerPlaceholder(text: string) {
    select('partner').replaceChildren(new Option(text, ''));
    partners = [];
    updateSubmit();
  }

  async function refreshPartners(silent = false) {
    const target = select('partner');
    const refresh = button('refreshPartners');
    let s = currentScope;
    if (!s || s.signal.aborted) {
      if (silent) {
        setPartnerPlaceholder('连接 Nimi 后选择伙伴');
        return;
      }
      try {
        s = await host.requireScope({ feature: '刷新伙伴列表', action: 'partners' }, lifetime.signal);
      } catch (e) {
        if (!lifetime.signal.aborted) report(e);
        return;
      }
    }
    refresh.disabled = true;
    target.replaceChildren(new Option('正在读取伙伴…', ''));
    partners = [];
    updateSubmit();
    try {
      const all = await s.client.agentWork.listReferences();
      if (lifetime.signal.aborted || s.signal.aborted) return;
      partners = all;
      target.replaceChildren(
        new Option(all.length ? '选择一位伙伴' : '暂无可用伙伴', ''),
        ...all.map((p, i) => new Option(p.displayName, String(i))),
      );
      restorePartner();
      updateSubmit();
    } catch (e) {
      if (!lifetime.signal.aborted && !s.signal.aborted) {
        target.replaceChildren(new Option('伙伴列表不可用', ''));
        if (!silent) report(e);
      }
    } finally {
      refresh.disabled = false;
    }
  }
  button('refreshPartners').onclick = () => void refreshPartners(false);
  void refreshPartners(true);

  function closePrivateSession() {
    if (!session || (session.origin !== 'managed' && !session.persisted)) return;
    opened++;
    opening++;
    stopSharing();
    pause();
    flushView();
    task?.controller?.abort();
    VRMUtils.deepDispose(session.model.scene);
    stage?.close();
    stage = undefined;
    session = undefined;
    viewed = undefined;
    compared = undefined;
    gazeTrial = undefined;
    draft = undefined;
    get<HTMLDialogElement>('dialog').close();
    get<HTMLDialogElement>('rename').close();
    host.onPrivateClosed?.();
  }

  function clearPrivateState() {
    task?.controller?.abort();
    receipts.clear();
    for (const [id, form] of forms) {
      if (session?.project.id === id && session.origin === 'local' && !session.persisted) form.view.attach(undefined);
      else forms.delete(id);
    }
    setPartnerPlaceholder('连接 Nimi 后选择伙伴');
    closePrivateSession();
  }

  function onScopeChange(
    nextScope: NimiAppScope | null,
    reason: NimiScopeChangeReason,
    retained: boolean,
    clearPrivate = false,
  ) {
    const previousScope = currentScope;
    currentScope = nextScope;
    if (previousScope !== nextScope) stopSharing();
    updateCrossApp();
    if (clearPrivate) {
      clearPrivateState();
    }
    if (nextScope) {
      const archive = new Archive(nextScope.client.storage.assets);
      if (session?.persisted) {
        session.form.view.attach(archive);
        void checkPending().catch(() => {});
      }
      void refreshPartners(true);
      if (session) motionActions();
      return;
    }
    if (retained || reason === 'transient-disconnect') {
      if (session) motionActions();
      return;
    }
    if (reason === 'manual-disconnect') {
      session?.form.view.attach(undefined);
      setPartnerPlaceholder('连接 Nimi 后选择伙伴');
      if (session) motionActions();
      return;
    }
    // signed-out, revoked, or non-retained session-changed: clear private Nimi state.
    if (!clearPrivate) {
      clearPrivateState();
    }
    if (session) motionActions();
  }

  return {
    open,
    importFiles,
    onScopeChange,
    away() {
      pause();
      flushView();
      position++;
    },
    close() {
      lifetime.abort();
      opened++;
      opening++;
      button('motionTab').disabled = get('motion').inert = false;
      stopSharing();
      pause();
      flushView();
      task?.controller?.abort();
      trackSize.disconnect();
      stage?.close();
      session = undefined;
      partners = [];
      get<HTMLDialogElement>('dialog').close();
      get<HTMLDialogElement>('rename').close();
    },
  };
}
