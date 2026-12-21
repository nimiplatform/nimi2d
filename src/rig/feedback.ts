import type { NimiAppScope } from '@nimiplatform/app-shell';
import { connectionNotice, isNimiConnectionRequiredError } from '../nimi-runtime';
import { choices, produce, type Choices } from './agent/run';
import { listProductions, Production } from './agent/record';
import {
  belongsTo,
  considered,
  markAccepted,
  pastDirections,
  recentFeedback,
  unanswered,
} from './agent/direction';
import { reviewChanged, savedDraft, type FeedbackDraft, type Playhead } from './document';
import { applyChoices, propose, type Choice } from './agent/reconcile';
import { authorIntent, requirementSummary } from './agent/requirements';
import { canvas, decodeCanvas, encodePNG } from './artwork';
import { inspectReference } from './reference';
import { compareTakes } from './compare-takes';
import { restPose, type Dialogue } from './rig';
import type { Active } from './project';
import { Stage, type Figure } from './stage';

type Editor = {
  current: () => Active | undefined;
  passiveScope: () => NimiAppScope | null;
  requireAi: (feature: string, withPaint: boolean) => Promise<NimiAppScope>;
  requireStorage: (feature: string) => Promise<NimiAppScope>;
  source: (work: Active) => (() => Promise<Blob>) | undefined;
  link: (work: Active, source: () => Promise<Blob>) => void;
  pair: (work: Active, image: Blob) => void;
  position: () => Playhead;
  unavailable: () => boolean;
  apply: (work: Active) => void;
  reviewEdited: () => void;
  resume: (id: string) => Promise<void>;
  message: (error: unknown) => string;
  signal: AbortSignal;
};
type Proposal = {
  job: Production;
  base: Active;
  take: Active;
  skipped: Set<string>;
  confirmed: Map<string, Figure>;
  expanded?: boolean;
};
type Discussion = { job: Production; turns: Dialogue };
type Quote = {
  work: Active;
  models: Choices;
  request: string;
  source?: () => Promise<Blob>;
  position: Playhead;
  reply?: Discussion;
};
type Session = {
  draft: FeedbackDraft;
  submitted: Set<string>;
  reply?: Discussion;
  suggestion?: Proposal;
  progress: string;
  sending?: boolean;
  pause?: boolean;
  reading?: boolean;
  unfinished?: string;
  request?: string;
};

// Projects started from layered artwork may have no linked PNG. In this
// case the displayed project is the reference, not a new illustration.
function reference(figure: Figure) {
  const view = canvas(1, 1),
    stage = new Stage(view);
  try {
    stage.load(figure);
    stage.focus('page');
    stage.draw(restPose(figure.structure.motion));
    const out = canvas(figure.page.w, figure.page.h);
    out.getContext('2d')!.drawImage(view, 0, 0, out.width, out.height);
    return out;
  } finally {
    stage.dispose();
  }
}

// @nimi-authority: rule.studio.artwork-feedback
export function feedback(root: HTMLElement, editor: Editor) {
  const el = <T extends HTMLElement = HTMLElement>(name: string) => root.querySelector<T>('#rig-' + name)!;
  const button = (key: string) => el<HTMLButtonElement>(key);
  const input = el<HTMLTextAreaElement>('comment');
  const placeholder = input.placeholder;
  const paint = el<HTMLInputElement>('allowPaint');
  const progress = el('turnProgress'),
    approve = button('approveChange');
  const dialog = el<HTMLDialogElement>('duet');
  const pairing = el<HTMLDialogElement>('pairDialog');
  const pair = button('pairReference');
  const file = el<HTMLInputElement>('pairFile');
  let picking: Active | undefined;
  const sheet = el<HTMLDialogElement>('processDialog');
  const look = button('processView');
  let frame: string | undefined;
  function releaseFrame() {
    if (frame) URL.revokeObjectURL(frame);
    frame = undefined;
    look.hidden = true;
    look.querySelector('img')!.removeAttribute('src');
    sheet.querySelector('img')!.removeAttribute('src');
  }
  look.onclick = () => {
    if (!frame || !active || !isHere(active)) return;
    sheet.querySelector('img')!.src = frame;
    sheet.showModal();
  };
  sheet.onclose = () => {
    if (!active) releaseFrame();
  };
  const sessions = new Map<string, Session>();
  const keyOf = (work: Active) => work.doc.id + '-' + work.doc.original;
  const session = (work: Active) => {
    const key = keyOf(work);
    let state = sessions.get(key);
    if (!state) {
      state = { draft: work.doc.view?.draft, submitted: new Set(), progress: '' };
      sessions.set(key, state);
    }
    return state;
  };
  function reopen(work: Active) {
    // An explicit open must read the note and choices from the same
    // revision as the picture. Keep a live turn attached to its owner.
    const key = keyOf(work);
    const prior = sessions.get(key);
    if (!prior?.sending) sessions.delete(key);
    else {
      prior.draft = savedDraft(work.doc, prior.submitted);
      if (prior === shown) input.value = prior.draft?.text ?? '';
    }
  }
  function changed(work: Active) {
    const { draft, submitted, suggestion } = session(work);
    const digest = suggestion?.job.current.candidate?.digest;
    return reviewChanged(
      work.doc,
      draft,
      submitted,
      suggestion && digest ? { digest, skipped: suggestion.skipped } : undefined,
    );
  }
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
    look.hidden = !running || !frame;
    el('talkTab').classList.toggle('waiting', !!state && (running || ready));
    el('proposal').hidden = !ready;
    el('pendingRequest').hidden = !running || ready;
    el('pendingRequest').textContent = state?.request ?? '';
    el('composer').hidden = ready || running || !!quoted;
    el('prompt').textContent = state?.reply ? '接着说' : '想改哪里？';
    input.placeholder = state?.reply ? '可以直接回答，也可以说说你的想法。' : placeholder;
    button('newTopic').hidden = !state?.reply;
    button('newTopic').disabled = !!state?.reading;
    el('turnQuote').hidden = !quoted;
    button('askForChange').disabled = !state?.draft?.text.trim() || !!active || !!state.reading;
    pair.disabled = !!active || !!state?.reading;
    button('endTurn').hidden = !running;
    button('resumeChange').hidden = !state?.unfinished || running;
    button('endTurn').disabled = !!state?.pause;
    if (ready) {
      const none = !checked().length;
      button('keepChange').disabled = none;
      const watch = button('watchChange');
      watch.disabled = none && !items.some(c => !c.blocked);
      watch.textContent = none ? '先看效果' : '对照试放';
    }
  }
  function list(work: Active, suggestion: Proposal) {
    const { job, base, take } = suggestion;
    if (compared && compared.figure === work.figure) {
      compared = work;
      return;
    }
    const receipt = job.current;
    el('lastRequest').textContent = receipt.intent;
    el('reply').textContent = receipt.result || '已保留上一步。请先查看动作。';
    const panel = el<HTMLDetailsElement>('differences');
    const fields = el('changeList');
    fields.replaceChildren();
    items = propose(base, take, work).choices;
    const conflicts = items.filter((c) => c.conflict || c.blocked || c.rebind).length;
    el('changeTitle').textContent = conflicts ? conflicts + ' 处需要你决定' : '选择改动 · ' + items.length;
    panel.open = !!conflicts || !!suggestion.expanded;
    panel.ontoggle = () => {
      suggestion.expanded = panel.open;
    };
    panel.hidden = items.length === 0;
    for (const c of items) {
      const row = document.createElement('label'),
        check = document.createElement('input');
      check.type = 'checkbox';
      check.value = c.id;
      const keys = c.edgeIds?.map(id => 'edge.' + id) ?? [c.id];
      check.checked =
        !c.blocked &&
        !keys.some(key => suggestion.skipped.has(key)) &&
        (!(c.conflict || c.rebind) || suggestion.confirmed.get(c.id) === work.figure);
      check.disabled = !!c.blocked;
      check.onchange = () => {
        for (const key of keys) {
          if (check.checked) suggestion.skipped.delete(key);
          else suggestion.skipped.add(key);
        }
        if (check.checked && (c.conflict || c.rebind)) suggestion.confirmed.set(c.id, work.figure);
        else suggestion.confirmed.delete(c.id);
        editor.reviewEdited();
        controls();
      };
      const copy = document.createElement('span');
      copy.textContent = c.label;
      const detail = document.createElement('small');
      const impact = (c.rebind ? '会改变这个部位以后的动作。' : '') +
        (c.conflict ? '保留你的修改，勾选可替换。' : '');
      detail.textContent = c.blocked || impact + c.current + ' → ' + c.proposed;
      if (c.blocked || impact) detail.className = 'warn';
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
    button('passChange').textContent = !items.length ? '继续说'
      : receipt.status === 'review' && receipt.result.trim() ? '保留当前版，接着说' : '保留当前版';
    compared = work;
  }
  function refresh() {
    const work = editor.current();
    if (!work) {
      shown = quoted = compared = undefined;
      return;
    }
    const state = session(work);
    const conversation = el('conversation');
    const expanded = shown === state && !!conversation.querySelector('details')?.open;
    if (shown !== state) {
      shown = state;
      input.value = state.draft?.text ?? '';
      paint.checked = false;
      quoted = undefined;
      compared = undefined;
      report(state, state.progress);
    }
    if (quoted && quoted.work !== work) {
      quoted = undefined;
      report(state, '工程已变动。请确认要在当前版本上试做。');
    }
    if (state.suggestion && considered(work, state.suggestion.job.current)) state.suggestion = undefined;
    conversation.replaceChildren();
    // A short answer only makes sense together with the question it answers.
    const prior: Dialogue[] = pastDirections(work).map((turn) => [...(turn.dialogue ?? []), turn]);
    const pending = state.reply?.turns ?? state.suggestion?.job.current.editBase?.dialogue;
    if (pending?.length) prior.push(pending);
    const old = document.createElement('details');
    if (work.firstRequest || prior.length > 1 || (work.firstResponse && prior.length)) {
      const summary = document.createElement('summary');
      summary.textContent = prior.length > 1 ? '更早的要求' : '初稿要求';
      old.open = expanded;
      old.append(summary);
      if (work.firstRequest) textBlock(old, work.firstRequest, 'request');
      conversation.append(old);
    }
    if (work.firstResponse) textBlock(prior.length ? old : conversation, '助手 · ' + work.firstResponse);
    for (const [i, group] of prior.entries()) {
      const parent = i === prior.length - 1 ? conversation : old;
      for (const note of group) {
        textBlock(parent, note.request, 'request');
        textBlock(parent, note.response || '已采用。');
      }
    }
    if (state.suggestion && compared !== work) {
      try {
        list(work, state.suggestion);
      } catch (e) {
        state.suggestion = undefined;
        report(state, editor.message(e), true);
      }
    }
    const hasSource = !!editor.source(work);
    pair.hidden = hasSource;
    pair.textContent = work.sourceLink || work.expectedSource ? '找回原画' : '添加参考图';
    el('paintOption').hidden = !hasSource;
    controls();
  }
  pair.onclick = () => {
    if (editor.unavailable()) {
      if (shown) report(shown, '请先结束当前试放或制作。', true);
      return;
    }
    picking = editor.current();
    file.click();
  };
  file.oncancel = () => {
    picking = undefined;
  };
  file.onchange = async () => {
    const work = picking,
      state = shown,
      selected = file.files?.[0];
    file.value = '';
    if (!selected || !state || !work || state.reading) return;
    const valid = () =>
      picking === work &&
      editor.current() === work &&
      isHere(state) &&
      !el('feedback').hidden &&
      !editor.source(work) &&
      !editor.unavailable() &&
      !state.suggestion &&
      !active &&
      !quoted;
    if (!valid()) return;
    state.reading = true;
    controls();
    try {
      const { image, matched, keep } = await inspectReference(work, selected);
      const preview = await decodeCanvas(image).catch(() => {
        throw new Error('无法打开这张原画，请检查文件是否完整。');
      });
      if (!valid()) return;
      const [first, next] = pairing.querySelectorAll('figure');
      first.append(reference(work.original));
      next.append(preview);
      el('pairHint').textContent = matched
        ? '这张图与工程记录的参考图一致。'
        : '工程没有原画记录。请核对两边的人物、姿势和位置。';
      pairing.returnValue = 'cancel';
      pairing.showModal();
      await new Promise<void>((resolve) => pairing.addEventListener('close', () => resolve(), { once: true }));
      if (pairing.returnValue !== 'use' || !valid()) return;
      const scope = editor.passiveScope();
      if (!valid()) return;
      if (scope && !scope.signal.aborted) {
        const paired = await keep(scope).catch(() => {
          throw new Error('参考图未能保存到本机，工程没有改变。请检查本机存储后重试。');
        });
        if (!valid()) return;
        editor.pair(paired, image);
      } else {
        editor.pair(work, image);
      }
      report(state, '');
    } catch (error) {
      if (valid()) report(state, editor.message(error), true);
    } finally {
      if (picking === work) picking = undefined;
      if (!pairing.open) pairing.querySelectorAll('canvas').forEach((c) => c.remove());
      state.reading = false;
      if (isHere(state)) refresh();
    }
  };
  async function recover(work: Active, state: Session) {
    const s = editor.passiveScope();
    if (!s || s.signal.aborted) return;
    const draft = savedDraft(work.doc, state.submitted);
    const here = () => !!isHere(state) && !state.sending && !state.suggestion;
    const history = await recentFeedback(work, listProductions(s), draft?.id, here);
    if (!history?.latest || !here()) return;
    if (history.submitted && draft) {
      state.submitted.add(draft.id);
      if (state.draft?.id === draft.id) {
        state.draft = undefined;
        input.value = '';
      }
      editor.reviewEdited();
    }
    const source = await Production.read(s, history.latest.id, () => {});
    if (!here()) return;
    if (
      !editor.source(work) &&
      !work.sourceLink &&
      !work.expectedSource &&
      !source.current.editBase?.stageReference
    ) {
      const png = await source.source();
      if (!here()) return;
      editor.link(work, async () => png);
    }
    if (!considered(work, source.current) || unanswered(work, source.current)) await receive(state, source);
    else state.reply = undefined;
  }
  function open() {
    const work = editor.current();
    if (!work) return;
    refresh();
    const state = session(work);
    if (state.reading || state.sending || state.suggestion) return;
    state.reading = true;
    controls();
    void recover(work, state)
      .catch((error) => {
        report(state, editor.message(error), true);
      })
      .finally(() => {
        state.reading = false;
        if (isHere(state)) refresh();
      });
  }
  input.oninput = () => {
    if (!shown) return;
    shown.draft = input.value ? { id: crypto.randomUUID(), text: input.value } : undefined;
    editor.reviewEdited();
    controls();
  };
  button('newTopic').onclick = async () => {
    const state = shown,
      reply = state?.reply;
    if (!state || !reply || state.sending || state.reading || quoted) return;
    state.reading = true;
    controls();
    try {
      await reply.job.update({ dismissed: true });
      if (state.reply === reply) state.reply = undefined;
    } catch (error) {
      report(state, editor.message(error), true);
    } finally {
      state.reading = false;
      if (isHere(state)) {
        refresh();
        input.focus();
      }
    }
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
    if (!work || !state || active || state.reading || !state.draft?.text.trim()) return;
    if (editor.unavailable()) {
      report(state, '请先结束当前试放或制作。', true);
      return;
    }
    const request = state.draft.text.trim(),
      position = editor.position(),
      reply = state.reply,
      source = editor.source(work),
      withPaint = !!source && paint.checked;
    button('askForChange').disabled = true;
    try {
      const models = await choices(await editor.requireAi('一起改 · AI 调整', withPaint), withPaint);
      if (
        !isHere(state) ||
        work !== editor.current() ||
        state.reading ||
        state.reply !== reply ||
        state.draft?.text.trim() !== request ||
        state.suggestion
      )
        return;
      if (withPaint && !models.illustrator?.mask)
        throw new Error('补画需要支持蒙版的绘图模型。也可以只调动作。');
      quoted = { work, request, models, source, position, reply };
      el('requestScope').textContent = request;
      el('requestTerms').textContent =
        (position.idleAt === undefined ? '' : '会对照待机第 ' + (position.idleAt / 1000).toFixed(2) + ' 秒的画面。') +
        models.director.provider +
        ' 最多看图和修改 ' +
        (withPaint ? 10 : 6) +
        ' 次。' +
        (source ? '发送参考图' : '发送当前工程的画面') +
        (source && work.firstRequest ? '、初稿要求' : '') +
        (source && work.firstResponse ? '、初稿说明' : '') +
        (reply ? '、试放、近期修改、上面的问答和这次回复。' : '、试放、近期修改和这次意见。') +
        (withPaint
          ? models.illustrator!.provider + ' 最多补画一次，会收到参考图、要求和选区。'
          : '不调用绘图模型。') +
        '按实际用量计费，停止后仍可能计费。' +
        requirementSummary(authorIntent(request, reply?.turns)).join('');
      report(state, '');
      approve.disabled = false;
    } catch (e) {
      if (isNimiConnectionRequiredError(e)) {
        report(state, e.result.prompted ? '' : connectionNotice(e.result), !e.result.prompted);
      } else {
        report(state, editor.message(e), true);
      }
    } finally {
      controls();
    }
  }
  async function receive(state: Session, job: Production) {
    const r = job.current;
    state.reply = undefined;
    state.unfinished = undefined;
    if (r.waiting || r.painting || r.status === 'working' || r.status === 'paused') {
      const pending = r.waiting || r.painting || r.status === 'working';
      report(state, pending ? '上一步结果待确认，未自动重发。请在制作记录核对。' : r.result, true);
      state.unfinished = r.id;
      return;
    }
    if (r.keptCurrent || !r.editBase || !r.candidate || r.candidate.digest === r.editBase.digest) {
      const work = editor.current();
      const turns = work && isHere(state) && unanswered(work, r);
      if (turns) {
        state.reply = { job, turns };
        report(state, '');
      } else if (r.status === 'review' || r.status === 'ready') report(state, r.result || '没有新的改动。');
      return;
    }
    const [base, take] = await Promise.all([job.editSource(), job.draft()]);
    if (!take) throw new Error('缺少这次修改的工程。');
    if (state.sending && active !== state) return;
    const skip = editor.current()?.doc.view?.skipped;
    state.suggestion = {
      base,
      take,
      job,
      skipped: new Set(skip?.digest === r.candidate.digest ? skip.ids : []),
      confirmed: new Map(),
    };
    if (r.status === 'review' || r.status === 'ready') report(state, '');
    if (isHere(state)) {
      compared = undefined;
      quoted = undefined;
      refresh();
    }
  }
  approve.onclick = () => void submit();
  button('resumeChange').onclick = async () => {
    const state = shown;
    if (!state?.unfinished || state.sending) return;
    try {
      await editor.resume(state.unfinished);
    } catch (error) {
      report(state, editor.message(error), true);
    }
  };
  async function submit() {
    const q = quoted,
      state = shown;
    if (!state || !q || state.reading || !state.draft || active || editor.unavailable()) return;
    approve.disabled = true;
    active = state;
    state.unfinished = undefined;
    state.sending = true;
    state.pause = false;
    quoted = undefined;
    state.request = q.request;
    report(state, '正在打开当前版本…');
    controls();
    let job: Production | undefined;
    try {
      const drawing = !!q.models.illustrator;
      const scope = await editor.requireAi('一起改 · AI 调整', drawing);
      const models = await choices(scope, drawing);
      if (JSON.stringify(models) !== JSON.stringify(q.models))
        throw new Error('模型配置已改变，请重新核对。');
      if (q.reply) {
        const prior = await Production.read(scope, q.reply.job.current.id, () => {});
        if (
          q.reply !== state.reply ||
          JSON.stringify(unanswered(q.work, prior.current)) !== JSON.stringify(q.reply.turns)
        )
          throw new Error('上次问答已改变，请重新打开「一起改」核对。');
      }
      const source = q.source ? await q.source() : await encodePNG(reference(q.work.figure));
      if (q.work !== editor.current() || !isHere(state) || state.pause || editor.unavailable())
        throw new Error('工程或编辑状态已变化，未提交。');
      const limits = { maxCalls: drawing ? 10 : 6, maxDrawings: drawing ? 1 : 0 };
      // A save while the request is being recorded must write the same
      // identity as the receipt, even if the draft was edited since saving.
      const draftId = savedDraft(q.work.doc, state.submitted)?.id ?? state.draft.id;
      state.draft = { ...state.draft, id: draftId };
      job = await Production.start(
        scope,
        new File([source], q.work.doc.name + '.png', { type: 'image/png' }),
        q.request,
        models,
        limits,
        (r) => {
          if (r.status === 'working' && r.calls) report(state, '正在试做 · ' + r.calls + ' / ' + r.maxCalls);
        },
        {
          take: q.work,
          feedback: {
            stageReference: !q.source,
            ...q.position,
            draftId,
            dialogue: q.reply?.turns,
          },
        },
      );
      if (state.draft?.id === draftId) state.draft = undefined;
      state.submitted.add(draftId);
      if (isHere(state)) {
        input.value = state.draft?.text ?? '';
        paint.checked = false;
        editor.reviewEdited();
      }
      await produce(job, models, {
        signal: editor.signal,
        show: (image, title = '试放画面') => {
          if (editor.signal.aborted || active !== state) return;
          if (frame) URL.revokeObjectURL(frame);
          frame = URL.createObjectURL(new Blob([image], { type: 'image/png' }));
          look.querySelector('img')!.src = frame;
          el('processName').textContent = title;
          el('processTitle').textContent = title;
          if (sheet.open) sheet.querySelector('img')!.src = frame;
          look.hidden = !isHere(state);
        },
        pause: () => !!state.pause,
        progress: (value) => {
          if (state.pause) return;
          report(state, value);
        },
      });
      await receive(state, job);
    } catch (e) {
      if (!editor.signal.aborted) {
        if (job) await receive(state, job).catch(() => {});
        if (isNimiConnectionRequiredError(e)) {
          report(state, e.result.prompted ? '' : connectionNotice(e.result), !e.result.prompted);
        } else {
          report(state, editor.message(e), true);
        }
      }
    } finally {
      active = undefined;
      state.sending = false;
      state.request = undefined;
      if (!sheet.open) releaseFrame();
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
      p = state?.suggestion, work = editor.current();
    if (!state || !p || !work || !isHere(state)) return;
    const turns = unanswered(work, { ...p.job.current, keptCurrent: true });
    try {
      await p.job.update(turns ? { keptCurrent: true } : { dismissed: true });
      if (p !== state.suggestion) return;
      state.suggestion = undefined;
      if (turns) state.reply = { job: p.job, turns };
      if (isHere(state)) editor.reviewEdited();
      report(state, '保留了当前版本。');
      refresh();
      if (turns && isHere(state)) input.focus();
    } catch (e) {
      report(state, editor.message(e), true);
    }
  };
  async function accept(preview: boolean) {
    const state = shown,
      p = state?.suggestion,
      current = editor.current();
    if (!state || !p || !current || !isHere(state)) return;
    const chosen = checked();
    const previewOnly = !chosen.length;
    if (previewOnly && !preview) return;
    const selection = previewOnly ? items.filter(c => !c.blocked).map(c => c.id) : chosen;
    if (!selection.length) return;
    const valid = () =>
      compared === current &&
      editor.current() === current &&
      isHere(state) &&
      p === state.suggestion &&
      !editor.unavailable() &&
      chosen.join() === checked().join();
    if (!valid()) {
      refresh();
      return;
    }
    const watch = button('watchChange'),
      keep = button('keepChange');
    watch.disabled = keep.disabled = true;
    try {
      await ensureCurrent(p, current);
      const next = await applyChoices(p.base, p.take, current, selection);
      if (next === current) throw new Error('这些修改已在当前工程中。');
      if (!valid()) throw new Error('编辑位置已变化，请重新对照。');
      const face = selection.some((id) =>
        /^motion\.(openEyes|gaze|yaw|centerGaze|blink|leftCorrection|mouth|singleOpening)/.test(id),
      );
      if (preview) {
        const accepted = await compareTakes(dialog, current, next, face, editor.position(), previewOnly);
        if (previewOnly || !accepted) return;
      }
      if (!valid()) throw new Error('编辑位置已变化，请重新对照。');
      if (preview) await ensureCurrent(p, current);
      if (!valid()) throw new Error('编辑位置已变化，请重新对照。');
      const selected = selection.length !== items.length
        ? items.filter((item) => selection.includes(item.id)).map((item) => item.label)
        : undefined;
      const accepted = markAccepted(current, next, p.job.current, selected);
      editor.apply(accepted);
      state.suggestion = undefined;
      report(state, '已采用，可撤销。');
      refresh();
      input.focus();
    } catch (e) {
      if (isNimiConnectionRequiredError(e)) {
        report(state, e.result.prompted ? '' : connectionNotice(e.result), !e.result.prompted);
      } else {
        report(state, editor.message(e), true);
      }
    } finally {
      controls();
    }
  }
  button('keepChange').onclick = () => void accept(false);
  button('watchChange').onclick = () => void accept(true);
  async function ensureCurrent(p: Proposal, work: Active) {
    const r = p.job.current;
    const latest = await Production.read(await editor.requireStorage('应用 AI 修改'), r.id, () => {});
    const now = latest.current;
    if (
      !belongsTo(work, now) ||
      considered(work, now) ||
      !['review', 'ready'].includes(now.status) ||
      now.candidate?.digest !== r.candidate?.digest
    ) {
      if (session(work).suggestion === p) session(work).suggestion = undefined;
      compared = undefined;
      throw new Error('这份修改已经更新。请重新打开「一起改」查看最新结果。');
    }
  }
  function skipped(work: Active) {
    const p = session(work).suggestion;
    if (!p) return work.doc.view?.skipped;
    if (!p.skipped.size || !p.job.current.candidate) return;
    return { digest: p.job.current.candidate.digest, ids: [...p.skipped] };
  }
  function returned(job: Production) {
    const work = editor.current();
    if (!work || !belongsTo(work, job.current)) return;
    const state = session(work);
    if (considered(work, job.current)) {
      report(state, '已处理过这一版。可以继续说想改的地方。');
      return;
    }
    if (state.suggestion?.job.current.candidate?.digest === job.current.candidate?.digest && state.suggestion)
      return;
    state.suggestion = undefined;
    compared = undefined;
    void receive(state, job)
      .then(refresh)
      .catch((error) => report(state, editor.message(error), true));
  }
  function clearPrivate() {
    sessions.clear();
    shown = undefined;
    quoted = undefined;
    compared = undefined;
    items = [];
    picking = undefined;
    pairing.close('cancel');
    sheet.close();
    releaseFrame();
    dialog.close();
    el('conversation').replaceChildren();
    progress.textContent = '';
    refresh();
  }
  function close() {
    picking = undefined;
    pairing.close('cancel');
    sheet.close();
    releaseFrame();
    dialog.close();
  }
  return {
    open,
    reopen,
    changed,
    refresh,
    draft: (work: Active) => session(work).draft,
    skipped,
    returned,
    clearPrivate,
    close,
    running: () => !!active,
  };
}
