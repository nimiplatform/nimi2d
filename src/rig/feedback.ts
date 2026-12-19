import type { NimiAppScope } from '@nimiplatform/app-shell';
import { choices, produce, type Choices } from './agent/run';
import { listProductions, Production } from './agent/record';
import { belongsTo, considered, markAccepted, pastDirections } from './agent/direction';
import { applyChoices, propose, type Choice } from './agent/reconcile';
import { requirementSummary } from './agent/requirements';
import { encodePNG } from './agent/eye-art';
import { canvas } from './artwork';
import { compareTakes } from './compare-takes';
import { restPose } from './rig';
import type { Active } from './project';
import { Stage } from './stage';

type Editor = {
  current: () => Active | undefined;
  scope: () => Promise<NimiAppScope>;
  source: (work: Active) => (() => Promise<Blob>) | undefined;
  link: (work: Active, source: () => Promise<Blob>) => void;
  time: () => number;
  unavailable: () => boolean;
  apply: (work: Active) => void;
  message: (error: unknown) => string;
  signal: AbortSignal;
};
type Proposal = { job: Production; base: Active; take: Active };
type Quote = { work: Active; models: Choices; request: string; source?: () => Promise<Blob>; at: number };
type Session = {
  draft: string;
  suggestion?: Proposal;
  progress: string;
  sending?: boolean;
  pause?: boolean;
  checked?: boolean;
  pending?: Production;
};

// Projects started from layered artwork may have no linked PNG. In this
// case the displayed project is the reference, not a new illustration.
async function reference(work: Active) {
  const view = canvas(1, 1),
    stage = new Stage(view);
  try {
    stage.load(work.figure);
    stage.focus('page');
    stage.draw(restPose(work.figure.structure.motion));
    const out = canvas(work.page.w, work.page.h);
    out.getContext('2d')!.drawImage(view, 0, 0, out.width, out.height);
    return await encodePNG(out);
  } finally {
    stage.dispose();
  }
}

// @nimi-authority: rule.studio.artwork-feedback
export function feedback(root: HTMLElement, editor: Editor) {
  const el = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>('#rig-' + name)!;
  const button = (key: string) => el<HTMLButtonElement>(key);
  const pane = el('feedback'),
    input = el<HTMLTextAreaElement>('comment');
  const paint = el<HTMLInputElement>('allowPaint');
  const progress = el('turnProgress'),
    approve = button('approveChange');
  const dialog = el<HTMLDialogElement>('duet');
  const sessions = new Map<string, Session>();
  const session = (work: Active) => {
    const key = work.doc.id + '-' + work.doc.original;
    let state = sessions.get(key);
    if (!state) sessions.set(key, (state = { draft: '', progress: '' }));
    return state;
  };
  let shown: Session | undefined, quoted: Quote | undefined, active: Session | undefined;
  let compared: Active | undefined,
    items: Choice[] = [];
  const checked = () =>
    [...el('changeList').querySelectorAll<HTMLInputElement>('input:checked')].map((c) => c.value);
  function report(state: Session, text: string, warning = false) {
    state.progress = text;
    if (state === shown) {
      progress.textContent = text;
      progress.classList.toggle('warn', warning);
    }
  }
  function isHere(state: Session) {
    const w = editor.current();
    return w && !editor.signal.aborted && state === session(w);
  }
  function textBlock(parent: HTMLElement, text: string, name = '') {
    const node = document.createElement('p');
    node.className = name;
    node.textContent = text;
    parent.append(node);
  }
  function controls() {
    const work = editor.current();
    const state = work && session(work);
    const ready = !!state?.suggestion;
    const running = !!state?.sending;
    el('talkTab').classList.toggle('waiting', !!state && (running || ready));
    el('proposal').hidden = !ready;
    el('composer').hidden = ready || running || !!quoted;
    el('turnQuote').hidden = !quoted;
    button('askForChange').disabled = !state?.draft.trim() || !!active;
    button('endTurn').hidden = !running;
    button('endTurn').disabled = !!state?.pause;
    if (ready) {
      const none = !checked().length;
      button('keepChange').disabled = button('watchChange').disabled = none;
    }
  }
  function list(work: Active, suggestion: Proposal) {
    const { job, base, take } = suggestion;
    const receipt = job.current;
    el('lastRequest').textContent = receipt.intent;
    el('reply').textContent = receipt.result || '已保留上一步。请先查看动作。';
    const panel = el<HTMLDetailsElement>('differences');
    const fields = el('changeList');
    fields.replaceChildren();
    items = propose(base, take, work).choices;
    const conflicts = items.filter((c) => c.conflict || c.blocked).length;
    el('changeTitle').textContent = conflicts ? conflicts + ' 处需要你决定' : '选择改动 · ' + items.length;
    panel.open = !!conflicts;
    panel.hidden = items.length === 0;
    for (const c of items) {
      const row = document.createElement('label'),
        check = document.createElement('input');
      check.type = 'checkbox';
      check.value = c.id;
      check.checked = !c.conflict && !c.blocked;
      check.disabled = !!c.blocked;
      check.onchange = controls;
      const copy = document.createElement('span');
      copy.textContent = c.label;
      const detail = document.createElement('small');
      detail.textContent =
        c.blocked || (c.conflict ? '保留你的修改，勾选可替换。' : '') + c.current + ' → ' + c.proposed;
      if (c.blocked || c.conflict) detail.className = 'warn';
      copy.append(detail);
      row.append(check, copy);
      fields.append(row);
    }
    const warning = el('approval');
    warning.textContent = !items.length
      ? '当前版本没有需要合入的改动。'
      : receipt.status === 'ready'
        ? ''
        : job.readyIssues().join(' ') ||
          (receipt.status === 'review' ? '这一版还需要你看过再决定。' : '这轮还没有完成。');
    warning.hidden = !warning.textContent;
    button('keepChange').hidden = button('watchChange').hidden = !items.length;
    button('passChange').textContent = items.length ? '保留当前版' : '继续说';
    compared = work;
  }
  function refresh() {
    const work = editor.current();
    if (!work) {
      shown = quoted = compared = undefined;
      return;
    }
    const state = session(work);
    if (shown !== state) {
      shown = state;
      input.value = state.draft;
      paint.checked = false;
      quoted = undefined;
      compared = undefined;
      report(state, state.progress);
    }
    if (quoted && quoted.work !== work) {
      quoted = undefined;
      report(state, '工程已变动。请确认要在当前版本上试做。');
    }
    const conversation = el('conversation');
    conversation.replaceChildren();
    const prior = pastDirections(work);
    const old = document.createElement('details');
    if (prior.length > 1) {
      const summary = document.createElement('summary');
      summary.textContent = '更早的修改 · ' + (prior.length - 1);
      old.append(summary);
      conversation.append(old);
    }
    for (const [i, note] of prior.entries()) {
      const parent = i === prior.length - 1 ? conversation : old;
      textBlock(parent, note.request, 'request');
      textBlock(parent, note.response || '已采用。');
    }
    if (state.suggestion && considered(work, state.suggestion.job.current)) state.suggestion = undefined;
    if (state.suggestion && compared !== work) {
      try {
        list(work, state.suggestion);
      } catch (e) {
        state.suggestion = undefined;
        report(state, editor.message(e), true);
      }
    }
    el('paintOption').hidden = !editor.source(work);
    controls();
  }
  async function recover(work: Active, state: Session) {
    if (state.checked || state.sending || state.suggestion) return;
    state.checked = true;
    const s = await editor.scope();
    // A saved task remains a candidate when the app is closed or the
    // author changes projects during model execution. Reading costs nothing.
    for await (const { record } of listProductions(s)) {
      if (!isHere(state) || state.sending) {
        state.checked = false;
        return;
      }
      if (!record || !belongsTo(work, record)) continue;
      const source = await Production.read(s, record.id, () => {});
      if (!editor.source(work) && !record.editBase?.stageReference) editor.link(work, () => source.source());
      if (considered(work, record)) continue;
      await receive(state, source);
      return;
    }
  }
  function open() {
    const work = editor.current();
    if (!work) return;
    refresh();
    const state = session(work);
    void recover(work, state)
      .then(() => {
        if (isHere(state)) refresh();
      })
      .catch((error) => {
        state.checked = false;
        report(state, editor.message(error), true);
      });
  }
  input.oninput = () => {
    if (!shown) return;
    shown.draft = input.value;
    controls();
  };
  button('returnToInput').onclick = () => {
    quoted = undefined;
    controls();
    input.focus();
  };
  button('askForChange').onclick = () => void quote();
  async function quote() {
    const work = editor.current(),
      state = shown;
    if (!work || !state || active || !state.draft.trim()) return;
    if (editor.unavailable()) {
      report(state, '请先结束当前试放或制作。', true);
      return;
    }
    const request = state.draft.trim(),
      source = editor.source(work),
      withPaint = !!source && paint.checked;
    button('askForChange').disabled = true;
    try {
      const models = await choices(await editor.scope(), withPaint);
      if (!isHere(state) || work !== editor.current() || state.draft.trim() !== request || state.suggestion)
        return;
      if (withPaint && !models.illustrator?.mask)
        throw new Error('补画需要支持蒙版的绘图模型。也可以只调动作。');
      quoted = { work, request, models, source, at: editor.time() };
      el('requestScope').textContent = request;
      el('requestTerms').textContent =
        models.director.provider +
        ' 最多看图和修改 ' +
        (withPaint ? 10 : 6) +
        ' 次。' +
        (source ? '发送原画' : '发送当前工程的画面') +
        '、试放、近期修改和这次意见。' +
        (withPaint
          ? models.illustrator!.provider + ' 最多补画一次，会收到原画、要求和选区。'
          : '不调用绘图模型。') +
        '按实际用量计费，停止后仍可能计费。' +
        requirementSummary(request).join('');
      report(state, '');
      approve.disabled = false;
    } catch (e) {
      report(state, editor.message(e), true);
    } finally {
      controls();
    }
  }
  async function receive(state: Session, job: Production) {
    const r = job.current;
    if (r.waiting || r.painting || r.status === 'working' || r.status === 'paused') {
      const pending = r.waiting || r.painting || r.status === 'working';
      report(state, pending ? '上一步结果待确认，未自动重发。请在制作记录核对。' : r.result, true);
      state.draft ||= r.intent;
      if (isHere(state)) input.value = state.draft;
    }
    if (!r.editBase || !r.candidate || r.candidate.digest === r.editBase.digest) {
      if (r.status === 'review' || r.status === 'ready') report(state, r.result || '没有新的改动。');
      return;
    }
    const [base, take] = await Promise.all([job.editSource(), job.draft()]);
    if (!take) throw new Error('缺少这次修改的工程。');
    state.suggestion = { base, take, job };
    if (r.status === 'review' || r.status === 'ready') report(state, '');
    if (isHere(state)) {
      compared = undefined;
      quoted = undefined;
      refresh();
    }
  }
  approve.onclick = () => void submit();
  async function submit() {
    const q = quoted,
      state = shown;
    if (!state || !q || active || editor.unavailable()) return;
    approve.disabled = true;
    active = state;
    state.sending = true;
    state.pause = false;
    quoted = undefined;
    report(state, '正在打开当前版本…');
    controls();
    let job: Production | undefined;
    try {
      const scope = await editor.scope(),
        drawing = !!q.models.illustrator;
      const models = await choices(scope, drawing);
      if (JSON.stringify(models) !== JSON.stringify(q.models))
        throw new Error('模型配置已改变，请重新核对。');
      const source = q.source ? await q.source() : await reference(q.work);
      if (q.work !== editor.current() || !isHere(state) || state.pause || editor.unavailable())
        throw new Error('工程或编辑状态已变化，未提交。');
      const limits = { maxCalls: drawing ? 10 : 6, maxDrawings: drawing ? 1 : 0 };
      job = await Production.start(
        scope,
        new File([source], q.work.doc.name + '.png', { type: 'image/png' }),
        q.request,
        models,
        limits,
        (r) => {
          if (r.status === 'working' && r.calls) report(state, '正在试做 · ' + r.calls + ' / ' + r.maxCalls);
        },
        { take: q.work, feedback: { stageReference: !q.source, at: q.at } },
      );
      state.draft = '';
      if (isHere(state)) {
        input.value = '';
        paint.checked = false;
      }
      await produce(job, models, {
        signal: editor.signal,
        pause: () => !!state.pause,
        progress: (value) => {
          if (!state.pause) report(state, value);
        },
      });
      await receive(state, job);
    } catch (e) {
      if (!editor.signal.aborted) {
        if (job) await receive(state, job).catch(() => {});
        report(state, editor.message(e), true);
      }
    } finally {
      active = undefined;
      state.sending = false;
      if (!editor.signal.aborted) refresh();
    }
  }
  button('endTurn').onclick = () => {
    if (!shown?.sending) return;
    shown.pause = true;
    controls();
    report(shown, '本步结束后暂停。已提交的步骤仍可能计费。');
  };
  button('passChange').onclick = async () => {
    const state = shown,
      p = state?.suggestion;
    if (!state || !p) return;
    try {
      await p.job.update({ dismissed: true });
      if (p === state.suggestion) state.suggestion = undefined;
      report(state, '保留了当前版本。');
      refresh();
    } catch (e) {
      report(state, editor.message(e), true);
    }
  };
  async function accept(preview: boolean) {
    const state = shown,
      p = state?.suggestion,
      current = editor.current();
    if (!state || !p || !current || !isHere(state) || !checked().length) return;
    const selection = checked();
    const valid = () =>
      compared === current &&
      editor.current() === current &&
      isHere(state) &&
      p === state.suggestion &&
      !editor.unavailable() &&
      selection.join() === checked().join();
    if (!valid()) {
      refresh();
      return;
    }
    const watch = button('watchChange'),
      keep = button('keepChange');
    watch.disabled = keep.disabled = true;
    try {
      const next = await applyChoices(p.base, p.take, current, selection);
      if (next === current) throw new Error('这些修改已在当前工程中。');
      if (!valid()) throw new Error('编辑位置已变化，请重新对照。');
      const face = selection.some((id) =>
        /^motion\.(openEyes|gaze|blink|leftCorrection|mouth|singleOpening)/.test(id),
      );
      if (preview && !(await compareTakes(dialog, current.figure, next.figure, face, editor.time()))) return;
      if (!valid()) throw new Error('编辑位置已变化，请重新对照。');
      const accepted = markAccepted(current, next, p.job.current, selection.length !== items.length);
      editor.apply(accepted);
      state.suggestion = undefined;
      report(state, '已采用，可撤销。');
      refresh();
      input.focus();
    } catch (e) {
      report(state, editor.message(e), true);
    } finally {
      controls();
    }
  }
  button('keepChange').onclick = () => void accept(false);
  button('watchChange').onclick = () => void accept(true);
  return { open, refresh, close: () => dialog.close(), running: () => !!active };
}
