import type { NimiAppScope } from '@nimiplatform/app-shell';
import { VRMUtils, type VRM } from '@pixiv/three-vrm';
import { ZodError, type ZodNumber } from 'zod';
import { inspectBody, sha256, type Body } from './glb';
import {
  atTime,
  exportMotion,
  expressionOverlap,
  unavailableExpression,
  type ExpressionSupport,
} from './motion';
import { importBlinks } from './import-blinks';
import { askPartner, PartnerBusy, recoverPartner, WorkEnded, type Partner } from './partner';
import {
  createProject,
  edit,
  travel,
  pose,
  makeBlink,
  expressionEnd,
  makeExpression,
  faceLabel,
  numericFields,
  removeExpression,
  withExpression,
  type Expression,
  type Preset,
  offer,
  hasSuggestion,
  decide,
  preview,
  conflict,
  projectSchema,
  type Motion,
  type Project,
  type Blink,
  type Patch,
  type PartnerReceipt,
  type Suggestion,
} from './project';
import { Stage, headEffect, loadModel, reviewChanges, expressionSupport, expressionReview } from './stage';
import { Archive, encode, type OpenProject } from './storage';
import { serve, receiveSuggestion } from './integration';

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
      const b = m.blinks.find((b) => b.id === op.id);
      return b ? b.start + ' ms 眨眼 · ' + b.hold + ' → ' + op.value + ' ms' : '原眨眼已移除';
    }
    case 'insert':
      return '在 ' + op.blink.start + ' ms 添加眨眼';
  }
};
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
type Session = OpenProject & { body: Body; model: VRM; support: ExpressionSupport };

export function createEditor(scope: NimiAppScope) {
  const archive = new Archive(scope.client.storage.assets);
  let session: Session | undefined;
  let stage: Stage | undefined;
  let viewed: Motion | undefined;
  let selectedExpression = '';
  let selected = '',
    time = 0,
    playing = false,
    frame = 0,
    position = 0,
    opened = 0;
  let task: AbortController | undefined;
  const candidateChecks: (() => void)[] = [];
  const receipts = new Map<string, PartnerReceipt>();
  const tracking = document.createElement('div');
  get('workState').after(tracking);
  let checkingArchive = false;
  let sharing: AbortController | undefined;
  let partners: readonly Partner[] = [];
  let updating = Promise.resolve();
  const current = () => session!.project.current.motion;
  const active = () => current().blinks.find((b) => b.id === selected)!;
  function enqueue<T>(work: () => Promise<T>) {
    const pending = updating.then(() => {
      scope.signal.throwIfAborted();
      return work();
    });
    updating = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
  function run(work: () => Promise<void>) {
    return enqueue(work).catch((e) => {
      if (!scope.signal.aborted) report(e);
    });
  }
  function updateAddress() {
    button('connect').textContent = sharing ? '停止接收' : '接收建议';
    get('address').textContent =
      sharing && session ? session.project.id + ' · 修订 ' + session.project.revision : '';
  }
  function stopSharing() {
    sharing?.abort();
    sharing = undefined;
    updateAddress();
  }
  async function share() {
    if (sharing) {
      stopSharing();
      return;
    }
    if (!session) return;
    const projectId = session.project.id;
    const controller = new AbortController();
    sharing = controller;
    button('connect').textContent = '正在连接…';
    const signal = AbortSignal.any([scope.signal, controller.signal]);
    try {
      await serve(scope, signal, updateAddress, (call) =>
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
      if (sharing === controller) stopSharing();
    }
  }
  function pause() {
    playing = false;
    cancelAnimationFrame(frame);
    button('play').textContent = '播放';
  }
  function draw() {
    if (!session || !stage) return;
    const m = viewed ?? current();
    time = Math.min(time, m.duration);
    const baseline = input('split').checked ? (viewed ? current() : session.project.original.motion) : undefined;
    get('splitLabel').hidden = !baseline;
    get('splitLabel').textContent = viewed ? '左 · 当前    右 · 对照' : '左 · 原版    右 · 当前';
    const f = stage.show(m, time, +input('happy').value, +input('aa').value, input('protect').checked, baseline);
    get('clock').textContent = seconds(time) + ' / ' + seconds(m.duration) + ' s';
    const scrub = input('scrub');
    scrub.value = String(time);
    scrub.ariaValueText = scrub.value + ' 毫秒';
    if (f)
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
  function seek(ms: number) {
    pause();
    time = ms;
    draw();
  }
  function play() {
    if (playing) {
      pause();
      return;
    }
    if (!session) return;
    const m = viewed ?? current();
    if (time >= m.duration) time = 0;
    playing = true;
    button('play').textContent = '暂停';
    let last = performance.now();
    function tick(now: number) {
      time = Math.min(m.duration, time + Math.max(0, now - last) * Number(select('speed').value));
      last = now;
      draw();
      if (time >= m.duration) pause();
      else frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }
  async function list() {
    const entries = await archive.list();
    const items = await Promise.all(
      entries.map(async (a) => {
        const file = a.relativePath;
        const b = action(
          '工程无法读取',
          () =>
            void run(async () => {
              const open = await archive.open(file);
              await mount(open.project, await archive.body(open.project.bodySha256), open.digest);
            }),
        );
        b.dataset.id = file;
        try {
          const { project: p } = await archive.open(file);
          b.textContent = p.name;
          const small = document.createElement('small');
          small.textContent =
            'r' +
            p.revision +
            ' · ' +
            new Date(a.updatedAt).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
          b.append(small);
          b.setAttribute('aria-pressed', String(p.id === session?.project.id));
        } catch {
          b.title = '文件损坏或已不可用';
        }
        return b;
      }),
    );
    if (!scope.signal.aborted) get('recent').replaceChildren(...items);
  }
  function pick(importProject: boolean, transfer?: Project) {
    const files = input('files');
    files.value = '';
    files.accept = importProject ? '.json,.vrm' : '.vrm';
    files.multiple = importProject;
    if (importProject) notice('同时选择工程 JSON 与原始 VRM，按新副本导入。');
    files.onchange = () => {
      const set = [...(files.files ?? [])];
      files.value = '';
      run(async () => {
        const model = set.find((f) => /\.vrm$/i.test(f.name)),
          doc = set.find((f) => /\.json$/i.test(f.name));
        if (!model || set.length !== (importProject ? 2 : 1) || (importProject && !doc))
          throw new Error('请选择完整的材料。');
        if (model.size > 64 * 1024 * 1024 || (doc && doc.size > 64 * 1024 * 1024))
          throw new Error('最大文件大小为 64 MiB。');
        notice('正在核对身体和动作…');
        const bytes = new Uint8Array(await model.arrayBuffer());
        const project = doc
          ? { ...projectSchema.parse(JSON.parse(await doc.text())), id: crypto.randomUUID() }
          : createProject(model.name.replace(/\.vrm$/i, ''), await sha256(bytes), transfer?.current.motion);
        if (transfer && (session?.project !== transfer || viewed)) throw new Error('当前动作已改变，请重新选择。');
        await mount(project, bytes);
      });
    };
    files.click();
  }
  async function mount(project: Project, data: Uint8Array<ArrayBuffer>, digest?: string) {
    const body = inspectBody(data);
    if (body.limitations.length) throw new Error(body.limitations.join(' '));
    if ((await sha256(data)) !== project.bodySha256) throw new Error('身体与工程摘要不匹配，请选择原始 VRM。');
    const model = await loadModel(data);
    try {
      scope.signal.throwIfAborted();
      if (!digest) {
        await archive.storeBody(data);
        digest = (await archive.save(project)).digest;
      }
      scope.signal.throwIfAborted();
      stage ??= new Stage(get('canvas'));
      stage.set(model, body);
    } catch (e) {
      VRMUtils.deepDispose(model.scene);
      throw e;
    }
    stopSharing();
    pause();
    position++;
    opened++;
    time = 0;
    selected = project.current.motion.blinks.at(-1)!.id;
    const support = expressionSupport(model);
    session = { project, digest, body, model, support };
    selectedExpression = '';
    for (const preset of ['happy', 'aa'] as const) {
      input(preset).disabled = !support[preset];
      input(preset).value = '0';
    }
    input('protect').checked = false;
    input('protect').disabled = !support.happy;
    button('addHappy').disabled = !support.happy;
    button('addAa').disabled = !support.aa;
    checkingArchive = true;
    input('auto').checked = false;
    viewed = undefined;
    get('empty').hidden = true;
    get('workspace').hidden = false;
    get('properties').hidden = false;
    document.querySelector<HTMLElement>('.source')!.hidden = false;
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
    refresh();
    notice('已保存 · r' + project.revision);
    if (!task) get('workState').textContent = '';
    try {
      for (const receipt of await archive.outstanding(project)) receipts.set(receipt.workId, receipt);
      checkingArchive = false;
    } catch {
      if (!scope.signal.aborted) get('workState').textContent = '无法读取伙伴任务记录。请重开工程核对后再提交。';
    }
    scope.signal.throwIfAborted();
    workControls();
    const pending = pendingWork();
    if (!task && !checkingArchive && pending.length === 1) void ask(pending[0]).catch(report);
    await list();
  }
  async function commit(next: Project, sameView = false) {
    if (!session) return;
    await present(await archive.save(next, session), sameView);
  }
  async function present(saved: OpenProject, sameView: boolean) {
    if (scope.signal.aborted || !session) return;
    const next = saved.project;
    session = { ...session, ...saved };
    updateAddress();
    if (!sameView) {
      position++;
      viewed = undefined;
      pause();
      refresh();
    } else {
      candidates(true);
      if (!viewed) get('badge').textContent = '倾听 · r' + next.revision;
      input('auto').disabled = true;
      input('auto').checked = false;
    }
    notice('已保存 · r' + next.revision);
    await list();
  }
  function update(fn: (m: Motion) => Motion, reason: string, ms?: number) {
    const key = opened;
    run(async () => {
      if (!session || key !== opened || viewed) return;
      try {
        await commit(edit(session.project, fn(current()), reason));
        if (ms !== undefined) seek(ms);
      } catch (e) {
        refresh(true);
        if (e instanceof ZodError && e.issues[0].code === 'custom')
          throw new Error('未保存 · ' + reason + ' · ' + e.issues[0].message);
        throw e;
      }
    });
  }
  function modifyBlink(change: Partial<Blink>, reason: string) {
    const id = selected;
    const seekTo = { ...active(), ...change };
    update(
      (m) => ({
        ...m,
        blinks: m.blinks
          .map((b) => (b.id === id ? { ...b, ...change } : b))
          .sort((a, b) => a.start - b.start),
      }),
      reason,
      seekTo.start + seekTo.close + seekTo.hold / 2,
    );
  }
  const tracks = get('faceTracks');
  const trackHint = get('trackHint');
  const defaultHint = trackHint.textContent;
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
          width >= room ? 'inside'
          : right - end >= room ? 'after'
          : start - left >= room ? 'before'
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
  function show(m?: Motion, title = '') {
    if (!session) return;
    viewed = m;
    pause();
    position++;
    get<HTMLFieldSetElement>('controls').disabled = !!m;
    button('insert').disabled = !!m;
    button('deliver').disabled = !!m || !!unavailableExpression(session.body, current(), session.support);
    workControls();
    get('badge').textContent = m ? '对照 · ' + title : '倾听 · r' + session!.project.revision;
    const clip = m ?? current();
    input('scrub').max = String(clip.duration);
    get('ticks').replaceChildren(
      ...Array.from({ length: 6 }, (_, i) => {
        const tick = document.createElement('span');
        tick.textContent = ((clip.duration * i) / 5000).toFixed(2) + 's';
        return tick;
      }),
    );
    get('clips').replaceChildren(
      ...clip.blinks.map((b, i) => {
        const mark = action(String(i + 1), () => {
          if (!m) {
            selected = b.id;
            refresh();
          }
          seek(b.start + b.close + b.hold / 2);
        });
        mark.title = '眨眼 ' + (i + 1) + ' · 闭合 ' + b.hold + ' ms';
        mark.style.left = (100 * b.start) / clip.duration + '%';
        mark.style.width = (100 * (b.open + b.close + b.hold)) / clip.duration + '%';
        mark.setAttribute('aria-pressed', String(b.id === selected));
        return mark;
      }),
    );
    tracks.replaceChildren();
    tracks.hidden = !clip.expressions?.length;
    for (const e of clip.expressions ?? []) {
      const marker = action('', () => {
        if (!m) selectExpression(e);
        else seek(e.start + e.enter + e.hold / 2);
      });
      marker.title = faceLabel[e.preset] + ' · ' + e.start + '–' + expressionEnd(e) + ' ms';
      marker.setAttribute('aria-label', marker.title);
      const label = document.createElement('span');
      label.textContent = faceLabel[e.preset];
      marker.append(label);
      marker.dataset.preset = e.preset;
      marker.style.left = 'min(' + (e.start * 100) / clip.duration + '%, 100% - 8px)';
      marker.style.width = ((expressionEnd(e) - e.start) * 100) / clip.duration + '%';
      marker.setAttribute('aria-pressed', String(!m && e.id === selectedExpression));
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
  ) {
    const section = get(parent);
    const range = rule.minValue + '–' + rule.maxValue + (unit === 'ms' || unit === 'cm' ? ' ' : '') + unit;
    let control = section.querySelector<HTMLInputElement>(`input[name="${label}"]`);
    if (!control) {
      const row = document.createElement('label'),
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
      if (valid(v)) change(v);
    };
    return valid;
  }
  function selectExpression(e: Expression) {
    selectedExpression = e.id;
    refresh();
    seek(Math.round(e.start + e.enter + e.hold / 2));
  }
  function addExpression(preset: Preset) {
    if (!session || viewed || !session.support[preset]) return;
    const start = Math.round(time),
      m = current();
    const clips = m.expressions?.filter((e) => e.preset === preset) ?? [];
    const end = clips.find((e) => e.start > start)?.start ?? m.duration;
    if (clips.some((e) => e.start <= start && start < expressionEnd(e)) || end - start < 3) {
      notice('请将时间轴移到没有' + faceLabel[preset] + '片段的空白位置。', true);
      return;
    }
    const e = makeExpression(preset, start, end - start);
    if (session.body.preset?.[preset]?.isBinary) e.weight = 1;
    selectedExpression = e.id;
    update(
      (live) => withExpression(live, e),
      '添加' + faceLabel[preset],
      start + e.enter + Math.floor(e.hold / 2),
    );
  }
  function expressionControls(m: Motion) {
    if (!session) return;
    const options = m.expressions ?? [];
    const e = options.find((c) => c.id === selectedExpression) ?? options.at(-1);
    selectedExpression = e?.id ?? '';
    get('expressionEdit').hidden = !e;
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
    notes.textContent = expressionReview(session.model, session.body, m) + expressionOverlap(session.body, m);
    notes.hidden = !notes.textContent;
    if (!e) return;
    const change = (
      patch:
        | Partial<Pick<Expression, 'start' | 'enter' | 'hold' | 'leave' | 'weight'>>
        | { protect: boolean },
    ) => {
      const next = { ...e, ...patch };
      update(
        (live) => {
          const latest = live.expressions?.find((c) => c.id === e.id);
          if (!latest) throw new Error('表情片段已移除。');
          return withExpression(live, { ...latest, ...patch });
        },
        '调整' + faceLabel[e.preset],
        Math.round(next.start + next.enter + next.hold / 2),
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
    const p = session.project,
      m = current();
    if (!active()) selected = m.blinks.at(-1)!.id;
    const b = active();
    button('undo').disabled = !p.past.length;
    button('redo').disabled = !p.future.length;
    button('remove').disabled = m.blinks.length <= 1;
    select('compare').replaceChildren(
      new Option('当前版本', 'current'),
      new Option('原始动作', 'original'),
      ...p.past
        .slice()
        .reverse()
        .map((v) => new Option(v.reason + ' · ' + new Date(v.time).toLocaleTimeString(), v.id)),
    );
    for (const [key, label, unit] of [
      ['lean', '前倾', '°'],
      ['nod', '低头', '°'],
      ['targetCm', '目标高度', 'cm'],
      ['enter', '进入', 'ms'],
      ['leave', '回正', 'ms'],
    ] as const)
      field('angles', label, m[key], unit, numericFields.angles[key], (v) =>
        update((m) => ({ ...m, [key]: v }), label + '调整'),
      );
    if (!m.locked)
      field('angles', '片段长度', m.duration, 'ms', numericFields.angles.duration, (duration) =>
        update((m) => ({ ...m, duration }), '调整片段长度'),
      );
    else get('angles').querySelector('input[name="片段长度"]')?.closest('label')?.remove();
    input('lock').checked = !!m.locked;
    const target = atTime(session.body, m, m.enter);
    const effect = headEffect(target);
    get('gaze').textContent =
      (m.locked
        ? '曲线已锁定 · 目标偏差 ' + Math.abs(target.error).toFixed(2) + '°'
        : '跟随目标 · 眼球补偿 ' + target.required.toFixed(2) + '°') +
      ' · 头部补偿 ' +
      target.headAssist.toFixed(2) +
      '°' +
      (effect ? ' · ' + effect : '');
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
          const hold = b.hold + 80;
          if (valid(hold)) modifyBlink({ hold }, '眨眼停顿 +80 ms');
        };
    }
    expressionControls(m);
    input('auto').disabled = p.revision !== 1;
    if (input('auto').disabled) input('auto').checked = false;
    show();
    if (!unchanged) candidates();
  }
  function review(candidate: Suggestion, selected = candidate.changes.map((_, i) => i)) {
    return reviewChanges(session!.model, session!.body, current(), candidate, selected, {
      happy: +input('happy').value,
      aa: +input('aa').value,
      relaxSmile: input('protect').checked,
    });
  }
  function candidates(append = false) {
    const p = session!.project;
    const panel = get('candidates');
    // A late suggestion must not rebuild the checkboxes under the author's cursor.
    if (!append) {
      panel.replaceChildren();
      candidateChecks.length = 0;
    }
    panel.append(
      ...p.candidates.slice(panel.childElementCount).map((c) => {
        const article = document.createElement('article'),
          heading = document.createElement('strong');
        heading.textContent = c.source + ' · ' + c.request;
        article.append(heading);
        const boxes = c.changes.map((op) => {
          const label = document.createElement('label'),
            description = document.createTextNode(''),
            check = document.createElement('input');
          check.type = 'checkbox';
          check.checked = !conflict(current(), c, op);
          check.onchange = () => {
            if (viewed) show();
            checkEffects();
          };
          label.append(check, description);
          article.append(label);
          return { check, description };
        });
        const choices = () => boxes.flatMap(({ check }, i) => (check.checked ? [i] : []));
        function checkEffects(initial = false) {
          const warnings = review(c, choices());
          boxes.forEach(({ check, description }, i) => {
            const warning = warnings[i];
            if (initial && warning) check.checked = false;
            description.data = describe(c.changes[i], current()) + (warning ? ' · ' + warning : '');
          });
          return warnings;
        }
        checkEffects(true);
        candidateChecks.push(checkEffects);
        const row = document.createElement('div');
        row.className = 'row';
        row.append(
          action('对照', () => {
            try {
              if (!choices().length) throw new Error('请勾选需要对照的修改。');
              select('compare').selectedIndex = -1;
              show(preview(p, c, choices()), '伙伴候选');
            } catch (e) {
              report(e);
            }
          }),
          action('采用', () =>
            run(async () => {
              const ids = choices();
              if (!ids.length) throw new Error('请勾选要采用的修改。');
              const effects = checkEffects();
              const warnings = ids.filter((i) => effects[i]).map((i) => boxes[i].description.data);
              if (warnings.length && !(await confirm('确认冲突项', warnings.join('\n')))) return;
              if (session?.project.current !== p.current) throw new Error('工程已改变，请重新检查。');
              await commit(decide(session.project, c.id, ids, true));
            }),
          ),
          action('放弃', () =>
            run(async () => {
              if (session?.project.current === p.current) await commit(decide(session.project, c.id, [], false));
            }),
          ),
        );
        article.append(row);
        return article;
      }),
    );
  }
  function pendingWork() {
    const project = session?.project;
    if (!project) return [];
    return [...receipts.values()].filter((r) => r.projectId === project.id && !hasSuggestion(project, r.workId));
  }
  async function forget(receipt: PartnerReceipt) {
    await archive.forget(receipt);
    receipts.delete(receipt.workId);
  }
  async function finish(receipt: PartnerReceipt, message: string, initial?: OpenProject) {
    try {
      await forget(receipt);
    } catch {
      if (initial) {
        scope.signal.throwIfAborted();
        const actual = await archive.open('motion/projects/' + initial.project.id + '.json');
        scope.signal.throwIfAborted();
        if (actual.digest !== initial.digest) throw new Error('工程已更新，请重新打开。');
        if (actual.project.candidates.some((c) => c.id === receipt.workId)) {
          await present(actual, !!viewed);
          message = '未能确认初次采用，已保留候选。';
        }
      } else message += ' · 本地核对记录尚未移除。';
    }
    if (!scope.signal.aborted) get('workState').textContent = message;
  }
  function workControls() {
    const pending = pendingWork();
    button('submit').disabled = !!viewed || !!task || checkingArchive || pending.length > 0;
    tracking.replaceChildren();
    if (task) return;
    for (const receipt of pending) {
      const article = document.createElement('article');
      const note = document.createElement('p');
      note.textContent = '待核对 · ' + receipt.request;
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
            scope.signal.throwIfAborted();
            await forget(receipt);
            get('workState').textContent = '已停止本地跟踪。原任务结果未确认。';
            workControls();
          }),
        ),
      );
      article.append(note, row);
      tracking.append(article);
    }
  }
  async function ask(previous?: PartnerReceipt, cancel = false) {
    if (!session || task || (!previous && (viewed || checkingArchive || pendingWork().length))) return;
    const base = session.project;
    const before = position;
    const auto = !previous && input('auto').checked;
    const prompt = previous?.request ?? get<HTMLTextAreaElement>('prompt').value.trim();
    const agent = partners[select('partner').selectedIndex - 1];
    if (!previous && !agent) throw new Error('请先在 Nimi 中选择可用伙伴。');
    if (!prompt) throw new Error('请先输入希望伙伴修改的内容。');
    let receipt = previous,
      tracked = false;
    const controller = new AbortController();
    task = controller;
    workControls();
    button('cancel').hidden = !!previous;
    get('workState').textContent =
      base.name + (previous ? ' · 正在核对原任务，不会重新提交。' : ' · 正在提交建议请求…');
    try {
      const candidate = previous
        ? await recoverPartner(scope, base, previous, cancel)
        : await askPartner(scope, agent, base, prompt, controller.signal, async (r) => {
            receipt = r;
            receipts.set(r.workId, r);
            scope.signal.throwIfAborted();
            get('workState').textContent = base.name + ' · 伙伴正在处理。你可以继续手动编辑。';
            try {
              await archive.track(r);
              tracked = true;
            } catch {
              if (!scope.signal.aborted)
                get('workState').textContent = '任务已提交，核对记录暂时无法保存。请勿关闭 Studio。';
            }
          });
      scope.signal.throwIfAborted();
      await enqueue(async () => {
        const visible = session?.project.id === base.id;
        const open = visible ? session! : await archive.open('motion/projects/' + base.id + '.json');
        const untouched = () => {
          scope.signal.throwIfAborted();
          return auto && tracked && before === position && visible && !viewed && !controller.signal.aborted;
        };
        const needsReview = untouched() && review(candidate).some(Boolean);
        let next = offer(open.project, candidate, {
          initialRevision: base.revision,
          untouched: untouched(),
          validated: !!session && !session.body.limitations.length && !needsReview,
        });
        let initial: OpenProject | undefined;
        if (next !== open.project) {
          if (next.current !== open.project.current) {
            const saved = await archive.saveInitial(open, next, offer(open.project, candidate), untouched);
            next = saved.project;
            await present(saved, next.current === open.project.current);
            if (saved.deferred) {
              scope.signal.throwIfAborted();
              get('workState').textContent = '伙伴任务结束 · ' + base.name + ' · 已保存候选';
              return;
            }
            if (next.current !== open.project.current) initial = saved;
          } else if (visible) await commit(next, true);
          else await archive.save(next, open);
        }
        scope.signal.throwIfAborted();
        const result =
          next === open.project
            ? '已有记录'
            : next.current === open.project.current
              ? '已保存候选'
              : '已保存本地版本';
        if (receipt)
          await finish(
            receipt,
            '伙伴任务结束 · ' + base.name + ' · ' + result + (needsReview ? '，请核对冲突项。' : ''),
            initial,
          );
      });
    } catch (e) {
      if (scope.signal.aborted) return;
      if (e instanceof PartnerBusy) {
        const state = get('workState');
        state.textContent = base.name + ' · ' + e.message;
        if (before === position) state.scrollIntoView({ block: 'nearest' });
      } else if (e instanceof WorkEnded && receipt) {
        await finish(receipt, base.name + ' · ' + e.message);
      } else {
        get('workState').textContent =
          base.name +
          (receipt
            ? ' · 结果尚未确认。请在原工程核对，不会重新提交。'
            : ' · 未取得任务回执。请核对伙伴与用量，没有自动重试。');
        report(e);
      }
    } finally {
      task = undefined;
      if (!scope.signal.aborted) {
        button('cancel').hidden = true;
        workControls();
      }
    }
  }
  function bind() {
    for (const event of ['pointerdown', 'keydown', 'input', 'change', 'click', 'wheel']) {
      get('motion').addEventListener(event, () => {
        position++;
      });
    }
    button('addHappy').onclick = () => addExpression('happy');
    button('addAa').onclick = () => addExpression('aa');
    select('selectExpression').onchange = () => {
      const e = current().expressions?.find((c) => c.id === select('selectExpression').value);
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
          pick(false, session.project);
        }
      });
    button('new').onclick = button('pick').onclick = () => pick(false);
    button('open').onclick = () => pick(true);
    button('reset').onclick = () => stage?.reset();
    button('play').onclick = play;
    button('stop').onclick = () => seek(0);
    input('scrub').oninput = () => seek(+input('scrub').value);
    input('split').oninput = draw;
    for (const key of ['happy', 'aa', 'protect'])
      input(key).oninput = () => {
        draw();
        candidateChecks.forEach((update) => update());
      };
    input('lock').onchange = () => update((m) => ({ ...m, locked: m.locked ? null : pose(m) }), '切换眼球锁定');
    select('selectBlink').onchange = () => {
      selected = select('selectBlink').value;
      refresh();
      seek(active().start + active().close);
    };
    button('insert').onclick = () => {
      const b = makeBlink(Math.max(1, Math.round(time)));
      selected = b.id;
      update(
        (m) => ({ ...m, blinks: [...m.blinks, b].sort((a, b) => a.start - b.start) }),
        '新增眨眼',
        b.start + b.close,
      );
    };
    button('remove').onclick = () =>
      update((m) => ({ ...m, blinks: m.blinks.filter((b) => b.id !== selected) }), '移除眨眼');
    button('undo').onclick = () => run(() => commit(travel(session!.project, 'past')));
    button('redo').onclick = () => run(() => commit(travel(session!.project, 'future')));
    select('compare').onchange = () => {
      const p = session!.project,
        k = select('compare').value;
      const version = k === 'original' ? p.original : p.past.find((v) => v.id === k);
      show(version?.motion, version?.reason);
    };
    button('backup').onclick = () => {
      const p = session!.project;
      download('studio-r' + p.revision + '.json', encode(p));
      notice('工程包括手改、AI 指令和候选。请另存原始 VRM。');
    };
    button('deliver').onclick = () =>
      run(async () => {
        const { body, project: p } = session!;
        if (
          !(await confirm(
            '导出倾听动作',
            '导出前倾、头部、眨眼与注视曲线。' +
              (p.current.motion.expressions?.length ? '包括已制作的表情片段。' : '') +
              expressionReview(session!.model, body, p.current.motion) +
              expressionOverlap(body, p.current.motion) +
              '叠加预览不写入文件。请在目标应用选择同一 VRM。导出不会更换伙伴正式采用的作品。',
          ))
        )
          return;
        scope.signal.throwIfAborted();
        download(
          'listening-r' + p.revision + '.vrma',
          exportMotion(body, p.bodySha256, p.current.motion, session!.support),
        );
        notice('动作仅匹配身体 ' + p.bodySha256.slice(0, 12) + '…，导出时不包含身体。');
      });
    get('ask').onsubmit = (e) => {
      e.preventDefault();
      void ask().catch(report);
    };
    button('cancel').onclick = () => {
      task?.abort();
      button('cancel').hidden = true;
      get('workState').textContent = '已请求取消，正在核对结果。';
    };
  }
  bind();
  void list().catch((error) => {
    if (!scope.signal.aborted) report(error);
  });
  async function refreshPartners() {
    const target = select('partner');
    const refresh = button('refreshPartners');
    refresh.disabled = true;
    target.replaceChildren(new Option('正在读取伙伴…', ''));
    partners = [];
    try {
      const all = await scope.client.agentWork.listReferences();
      if (scope.signal.aborted) return;
      partners = all;
      target.replaceChildren(
        new Option(all.length ? '选择一位伙伴' : '暂无可用伙伴', ''),
        ...all.map((p, i) => new Option(p.displayName, String(i))),
      );
    } catch (e) {
      if (!scope.signal.aborted) {
        target.replaceChildren(new Option('伙伴列表不可用', ''));
        report(e);
      }
    } finally {
      refresh.disabled = false;
    }
  }
  button('refreshPartners').onclick = () => void refreshPartners();
  void refreshPartners();
  return {
    away() {
      pause();
      position++;
    },
    close() {
      opened++;
      stopSharing();
      pause();
      task?.abort();
      trackSize.disconnect();
      stage?.close();
      session = undefined;
      partners = [];
      get<HTMLDialogElement>('dialog').close();
    },
  };
}
