import { layerName } from './layer-name';
import type {
  NimiAppScope,
  NimiScopeChangeReason,
  NimiShellRequireRuntimeOptions,
} from '@nimiplatform/app-shell';
import { Archive } from '../storage';
import { connectionNotice, isNimiConnectionRequiredError } from '../nimi-runtime';
import { projectTitle } from '../library';
import { sha256 } from '../glb';
import { SAMPLE_CHARACTER_NAME, sampleArtworkBytes } from './sample';
import { canvas, decodeCanvas, importArtwork } from './artwork';
import { addBackdrop, hasBackdrop } from './backdrop';
import { edit, importProject, pack, portable, start, unpack, withoutReview, type Playhead } from './document';
import { keepReference, readIllustration, readReference } from './reference';
import { exportGLB, Stage, wholeTakeSpan, type Figure } from './stage';
import { hasIdle, idleDuration, idlePose } from './idle';
import { canFollowTurn, turnSleeves } from './sleeve';
import { compareLayers, makeRedraw, readRedraws, suggestedLayer } from './redraw';
import {
  hasSurface,
  classify,
  blinkTiming,
  blinkReviewTime,
  gazeReviewTime,
  followTargets,
  gripFor,
  duration,
  mouthReviewTime,
  maxSwayDelayMs,
  roles,
  supportsSide,
  supportsSway,
  sample,
  type Edit,
  type Layer,
  type Motion,
  type Page,
  type Role,
  type Redraw,
  type Stain,
} from './rig';
import * as ai from './illustrate';
import {
  Production,
  afterDrawing,
  noLayerMessage,
  noLayerSource,
  answerReview,
  canAnswerReview,
  canResume,
  canRequestEyes,
  canReviewMap,
  correctionLimit,
  listProductions,
  productionBudgets,
  reviewLimit,
  type ReviewSource,
  type MapResult,
  type Receipt,
  type Limits,
} from './agent/record';
import { settleDrawingFailure } from './agent/artwork';
import { choices, previousSelection, produce, type Choices } from './agent/run';
import { portraitPreview } from './agent/eye-art';
import { draftSwing, reviewMotion } from './agent/frames';
import { takeChecks, tryDelivery } from './agent/assessment';
import { edgeLayerLimit, inspectFringe, previewFringe } from './agent/fringe';
import { inspectOpenings, recoverOpenings } from './agent/openings';
import { canRepairTrail } from './agent/trail';
import { readMap } from './agent/partition';
import { layout } from './view';
import { projects } from './shelf';
import { reviewFigure } from './visibility';
import { canTiltGaze, canYaw, gazeStudy } from './agent/gaze-study';
import { authorIntent, requirementSummary } from './agent/requirements';
import { reviewMoments } from './review';
import { prepare, matchArtwork, buildRevision, revise, sourceReview, paintedEye, type Active } from './project';
import { canCut, cutPart } from './cut';
import { bottomCrop } from './crop';
import { gripReview, releaseGrip } from './grip';
import { chooseGrip } from './grip-editor';
import { feedback } from './feedback';
import { belongsTo } from './agent/direction';
import { chooseFlex } from './flex-editor';
import { canFlex, releaseFlex } from './flex-options';
import { chooseIris, extractedEye } from './iris-editor';
import { chooseTrail } from './seam-editor';
import { chooseSpill, fringeGrid } from './spill-editor';
import { canTrimPiece, chooseScenePiece, type ScenePiece } from './scene-editor';
import { canHold } from './grip-options';
import './style.css';

function download(data: Uint8Array<ArrayBuffer>, name: string) {
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(new Blob([data]));
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 60000);
}
function slider(
  box: HTMLElement,
  label: string,
  value: number,
  min: number,
  max: number,
  step: number,
  change?: (n: number) => void,
  preview?: (n: number) => void,
) {
  let input = box.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) {
    const row = document.createElement('label');
    row.className = 'slider';
    row.textContent = label;
    input = document.createElement('input');
    input.type = 'range';
    input.setAttribute('aria-label', label);
    row.append(input, document.createElement('output'));
    box.append(row);
  }
  const output = input.nextElementSibling as HTMLOutputElement;
  Object.assign(input, { min, max, step });
  input.value = String(value);
  output.value = input.value;
  input.oninput = () => {
    output.value = input.value;
    preview?.(input.valueAsNumber);
  };
  input.onchange = () => change?.(input.valueAsNumber);
  return input;
}
function message(error: unknown) {
  if (
    typeof error === 'object' &&
    error &&
    'actionHint' in error &&
    error.actionHint === 'configure_svg_author'
  )
    return '请在 Nimi 中配置支持 SVG 的绘图模型';
  return error instanceof Error ? error.message : String(error);
}

export interface RigHost {
  getScope(): NimiAppScope | null;
  requireScope(options: NimiShellRequireRuntimeOptions, signal?: AbortSignal): Promise<NimiAppScope>;
  requireSlots(feature: string, slotIds: readonly string[], signal?: AbortSignal): Promise<NimiAppScope>;
  onPrivateClosed?: () => void;
}

export function mountRigStudio(root: HTMLElement, notifySaved: () => void, host: RigHost) {
  const studio = document.createElement('section');
  studio.className = 'rig-workspace';
  studio.innerHTML = layout.replaceAll(' id="', ' id="rig-');
  root.append(studio);
  const el = <T extends HTMLElement = HTMLElement>(id: string) => studio.querySelector<T>('#rig-' + id)!;
  const button = (id: string) => el<HTMLButtonElement>(id);
  const input = (id: string) => el<HTMLInputElement>(id);
  const select = (id: string) => el<HTMLSelectElement>(id);
  const viewport = el<HTMLCanvasElement>('canvas');
  const timeline = input('time');
  const selected = new Set<string>();
  const lifetime = new AbortController();
  const status = (text: string, error = false) => {
    el('status').textContent = text;
    el('status').classList.toggle('warn', error);
  };
  const fail = (e: unknown) => {
    if (isNimiConnectionRequiredError(e)) {
      status(e.result.prompted ? '' : connectionNotice(e.result), !e.result.prompted);
      return;
    }
    status(message(e), true);
  };
  const requireStorage = (feature: string) =>
    host.requireScope({ feature, action: 'storage' }, lifetime.signal);
  const requireAi = (feature: string, withDrawing: boolean) =>
    host.requireSlots(feature, withDrawing ? ['director', 'illustrate'] : ['director'], lifetime.signal);
  let current: Active | undefined, stage: Stage | undefined, loaded: Figure | undefined;
  let donor: { page: Page; generated: boolean; name: string } | undefined;
  let trial: Active | undefined;
  let reviewed: { target: Layer; source: Layer; replace: Layer; insert?: Redraw['insert'] } | undefined;
  let frame = 0,
    playing = false,
    epoch = 0,
    busy = false;
  let rect: Stain['rect'],
    rgb: NonNullable<Stain['sample']>['rgb'] | undefined,
    picking = false;
  let reference: string | undefined;
  let selectedPNG: File | undefined;
  // The comparison image can belong to a different, still-running take.
  // Keep the actual source with the immutable artwork used to build it.
  const artwork = new WeakMap<Figure, () => Promise<Blob>>();
  const fringe = el<HTMLDialogElement>('fringe');
  const spillDialog = el<HTMLDialogElement>('spillDialog');
  const spill = button('spill');
  const holdDialog = el<HTMLDialogElement>('holdDialog');
  const gazeDialog = el<HTMLDialogElement>('gazeDialog');
  const irisDialog = el<HTMLDialogElement>('irisDialog');
  const checkFringe = button('checkFringe');
  const findPaint = button('findPaint');
  const restoreInk = el<HTMLDialogElement>('restoreInk');
  const trailDialog = el<HTMLDialogElement>('trailDialog');
  const repair = button('repairTrail');
  let sheet: string | undefined;
  // The history view shares the actual stage and transport with the
  // editor. Previewing a production never makes it the editable document.
  let reviewing: Figure | undefined;
  let playingTake: number | undefined;
  const backdrop = button('backdrop');
  const scenePiece = button('scenePiece');
  const pieceDialog = el<HTMLDialogElement>('pieceDialog');
  const trimPiece = button('trimPiece');
  let withScene: Active | undefined;
  let piece: ScenePiece | undefined;
  const selectedTake = () => {
    if (withScene && reviewing === withScene.figure) return withScene;
    if (piece && reviewing === piece.work.figure) return piece.work;
    return candidate;
  };
  function endMotionReview() {
    playingTake = undefined;
    button('motionView').hidden = true;
    button('motionView').textContent = '动作';
    if (!reviewing) return;
    if (playing) seek(timeline.valueAsNumber);
    reviewing = undefined;
    el('moments').replaceChildren();
    button('reviewGaze').hidden = true;
    withScene = undefined;
    pieceDialog.close('cancel');
    piece = undefined;
    backdrop.hidden = scenePiece.hidden = true;
    scenePiece.textContent = '圈选静物';
    scenePiece.setAttribute('aria-pressed', 'false');
    backdrop.setAttribute('aria-pressed', 'false');
    button('adopt').textContent = '打开工程，继续改';
    el('sceneNote').hidden = true;
    studio.classList.remove('reviewing');
    viewport.hidden = true;
    viewport.setAttribute('aria-label', '原画画布');
  }
  let pickedMap: MapResult | undefined;
  function clearFilm() {
    pickedMap = undefined;
    endMotionReview();
    if (sheet) URL.revokeObjectURL(sheet);
    sheet = undefined;
    el('film').hidden = el('filmViews').hidden = true;
    el('detailsView').hidden = button('zoomParts').hidden = true;
    el('detailsView').replaceChildren();
    el('film').removeAttribute('src');
    button('frames').textContent = '试放画面';
    button('useRegions').hidden = true;
  }
  const views = { still: 'comparison', motionView: 'canvas', frames: 'film', zoomParts: 'detailsView' };
  function showFrames(view: keyof typeof views) {
    if (current || (view === 'motionView' && !reviewing)) return;
    if (playing && view !== 'motionView') pausePlayback();
    studio.classList.toggle('reviewing', view === 'motionView');
    for (const [id, pane] of Object.entries(views)) {
      el(pane).hidden = id !== view;
      button(id).setAttribute('aria-pressed', String(id === view));
    }
    if (view === 'motionView') draw();
  }
  button('still').onclick = () => showFrames('still');
  button('motionView').onclick = () => {
    if (!jobAbort) return showFrames('motionView');
    void previewDraft();
  };
  async function previewDraft() {
    const owner = production;
    const pending = jobAbort;
    const take = owner?.current.candidate;
    if (!owner || !take || !pending || current) return;
    if (reviewing && (playingTake === take.number || owner.playableTake !== take.number))
      return showFrames('motionView');
    const control = button('motionView');
    control.disabled = true;
    const valid = () => jobAbort === pending && !pending.signal.aborted && !lifetime.signal.aborted &&
      !current && !candidate && owner === production && !root.hidden && !control.hidden;
    try {
      const work = await owner.preview();
      if (!valid() || owner.current.candidate?.digest !== take.digest) return;
      if (owner.playableTake !== take.number) return;
      stage ??= new Stage(viewport);
      const keepPlace = reviewing && !playing && timeline.valueAsNumber > 0;
      if (playing) seek(timeline.valueAsNumber);
      if (!reviewing) select('focus').value = 'all';
      reviewing = work.figure;
      playingTake = take.number;
      viewport.setAttribute('aria-label', '制作中的动作预览');
      control.textContent = '动作草稿';
      button('play').disabled = false;
      if (!keepPlace) {
        showIdle(false);
        timeline.valueAsNumber = 0;
      }
      showFrames('motionView');
      if (!keepPlace && !matchMedia('(prefers-reduced-motion: reduce)').matches) togglePlay(true);
    } catch {
      if (valid()) control.textContent = '重新试播';
    } finally {
      control.disabled = false;
    }
  }
  button('frames').onclick = () => showFrames('frames');
  button('zoomParts').onclick = () => showFrames('zoomParts');
  function showFilm(
    frame: Uint8Array<ArrayBuffer>,
    name = '试放画面',
    details?: HTMLCanvasElement,
    detailName?: string,
    making = false,
  ) {
    if (lifetime.signal.aborted || current || !reference) return;
    button('frames').hidden = false;
    button('frames').textContent = reviewing && name === '试放画面' ? '关键帧' : name;
    el('film').setAttribute('alt', name);
    const selected =
      reviewing && !viewport.hidden && (making || name === '试放画面')
        ? 'motionView'
        : !sheet
          ? making ? 'still' : 'frames'
          : !el('comparison').hidden
            ? 'still'
            : details && !el('detailsView').hidden
              ? 'zoomParts'
              : 'frames';
    button('zoomParts').hidden = !details;
    button('zoomParts').textContent = detailName ?? '局部对照';
    el('detailsView').setAttribute('aria-label', detailName ?? '同一位置的原画、静止与动作对照');
    el('detailsView').replaceChildren(...(details ? [details] : []));
    if (sheet) URL.revokeObjectURL(sheet);
    sheet = URL.createObjectURL(new Blob([frame], { type: 'image/png' }));
    el<HTMLImageElement>('film').src = sheet;
    el('filmViews').hidden = false;
    showFrames(selected);
  }
  const shade = slider(el('shade'), '亮度', 0.7, 0.15, 1.5, 0.05);
  const tolerance = slider(el('tolerance'), '色差', 0.15, 0, 1, 0.01);
  const buttons = ['save', 'copy', 'carry', 'play', 'reset', 'deliver'];
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      busy = false;
    }
  };
  const changed = () => current && (current.saved !== current.doc.revision || directions.changed(current));
  async function allowReplace() {
    if (!current || !changed()) return true;
    const work = current,
      dialog = el<HTMLDialogElement>('unsaved');
    if (dialog.open) return false;
    el('unsavedText').textContent =
      '「' +
      projectTitle(work.doc.name) +
      '」有未保存的修改。放弃后将无法恢复这些修改。' +
      (trial ? '请先结束试放再保存。' : '');
    dialog.querySelector<HTMLButtonElement>('[value=save]')!.disabled = !!trial;
    dialog.returnValue = 'keep';
    dialog.showModal();
    await new Promise<void>((resolve) => dialog.addEventListener('close', () => resolve(), { once: true }));
    if (lifetime.signal.aborted || work !== current) return false;
    return dialog.returnValue === 'discard' || (dialog.returnValue === 'save' && (await saveCurrent()));
  }
  const saveNotice = '已保存到本机。';
  const pendingNotice = '还有新的修改未保存。';
  function refreshSaved() {
    if (!current) return;
    el('saved').textContent = changed() ? '未保存' : current.digest ? '已保存' : '来自文件';
    const last = el('status').textContent;
    if (last === saveNotice || last === pendingNotice) status('');
  }
  function refreshTitle() {
    if (!current) return;
    showLayerActions();
    const { doc } = current;
    el('title').textContent = projectTitle(doc.name);
    refreshSaved();
    button('save').textContent = current.digest ? '保存' : '保存到本机';
    button('title').disabled = !!trial;
    button('export').disabled = !!trial;
    button('undo').disabled = !doc.past.length;
    button('redo').disabled = !doc.future.length;
    // The author can save just the playhead or their review choices.
    button('save').disabled = !!trial;
    button('deliver').disabled = current.figure.issues.length > 0;
  }
  let tool = 'bind';
  studio.classList.add('empty');
  function inspect(next: string) {
    if (next !== 'layer') cancelSample();
    const talking = next === 'feedback';
    const switching = talking !== studio.classList.contains('directing');
    studio.classList.toggle('directing', talking);
    for (const b of studio.querySelectorAll<HTMLButtonElement>('[data-pane]')) {
      b.setAttribute('aria-pressed', String(b.dataset.pane === next));
      el(b.dataset.pane!).hidden = b.dataset.pane !== next;
    }
    studio.querySelector('.scroll')!.scrollTop = 0;
    if (talking) directions.open();
    if (switching && current) draw();
  }
  function editTool(next: string) {
    if (next !== 'shadeTool' || !selected.size) cancelSample();
    tool = next;
    el('editTools').hidden = !selected.size;
    for (const b of studio.querySelectorAll<HTMLButtonElement>('[data-tool]')) {
      b.disabled = b.dataset.tool !== 'shadeTool' && selected.size !== 1;
      b.setAttribute('aria-pressed', String(b.dataset.tool === next));
      el(b.dataset.tool!).hidden = b.dataset.tool !== next || !selected.size;
    }
  }
  for (const b of studio.querySelectorAll<HTMLButtonElement>('[data-pane]'))
    b.onclick = () => inspect(b.dataset.pane!);
  for (const b of studio.querySelectorAll<HTMLButtonElement>('[data-tool]'))
    b.onclick = () => editTool(b.dataset.tool!);
  el('exports').addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open')
      el('framed').hidden = !current || button('deliver').disabled || wholeTakeSpan(current.figure) <= 1;
  });
  el('exports').onclick = () => el('exports').hidePopover();
  function currentLayer() {
    return selected.size === 1 ? current?.page.layers.find((l) => selected.has(l.id)) : undefined;
  }
  const idle = button('idle');
  const idleTime = input('idleTime');
  idleTime.max = String(idleDuration);
  const listening = timeline.closest<HTMLElement>('.take')!;
  function showIdle(on: boolean) {
    idleTime.hidden = !on;
    listening.hidden = on;
    idle.setAttribute('aria-pressed', String(on));
    idle.textContent = on ? '回到倾听' : '看待机';
  }
  function editorPosition(): Playhead {
    return { at: timeline.valueAsNumber, ...(!idleTime.hidden && { idleAt: idleTime.valueAsNumber }) };
  }
  function restorePosition({ at, idleAt }: Playhead) {
    pausePlayback();
    timeline.valueAsNumber = at;
    idleTime.valueAsNumber = idleAt ?? 0;
    showIdle(idleAt !== undefined);
    draw();
  }
  function draw(preview?: Motion) {
    const directing = studio.classList.contains('directing');
    const figure = current
      ? !directing && input('original').checked
        ? current.original
        : (trial?.figure ?? current.figure)
      : reviewing;
    if (!figure || !stage || (!current && viewport.hidden)) return;
    if (loaded !== figure) {
      stage.load(figure);
      if (!current && reviewing && playingTake === undefined) {
        reviewMoments(el('moments'), stage, viewport, figure, (ms, focus) => {
          if (reviewing !== figure || current || jobAbort) return;
          showFrames('motionView');
          select('focus').value = focus;
          stage!.focus(focus);
          seek(ms);
        });
      }
      stage.focus(select('focus').value);
      loaded = figure;
      showRange();
    }
    const active = trial && reviewed?.insert ? reviewed.replace : currentLayer();
    const activeBinding = active && figure.structure.bindings.get(active.id);
    const part =
      active &&
      activeBinding &&
      figure.parts.find(
        (p) =>
          p.layer.id === active.id ||
          (['iris', 'light'].includes(activeBinding.role) &&
            p.joint.role === 'white' &&
            p.joint.dir === (active.x + active.w / 2 >= p.joint.headX ? 1 : -1)),
      );
    const motion = preview ?? figure.structure.motion;
    idle.hidden = !hasIdle(motion);
    if (idle.hidden && !idleTime.hidden) {
      pausePlayback();
      showIdle(false);
    }
    const waiting = !idleTime.hidden;
    const counter = waiting ? idleTime : timeline;
    const end = waiting ? idleDuration : duration;
    const t = counter.valueAsNumber;
    stage.draw(
      waiting ? idlePose(motion, t) : sample(motion, t),
      current && !directing && input('wire').checked && !picking ? part?.layer.id : undefined,
      current && !directing && input('solo').checked ? part?.layer.id : undefined,
      current && !directing && !playing && !picking && !trial && !input('original').checked && !input('wire').checked
        ? part && selected.size === 1
          ? new Set([part.layer.id])
          : selected
        : undefined,
    );
    if (!waiting) el('cursor').style.left = (100 * t) / duration + '%';
    el('timecode').textContent = reviewing || directing || waiting
      ? (t / 1000).toFixed(2) + ' / ' + (end / 1000).toFixed(2) + ' 秒'
      : t + ' ms';
    counter.ariaValueText = t + ' 毫秒';
  }
  const locate = button('locate');
  let visiting = false;
  function clearLocation() {
    locate.hidden = true;
    visiting = false;
    locate.onclick = null;
  }
  function offerFrame(label: string, ms: number) {
    if (playing || visiting) return;
    const figure = current?.figure;
    locate.textContent = '查看' + label;
    locate.hidden = idleTime.hidden && timeline.valueAsNumber === ms && !input('original').checked && !input('compare').checked;
    locate.onclick = () => {
      const back = editorPosition();
      const original = input('original').checked,
        reference = input('compare').checked;
      input('original').checked = input('compare').checked = false;
      showReference();
      seek(ms);
      visiting = true;
      locate.hidden = false;
      locate.textContent = (back.idleAt === undefined ? '返回 ' : '返回待机 ') + (back.idleAt ?? back.at) + ' ms';
      locate.onclick = () => {
        input('original').checked = original;
        input('compare').checked = reference;
        showReference();
        restorePosition(back);
        if (figure === current?.figure) offerFrame(label, ms);
      };
    };
  }
  function pausePlayback() {
    clearLocation();
    cancelAnimationFrame(frame);
    playing = false;
    button('play').textContent = '播放';
  }
  function seek(ms: number) {
    pausePlayback();
    showIdle(false);
    timeline.valueAsNumber = ms;
    draw();
  }
  function togglePlay(once = false) {
    if (playing) {
      pausePlayback();
      draw();
      return;
    }
    if (current && !studio.classList.contains('directing')) clearRange();
    if (current && input('compare').checked) {
      input('compare').checked = false;
      showReference();
    }
    clearLocation();
    playing = true;
    button('play').textContent = '暂停';
    const counter = idleTime.hidden ? timeline : idleTime;
    const end = Number(counter.max);
    const start = performance.now() - (counter.valueAsNumber === end ? 0 : counter.valueAsNumber);
    function tick(time: number) {
      if (!playing) return;
      const elapsed = Math.max(0, time - start);
      if ((once || reviewing) && counter === timeline && elapsed >= duration) {
        seek(once ? 0 : duration);
        return;
      }
      counter.valueAsNumber = Math.round(elapsed % end);
      if (studio.offsetWidth) draw();
      if (playing) frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }
  button('play').onclick = () => togglePlay();
  button('reset').onclick = () => {
    if (idleTime.hidden) return seek(0);
    pausePlayback();
    idleTime.value = '0';
    draw();
  };

  idle.onclick = () => {
    if (!idleTime.hidden) return seek(timeline.valueAsNumber);
    pausePlayback();
    idleTime.value = '0';
    showIdle(true);
    draw();
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) togglePlay();
  };
  idleTime.oninput = () => {
    pausePlayback();
    draw();
  };

  timeline.oninput = () => seek(timeline.valueAsNumber);
  for (const id of ['wire', 'solo']) input(id).onchange = () => draw();
  input('original').onchange = () => {
    cancelSample();
    clearTrial();
    draw();
  };
  function focusStage() {
    stage?.focus(select('focus').value);
    draw();
    showRange();
  }
  select('focus').onchange = focusStage;
  button('framePreview').onclick = () => {
    if (!current) return;
    input('original').checked = input('compare').checked = false;
    showReference();
    select('focus').value = 'page';
    focusStage();
    select('focus').focus();
  };
  input('compare').onchange = () => {
    if (input('compare').checked && playing) seek(timeline.valueAsNumber);
    cancelSample();
    clearTrial();
    showReference();
    describeShadeRange();
  };
  function showReference() {
    showLayerActions();
    el('comparison').hidden = !input('compare').checked;
    viewport.hidden = !current || input('compare').checked;
    el('intro').hidden = !!current || input('compare').checked;
  }

  function swatch(id: string, layer?: Layer) {
    const panel = el<HTMLCanvasElement>(id);
    const ctx = panel.getContext('2d')!;
    ctx.clearRect(0, 0, panel.width, panel.height);
    if (!layer) return;
    const scale = Math.min(panel.width / layer.w, panel.height / layer.h);
    ctx.drawImage(
      layer.texture,
      (panel.width - layer.w * scale) / 2,
      (panel.height - layer.h * scale) / 2,
      layer.w * scale,
      layer.h * scale,
    );
  }
  function clearTrial() {
    const active = !!trial;
    trial = undefined;
    button('adoptLayer').disabled = true;
    el('previewNote').textContent = '';
    if (current) {
      button('copy').disabled = button('carry').disabled = false;
      refreshTitle();
    }
    button('previewLayer').textContent = '试放这一层';
    if (active && current) {
      showChecks(current);
      status('已退出试放，保留当前工程。');
      draw();
    }
  }
  function describeRedraw(target?: Layer) {
    clearTrial();
    reviewed = undefined;
    el('redraw').hidden = !donor;
    if (!current || !donor) {
      select('placement').onchange = select('insertRole').onchange = select('donorLayer').onchange = null;
      return;
    }
    const { page, name, generated } = donor;
    el('donorName').textContent = (generated ? 'AI 候选 · ' : '重绘稿 · ') + name;
    swatch('beforeLayer', target);
    swatch('afterLayer');
    const options = select('donorLayer'),
      placement = select('placement'),
      insertRole = select('insertRole');
    const prior = options.value;
    const existing = new Set(current.page.layers.map((l) => l.name));
    const suggested = target ? suggestedLayer(current.page, page, target) : undefined;
    options.replaceChildren(
      new Option('请选择对应层', ''),
      ...page.layers.map(
        (l, i) =>
          new Option(l.name + ' · ' + (i + 1) + (existing.has(l.name) ? '' : ' · 本稿无同名层'), l.id),
      ),
    );
    options.value = placement.value === 'replace' ? (suggested?.layer?.id ?? '') : prior;
    options.disabled = !target;
    button('previewLayer').disabled = true;
    input('keepBind').checked = true;
    input('keepShade').checked = true;
    const binding = target ? current.figure.structure.bindings.get(target.id) : undefined;
    const tinted = target && current.figure.structure.stains.some((s) => s.layers.includes(target.id));
    const inspect = () => {
      clearTrial();
      reviewed = undefined;
      const source = page.layers.find((l) => l.id === options.value);
      const add = placement.value !== 'replace';
      el('bindingChoice').hidden = add || !binding || Object.keys(binding).length <= 1;
      el('shadeChoice').hidden = add || !tinted;
      el('insertBinding').hidden = !add || !source;
      swatch('afterLayer', source);
      button('previewLayer').disabled = !target || !source;
      if (!current || !target || !source) {
        el('mapping').textContent = !target
          ? '请先在左侧只选一层。'
          : add
            ? '请选择要补入的图层，原有图层不会被替换。'
            : (suggested?.message ?? '');
        return;
      }
      const result = compareLayers(current.page, page, target, source);
      const dimensions = (l: Layer) => Math.round(l.w) + ' × ' + Math.round(l.h);
      if (add) {
        const position = placement.value === 'front' ? 'front' : 'back';
        const replace = { ...result.replace, name: source.name, id: 'p' + (128 + current.doc.revision) };
        reviewed = { target, source, replace, insert: { anchor: target.id, position } };
        el('mapping').textContent =
          '将 ' +
          source.name +
          ' 作为新图层放在 ' +
          target.name +
          (position === 'front' ? ' 前面。' : ' 后面。') +
          '新尺寸 ' +
          dimensions(replace) +
          '。' +
          (existing.has(source.name) ? '工程内已有同名层，请确认是否需要重复补入。' : '') +
          '请试放检查部位和遮挡。';
        return;
      }
      el('mapping').textContent = [
        target.name +
          ' ← ' +
          source.name +
          '。' +
          dimensions(target) +
          ' → ' +
          dimensions(result.replace) +
          '。',
        source === suggested?.layer ? '同名层仅供定位。' : '手动指定的对应层，请核对角色左右与部位。',
        result.sameOutline ? '轮廓一致。' : '轮廓或位置已改变，将按新形状重绑。请检查相邻部位与遮挡。',
        binding?.role === 'sleeve' ? '手臂支点保持不变，请检查袖口搭接。' : '',
        binding?.role === 'face' || binding?.role === 'body'
          ? '脸部与躯干会影响整体联动，请检查其他部位。'
          : '',
        result.reversed ? '两稿的相对层序不同，保留当前工程画序。' : '',
        result.rescaled ? '新稿按原画布比例对齐。' : '',
      ].join('');
      reviewed = { target, source, replace: result.replace };
    };
    placement.onchange = () => {
      options.value = placement.value === 'replace' ? (suggested?.layer?.id ?? '') : '';
      inspect();
    };
    options.onchange = () => {
      const source = page.layers.find((l) => l.id === options.value);
      if (source) insertRole.value = classify(source.name);
      inspect();
    };
    insertRole.onchange = inspect;
    inspect();
  }
  function offerRedraw(page: Page, name: string, generated: boolean) {
    if (!current) throw new Error('请先打开待修改的工程');
    if (page.w * current.page.h !== page.h * current.page.w)
      throw new Error('两份画布比例不同，请先对齐原画边界');
    donor = { page, name, generated };
    inspect('layer');
    editTool('redrawTool');
    select('placement').value = 'replace';
    describeRedraw(currentLayer());
    status('已读取候选。请核对目标层并试放，原稿未修改。');
  }
  button('redrawFile').onclick = () => input('redrawInput').click();
  input('redrawInput').onchange = () => {
    const file = input('redrawInput').files?.[0];
    input('redrawInput').value = '';
    if (!file || !current) return;
    const owner = current.doc.id;
    void run(async () => {
      if (file.size > 64 * 1024 * 1024 || !/[.](svg([.]txt)?|psd)$/i.test(file.name))
        throw new Error('请选择 64 MiB 以内的分层 SVG 或 PSD');
      const page = await importArtwork(
        new Uint8Array(await file.arrayBuffer()),
        /[.]psd$/i.test(file.name) ? 'psd' : 'svg',
      );
      lifetime.signal.throwIfAborted();
      if (current?.doc.id !== owner) throw new Error('工程已切换，请在目标工程中重新选择重绘稿。');
      offerRedraw(page, file.name, false);
    });
  };
  button('redrawAi').onclick = () => {
    const result = candidate;
    if (result) void run(async () => offerRedraw(result.page, result.doc.name, true));
  };
  input('keepBind').onchange = input('keepShade').onchange = clearTrial;
  button('previewLayer').onclick = () =>
    void run(async () => {
      if (trial) {
        clearTrial();
        return;
      }
      const w = current,
        pair = reviewed;
      if (!w || !pair || !donor) return;
      const binding = w.figure.structure.bindings.get(pair.target.id)!;
      const retain = input('keepBind').checked,
        keepShade = input('keepShade').checked;
      const action = await makeRedraw(
        pair.replace,
        pair.source,
        pair.insert
          ? { role: select('insertRole').value as Role }
          : retain
            ? binding
            : { role: binding.role },
        donor.generated,
        keepShade,
        pair.insert,
      );
      const doc = edit(w.doc, action);
      pack({ ...w, doc });
      const textures = await readRedraws(w.original.page, doc.past);
      lifetime.signal.throwIfAborted();
      if (
        w !== current ||
        pair !== reviewed ||
        retain !== input('keepBind').checked ||
        keepShade !== input('keepShade').checked
      )
        throw new Error('编辑依据已改变，请按最新工程重新试放。');
      const figure = buildRevision(w.original, doc.past, textures);
      trial = { ...w, doc, textures, figure, page: figure.page };
      refreshTitle();
      input('original').checked = false;
      input('compare').checked = false;
      el('comparison').hidden = true;
      viewport.hidden = false;
      button('previewLayer').textContent = '返回当前';
      button('adoptLayer').disabled = false;
      button('deliver').disabled =
        button('save').disabled =
        button('copy').disabled =
        button('carry').disabled =
          true;
      const missed =
        (figure.missedMasks.get(pair.target.id) ?? 0) > (w.figure.missedMasks.get(pair.target.id) ?? 0);
      const alerts = showChecks(trial);
      el('previewNote').classList.toggle('warn', missed || !!alerts.length);
      el('previewNote').textContent =
        '正在试放。' +
        (missed ? '原选区调色未命中，请检查新轮廓或取色范围。' : '') +
        (alerts.join(' · ') || '确认后才会写入工程，可撤销。');
      status(
        (pair.insert ? '预览补层 · ' : '预览重绘 · ') +
          pair.replace.name +
          '。未写入工程，编辑其他内容会退出试放。',
      );
      draw();
    });
  button('dismissLayer').onclick = () => {
    donor = undefined;
    describeRedraw(currentLayer());
    status('已返回当前工程。');
  };
  button('adoptLayer').onclick = () => {
    if (!trial || !current || !reviewed) return;
    current = trial;
    trial = undefined;
    const name = reviewed.replace.name;
    const verb = reviewed.insert ? '已补入 ' : '已替换 ';
    if (reviewed.insert) {
      selected.clear();
      selected.add(reviewed.replace.id);
    }
    donor = undefined;
    renderLayers(current);
    refresh();
    status(verb + name + ' 并保留当前动作。可撤销，请保存工程。');
  };
  function spillLayer() {
    const layer = currentLayer();
    if (
      !current ||
      !layer ||
      !artwork.has(current.original) ||
      trial ||
      rgb ||
      picking ||
      input('original').checked ||
      input('compare').checked ||
      !current.original.page.layers.some((l) => l.id === layer.id) ||
      !current.figure.parts.some((p) => p.layer === layer && hasSurface(p.joint.role))
    )
      return;
    return layer;
  }
  function spillArea(layer?: Layer) {
    if (!current || !layer || !rect) return;
    const { w, h } = current.page;
    const [x, y, right, bottom] = rect.map((n, i) => Math.round(n * (i % 2 ? h : w)));
    if (
      (right - x) * (bottom - y) < 2 ||
      layer.x >= right ||
      layer.y >= bottom ||
      layer.x + layer.w <= x ||
      layer.y + layer.h <= y
    )
      return;
    return { x, y, w: right - x, h: bottom - y };
  }
  const cropKeys = '方向键移动选框，Shift 加方向键调整大小，按住 Alt 加速。';
  function showLayerActions() {
    const target = spillLayer();
    spill.hidden = !spillArea(target);
    input('crop').title = target ? cropKeys : '';
    const selecting =
      !!trial || !!rect || !!rgb || picking || input('original').checked || input('compare').checked;
    checkFringe.hidden =
      !current ||
      !artwork.has(current.original) ||
      selected.size < 1 ||
      selected.size > edgeLayerLimit ||
      selecting ||
      !current.figure.parts.some((p) => selected.has(p.layer.id) && hasSurface(p.joint.role));
    const layer = currentLayer();
    trimPiece.hidden = !current || !layer || selecting || !canTrimPiece(current.figure.structure, layer.id);
    repair.hidden = !current || !layer || selecting || !canRepairTrail(current, layer.id);
    findPaint.hidden =
      !trimPiece.hidden ||
      checkFringe.hidden ||
      current?.doc.kind !== 'psd' ||
      !layer ||
      current.figure.structure.bindings.get(layer.id)?.role !== 'stationary';
  }
  trimPiece.onclick = () =>
    void run(async () => {
      const work = current,
        layer = currentLayer();
      if (!work || !layer || trimPiece.hidden) return;
      const part = work.figure.parts.find((p) => p.layer === layer);
      if (!part) return;
      if (playing) seek(timeline.valueAsNumber);
      const selected = await chooseScenePiece(pieceDialog, work, { erase: part }, timeline.valueAsNumber);
      if (!selected || lifetime.signal.aborted || root.hidden || current !== work || currentLayer() !== layer)
        return;
      pack(selected.work);
      current = selected.work;
      renderLayers(current);
      refresh();
      status('已修整「' + layerName(layer.name) + '」。可撤销。');
    });
  repair.onclick = () =>
    void run(async () => {
      const work = current,
        layer = currentLayer();
      if (!work || !layer || repair.hidden) return;
      if (playing) seek(timeline.valueAsNumber);
      const next = await chooseTrail(trailDialog, work, layer, layerName);
      if (!next || lifetime.signal.aborted || root.hidden || current !== work || currentLayer() !== layer)
        return;
      pack(next);
      current = next;
      renderLayers(next);
      refresh();
      status('已采用修补。可撤销。');
    });
  findPaint.onclick = () =>
    void run(async () => {
      const w = current,
        layer = currentLayer(),
        place = epoch;
      const source = w && artwork.get(w.original);
      if (!w || !layer || !source || findPaint.hidden) return;
      if (playing) seek(timeline.valueAsNumber);
      const here = () =>
        current === w &&
        currentLayer() === layer &&
        !lifetime.signal.aborted &&
        !root.hidden &&
        !findPaint.hidden;
      const choices = el('inkChoices');
      const save = button('restoreSelected');
      findPaint.disabled = true;
      try {
        const original = await decodeCanvas(await source());
        if (!here() || place !== epoch) return;
        const cuts = inspectOpenings(w, original, layer.id);
        if (!cuts.length) {
          status('在这一层没有找到能从原画补回的空缺。');
          return;
        }
        const preview = await recoverOpenings(w, original, layer, cuts);
        if (!here() || place !== epoch) return;
        const paint = (work: Active) => work.figure.parts.find((p) => p.layer.id === layer.id)!.map;
        const before = paint(w),
          filled = paint(preview);
        save.disabled = true;
        save.textContent = '补回所选';
        const picks = cuts.map((cut, i) => {
          const pick = document.createElement('button');
          pick.type = 'button';
          pick.setAttribute('aria-pressed', 'false');
          pick.setAttribute('aria-label', layerName(layer.name) + ' · 第 ' + (i + 1) + ' 处');
          const [x, y, width, height] = cut.bounds;
          const span = Math.max(width, height) * 1.7;
          // Neighbouring gaps can share a crop. Show only the change that
          // this one button would actually keep.
          const sample = canvas(layer.w, layer.h);
          const g = sample.getContext('2d')!;
          g.drawImage(before, 0, 0);
          const area = [x - layer.x, y - layer.y, width, height] as const;
          const patch = g.getImageData(...area);
          const next = filled.getContext('2d')!.getImageData(...area);
          for (const p of cut.texels) {
            const offset = 4 * ((Math.floor(p / layer.w) - area[1]) * width + (p % layer.w) - area[0]);
            patch.data.set(next.data.subarray(offset, offset + 4), offset);
          }
          g.putImageData(patch, area[0], area[1]);
          for (const item of [before, sample]) {
            const image = canvas(360, 360);
            image
              .getContext('2d')!
              .drawImage(
                item,
                x - layer.x + (width - span) / 2,
                y - layer.y + (height - span) / 2,
                span,
                span,
                0,
                0,
                360,
                360,
              );
            pick.append(image);
          }
          const label = document.createElement('span');
          label.textContent = '补回这处';
          pick.append(label);
          pick.onclick = () => {
            const include = pick.getAttribute('aria-pressed') !== 'true';
            pick.setAttribute('aria-pressed', String(include));
            label.textContent = include ? '✓ 已选择' : '补回这处';
            const count = selectedCuts().length;
            save.disabled = !count;
            save.textContent = count ? '补回 ' + count + ' 处' : '补回所选';
          };
          return pick;
        });
        const selectedCuts = () => cuts.filter((_, i) => picks[i].getAttribute('aria-pressed') === 'true');
        choices.replaceChildren(...picks);
        restoreInk.returnValue = 'cancel';
        restoreInk.showModal();
        await new Promise<void>((done) => restoreInk.addEventListener('close', () => done(), { once: true }));
        if (!here() || restoreInk.returnValue !== 'apply') return;
        // Clicks inside the modal count as interaction. Only edits after
        // this explicit choice can invalidate the pending layer write.
        const accepted = epoch;
        const chosen = selectedCuts();
        if (!chosen.length) return;
        const next =
          chosen.length === cuts.length ? preview : await recoverOpenings(w, original, layer, chosen);
        if (!here() || accepted !== epoch) return;
        pack(next);
        current = next;
        renderLayers(next);
        refresh();
        status('已从原画补回 ' + chosen.length + ' 处。可撤销。');
      } finally {
        choices.replaceChildren();
        findPaint.disabled = false;
        if (!root.hidden && !findPaint.hidden && document.activeElement === document.body)
          findPaint.focus({ preventScroll: true });
      }
    });
  spill.onclick = () =>
    void run(async () => {
      const work = current,
        layer = spillLayer(),
        range = rect,
        area = spillArea(layer),
        place = epoch;
      const source = work && artwork.get(work.original);
      if (!work || !layer || !area || !source) return;
      const here = () =>
        current === work &&
        layer === currentLayer() &&
        rect === range &&
        !lifetime.signal.aborted &&
        !root.hidden &&
        !spill.hidden;
      spill.disabled = true;
      try {
        const original = await decodeCanvas(await source());
        if (!here() || epoch !== place) return;
        el('spillTitle').textContent = '去底色 · ' + layerName(layer.name);
        const next = await chooseSpill(spillDialog, work, original, layer.id, area);
        if (!next || !here()) return;
        current = next;
        renderLayers(next);
        refresh();
        status('已调整「' + layerName(layer.name) + '」框内的底色。可撤销。');
      } finally {
        spill.disabled = false;
        if (!root.hidden && !spill.hidden && document.activeElement === document.body)
          spill.focus({ preventScroll: true });
      }
    });
  checkFringe.onclick = async () => {
    const w = current;
    const source = w && artwork.get(w.original);
    if (!w || !source || checkFringe.disabled || checkFringe.hidden) return;
    if (playing) seek(timeline.valueAsNumber);
    const layers = [...selected];
    const here = () =>
      current === w &&
      !lifetime.signal.aborted &&
      !root.hidden &&
      !checkFringe.hidden &&
      selected.size === layers.length &&
      layers.every((id) => selected.has(id));
    const panes = el('fringePanes');
    const place = epoch;
    checkFringe.disabled = true;
    checkFringe.textContent = '检查中…';
    try {
      const original = await decodeCanvas(await source());
      if (!here() || epoch !== place) return;
      const targets = inspectFringe(w, original, layers);
      if (!targets.length) {
        status('所选图层没有可确认的亮边，已保留原样。');
        return;
      }
      const { sample, panels, next } = await previewFringe(
        w,
        original,
        targets.map((layer) => layer.id),
      );
      if (!here() || epoch !== place) return;
      pack(next);
      const sheet = await createImageBitmap(new Blob([sample], { type: 'image/png' }));
      try {
        if (!here() || epoch !== place) return;
        for (const [row, panel] of panels.entries()) {
          const title = document.createElement('h3');
          title.textContent = layerName(targets[row].name);
          panes.append(title, fringeGrid(sheet, panel));
        }
      } finally {
        sheet.close();
      }
      const scope =
        targets.length < layers.length
          ? '所选 ' + layers.length + ' 层中，仅调整上方 ' + targets.length + ' 层的外缘。'
          : targets.length === 1
            ? '仅调整此图层的外缘。'
            : '仅调整这 ' + targets.length + ' 层的外缘。';
      el('fringeScope').textContent = scope + '若亮线是原画高光，请保留原样。';
      checkFringe.textContent = '检查亮边';
      fringe.returnValue = 'keep';
      fringe.showModal();
      panes.scrollTo(0, 0);
      await new Promise<void>((resolve) => fringe.addEventListener('close', () => resolve(), { once: true }));
      if (!here() || fringe.returnValue !== 'apply') return;
      current = next;
      renderLayers(next);
      refresh();
      status(
        '已调整' + (targets.length === 1 ? '当前图层' : ' ' + targets.length + ' 层') + '的亮边。可撤销。',
      );
    } catch (error) {
      if (here()) fail(error);
    } finally {
      panes.replaceChildren();
      checkFringe.textContent = '检查亮边';
      checkFringe.disabled = false;
      if (!root.hidden && document.activeElement === document.body && !checkFringe.hidden)
        checkFringe.focus({ preventScroll: true });
    }
  };
  function describeShadeRange() {
    showLayerActions();
    const swatch = el('swatch');
    swatch.hidden = !rgb;
    if (rgb) {
      const color = rgb.map((value) => Math.round(value * 255)).join(', ');
      swatch.style.backgroundColor = 'rgb(' + color + ')';
      swatch.title = 'RGB ' + color;
    }
    const scope = rect ? '框选范围' : '整层';
    el('selection').textContent = picking
      ? '在画布上点选颜色，按 Esc 取消。'
      : '已选 ' +
        selected.size +
        ' 层 · ' +
        scope +
        (rgb ? ' · 只改相近颜色' : '。同层含皮肤时请框选布料或取色。');
    button('sample').setAttribute('aria-pressed', String(picking));
    button('sample').disabled = input('compare').checked;
    viewport.classList.toggle('picking', picking);
    button('clear').disabled = !picking && !rect && !rgb;
    button('apply').disabled = !selected.size || picking || input('compare').checked;
    const layer = currentLayer();
    const role = layer && current?.figure.structure.bindings.get(layer.id)?.role;
    button('split').hidden =
      !rect ||
      !role ||
      !canCut(role) ||
      !!rgb ||
      picking ||
      !!trial ||
      input('original').checked ||
      input('compare').checked;
  }
  function describeSelection() {
    describeShadeRange();
    const l = currentLayer(),
      host = el('joint'),
      role = select('role');
    const side = current?.figure.parts.find((p) => p.layer.id === l?.id)?.joint;
    const group = [l?.id, side?.role, side?.dir, !!side?.reach, side?.follow].join('/');
    if (host.dataset.group !== group) {
      host.replaceChildren();
      host.dataset.group = group;
    }
    el('sideRow').hidden = el('armOrder').hidden = true;
    el('sleeveNote').hidden = el('stack').hidden = true;
    role.hidden = !l;
    button('alignIris').hidden = button('hold').hidden = el('holdHint').hidden = true;
    button('flex').hidden = button('unpin').hidden = true;
    const eyeCover = button('eyeCover');
    eyeCover.hidden = true;
    describeRedraw(l);
    editTool(selected.size > 1 ? 'shadeTool' : tool);
    button('none').disabled = !selected.size;
    el('part').textContent = l
      ? layerName(l.name)
      : selected.size
        ? '已选 ' + selected.size + ' 层'
        : '在画布或左侧选择图层';
    if (!current || !l) return;
    const binding = current.figure.structure.bindings.get(l.id)!;
    const visible = current.figure.parts;
    const cover = binding.coveredEye;
    if (cover?.layer) {
      const layer = visible.find((p) => p.layer.id === cover.layer)?.layer;
      if (layer) {
        eyeCover.hidden = false;
        eyeCover.textContent = '查看' + (cover.side === 'left' ? '左' : '右') + '眼遮挡层 · ' + layerName(layer.name);
        eyeCover.onclick = () => choose(layer.id);
      }
    }
    const eye = extractedEye(current, l.id);
    if (eye) {
      const align = button('alignIris');
      align.hidden = false;
      align.onclick = () =>
        void run(async () => {
          const work = current;
          if (!work || trial || currentLayer() !== l) return;
          if (playing) seek(timeline.valueAsNumber);
          const source = !paintedEye(work, eye.layer.id) && artwork.get(work.original);
          const reference = source ? await decodeCanvas(await source()) : undefined;
          if (current !== work || currentLayer() !== l || root.hidden || lifetime.signal.aborted) return;
          const next = await chooseIris(irisDialog, work, eye, reference);
          if (!next || current !== work || currentLayer() !== l || root.hidden || lifetime.signal.aborted)
            return;
          pack(next);
          current = next;
          renderLayers(next);
          refresh();
          status('已校准这只眼睛。可以撤销，对照另一侧的眼神。');
        });
    }
    if (visible.some((p) => p.layer === l)) {
      el('stack').hidden = false;
      const behind = select('behind');
      const options = visible.filter((p) => p.layer.id !== l.id).reverse();
      behind.replaceChildren(
        new Option('选择放在下方的图层', ''),
        ...options.map(({ layer }) => new Option(layerName(layer.name), layer.id)),
      );
      button('raise').disabled = true;
      behind.onchange = () => {
        button('raise').disabled = !behind.value;
      };
      button('raise').onclick = () => commit({ kind: 'stack', layer: l.id, inFrontOf: behind.value });
    }
    el('sleeveNote').hidden = binding.role !== 'sleeve';
    const support = binding.role === 'stationary';
    role.querySelector<HTMLOptionElement>('option[value=fixed]')!.textContent =
      binding.flex ? '多点牵引' : binding.grip && !support
        ? '双手握持'
        : binding.follow && binding.role === 'fixed'
          ? '配件'
          : roles.fixed;
    role.value = binding.role;
    const contact = gripFor(current.figure.structure, l.id);
    const palm = contact?.hand === l.id;
    role.disabled = !!binding.flex || !!binding.grip || (palm && binding.role === 'arm');
    for (const option of role.options)
      option.disabled = !!contact && option.value !== 'arm' && option.value !== (palm ? 'fixed' : 'sleeve');
    if (supportsSide(binding.role)) {
      el('sideRow').hidden = false;
      button('sideAuto').textContent =
        !binding.side && side ? '自动 · ' + (side.dir > 0 ? '左' : '右') : '自动';
      for (const [key, value] of [
        ['sideAuto', undefined],
        ['sideLeft', 'left'],
        ['sideRight', 'right'],
      ] as const) {
        const item = button(key);
        item.setAttribute('aria-pressed', String(binding.side === value));
        item.onclick = () => {
          if (binding.side === value) return;
          const settings = { ...binding };
          if (value) settings.side = value;
          else delete settings.side;
          commit({ kind: 'bind', layer: l.id, settings });
        };
      }
    }
    const flexible = button('flex');
    flexible.hidden = !canFlex(current.figure, l.id);
    flexible.textContent = binding.flex ? '调整牵引点' : '多点牵引';
    button('unpin').hidden = !binding.flex;
    if (binding.flex) {
      const hint = el('holdHint');
      hint.hidden = false;
      const attached = new Set(binding.flex.map((p) => p.target));
      const names = current.figure.parts
        .filter((p) => attached.has(p.layer.id))
        .map((p) => layerName(p.layer.name));
      hint.textContent = names.join('、') + ' 分别牵住这件物品。';
    }
    flexible.onclick = () =>
      void run(async () => {
        const work = current;
        if (!work || trial || currentLayer() !== l) return;
        if (playing) seek(timeline.valueAsNumber);
        const next = await chooseFlex(holdDialog, work, l);
        if (!next || root.hidden || lifetime.signal.aborted || current !== work || currentLayer() !== l)
          return;
        pack(next);
        current = next;
        renderLayers(next);
        refresh();
        status('已采用牵引点。原有动作保留，可以撤销。');
      });
    button('unpin').onclick = () =>
      void run(async () => {
        if (!current || trial || currentLayer() !== l) return;
        commit({ kind: 'bind', layer: l.id, settings: releaseFlex(current, l.id) });
      });
    const holding = button('hold');
    holding.hidden = !contact && !binding.grip && !canHold(current.figure, l.id);
    holding.textContent = support
      ? binding.grip
        ? '解除支撑'
        : '单手扶稳'
      : binding.grip
        ? '解除握持'
        : '双手握持';
    if (contact) {
      const item = current.page.layers.find((p) => p.id === contact.item)!;
      holding.textContent = (contact.support ? '查看支撑' : '查看握持') + ' · ' + layerName(item.name);
      const hint = el('holdHint');
      hint.hidden = false;
      hint.textContent = contact.support
        ? '手掌扶在原处，调整这层会带动手腕。'
        : '调整这层时，双手和物件会一起贴合。';
    } else if (binding.grip) {
      const review = gripReview(current.figure, l.id);
      const hint = el('holdHint');
      hint.hidden = false;
      hint.textContent = review
        ? (review.issue ??
          (support ? '手掌扶在原处。' : '双手跟随物件。') +
            '保留原动作曲线。手和袖口最多偏移 ' +
            review.correctionPx.toFixed(1) +
            ' 像素。')
        : '无法核对接触位置，请检查手和袖口的绑定。';
    }
    holding.onclick = () =>
      void run(async () => {
        const work = current;
        if (!work || trial || currentLayer() !== l) return;
        if (contact) {
          choose(contact.item);
          holding.focus();
          return;
        }
        if (binding.grip) {
          const settings = releaseGrip(work, l.id);
          commit({ kind: 'bind', layer: l.id, settings });
          return;
        }
        if (playing) seek(timeline.valueAsNumber);
        const result = await chooseGrip(holdDialog, work, l);
        if (!result || root.hidden || lifetime.signal.aborted || current !== work || currentLayer() !== l)
          return;
        pack(result);
        current = result;
        renderLayers(result);
        refresh();
        status(support ? '手掌已扶稳。可以撤销这次调整。' : '双手将一起带动物件。可以撤销这次调整。');
      });
    role.onchange = () => {
      const next = role.value as Role;
      // Keep the committed role visible if a dependent layer blocks the change.
      role.value = binding.role;
      const side = supportsSide(next) ? binding.side : undefined;
      commit({ kind: 'bind', layer: l.id, settings: { role: next, ...(side ? { side } : {}) } });
    };
    const keepBottom = input('keepBottom');
    el('cutRow').hidden =
      !binding.cut &&
      (palm ||
        !!binding.follow ||
        !['arm', 'sleeve'].includes(binding.role) ||
        l.y + l.h < current.page.h ||
        !bottomCrop(current.figure).includes(l.id));
    keepBottom.checked = binding.cut === 'bottom';
    keepBottom.onchange = () => {
      const settings = { ...binding };
      if (keepBottom.checked) settings.cut = 'bottom';
      else delete settings.cut;
      commit({ kind: 'bind', layer: l.id, settings });
    };
    const targets = followTargets(current.figure.structure, l.id);
    const follow = select('follow');
    el('followRow').hidden = !!binding.grip || !targets.length || (palm && binding.role === 'fixed');
    el('linkedHint').hidden = !binding.follow || palm;
    follow.replaceChildren(
      new Option(palm ? '使用手部动作' : '独立运动', ''),
      ...targets.map((id) => {
        const layer = current!.page.layers.find((v) => v.id === id)!;
        const label = layerName(layer.name);
        return new Option(label, id);
      }),
    );
    follow.value = binding.follow ?? '';
    follow.onchange = () => {
      const settings = { ...binding };
      if (follow.value) {
        settings.follow = follow.value;
        delete settings.cut;
        delete settings.swayDelayMs;
        delete settings.sleeveFollow;
      } else delete settings.follow;
      commit({ kind: 'bind', layer: l.id, settings });
    };
    if (binding.follow || binding.grip || binding.flex) {
      el('sleeveNote').hidden = true;
      return;
    }
    if (binding.breeze) {
      const breeze = binding.breeze;
      const title = document.createElement('h2');
      title.textContent = '轻风';
      const direction = document.createElement('select');
      direction.ariaLabel = '风向';
      for (const [value, label] of Object.entries({ left: '向左', right: '向右', up: '向上', down: '向下' }))
        direction.add(new Option(label, value));
      direction.value = breeze.direction;
      const change = (value?: typeof breeze) => {
        const settings = { ...binding };
        if (value) settings.breeze = value;
        else delete settings.breeze;
        if (commit({ kind: 'bind', layer: l.id, settings }) && value) {
          const report = current?.figure.parts.find((p) => p.layer.id === l.id)?.joint.breezeReview;
          if (report && !report.issue) offerFrame('风吹过时', report.peakMs);
        }
      };
      direction.onchange = () => change({ ...breeze, direction: direction.value as typeof breeze.direction });
      host.append(title, direction);
      slider(host, '风力', breeze.strength, 0.01, 1, 0.01, (n) => change({ ...breeze, strength: n }));
      const remove = document.createElement('button');
      remove.textContent = '移除轻风';
      remove.onclick = () => change();
      host.append(remove);
    }
    if (binding.role === 'sleeve')
      slider(host, '袖型宽度', binding.width ?? 1, 0.7, 1.5, 0.05, (n) => {
        if (commit({ kind: 'bind', layer: l.id, settings: { ...binding, width: n } }))
          status('已重算' + layerName(l.name) + '的轮廓与绑定。请播放检查袖口和肩部。');
      });
    if (binding.role === 'sleeve')
      slider(host, '肩袖贴合', binding.attachment ?? 1, 0, 1, 0.05, (n) => {
        commit({ kind: 'bind', layer: l.id, settings: { ...binding, attachment: n } });
      });
    if (['arm', 'sleeve'].includes(binding.role)) {
      const part = current.figure.parts.find((p) => p.layer === l)!;
      const { dir, reach } = part.joint;
      if (reach) {
        const { motion } = current.figure.structure;
        const key = dir > 0 ? 'leftInward' : 'rightInward';
        const label = (dir > 0 ? '左' : '右') + '臂内收';
        const inward = slider(
          host,
          label,
          motion[key] ?? 0,
          0,
          1,
          0.01,
          (n) => {
            commit({ kind: 'motion', motion: { ...motion, [key]: n } });
            offerFrame('内收', 1460);
          },
          (n) => {
            if (!playing && !trial && !input('original').checked) draw({ ...motion, [key]: n });
          },
        );
        const linked = visible.filter(
          (p) => p.joint.dir === dir && (p.joint.role === 'arm' || p.joint.role === 'sleeve'),
        );
        const garment = visible
          .slice()
          .reverse()
          .find((p) => ['body', 'collar', 'skirt'].includes(p.joint.role));
        if (garment && linked.some((p) => visible.indexOf(p) < visible.indexOf(garment))) {
          el('armOrder').hidden = false;
          const lift = button('liftArm');
          lift.textContent = linked.length > 1 ? '将手臂和衣袖放到衣身前' : '将手臂放到衣身前';

          const rest = linked.filter((p) => p !== part).map((p) => p.layer.id);
          lift.onclick = () => {
            commit({
              kind: 'stack',
              layer: l.id,
              inFrontOf: garment.layer.id,
              ...(rest.length ? { together: rest } : {}),
            });
            if (el('armOrder').hidden) inward.focus({ preventScroll: true });
          };
        }
      }
      const [px, py] = part.joint.pivot;
      const frame = l.paintBase ?? l;
      const pivot: [number, number] = binding.pivot ?? [
        Math.max(0, Math.min(1, (px - frame.x) / frame.w)),
        Math.max(0, Math.min(1, (py - frame.y) / frame.h)),
      ];
      for (const k of [0, 1])
        slider(host, k === 0 ? '支点 X' : '支点 Y', pivot[k], 0, 1, 0.01, (n) => {
          const next: [number, number] = [...pivot];
          next[k] = n;
          commit({ kind: 'bind', layer: l.id, settings: { ...binding, pivot: next } });
        });
    }
    if (['arm', 'sleeve', 'face', 'hair', 'white', 'features', 'skirt'].includes(binding.role)) {
      slider(host, '运动幅度', binding.gain ?? 1, 0, 1.5, 0.05, (n) =>
        commit({ kind: 'bind', layer: l.id, settings: { ...binding, gain: n } }),
      );
    }
    if (binding.sleeveFollow || canFollowTurn(current.figure, l.id)) {
      slider(host, '转身时袖料跟随', binding.sleeveFollow ?? 0, 0, 1, 0.05, (strength) => {
        const settings = { ...binding };
        if (strength) settings.sleeveFollow = strength;
        else delete settings.sleeveFollow;
        commit({ kind: 'bind', layer: l.id, settings });
      });
    }
    if (supportsSway(binding)) {
      slider(host, '摆动延后 (ms)', binding.swayDelayMs ?? 0, 0, maxSwayDelayMs, 1, (delay) => {
        const settings = { ...binding };
        if (delay) settings.swayDelayMs = delay;
        else delete settings.swayDelayMs;
        commit({ kind: 'bind', layer: l.id, settings });
      });
    }
  }

  function showList(key: string, items: readonly string[]) {
    el(key).replaceChildren(
      ...items.map((item) => {
        const row = document.createElement('li');
        row.textContent = item;
        return row;
      }),
    );
  }
  function showChecks(work: Active) {
    const { figure } = work;
    const review = [...new Set([...sourceReview(work), ...reviewFigure(figure)])];
    const { issues } = figure;
    el('info').textContent =
      figure.parts.length +
      ' 个部件 · ' +
      figure.parts.reduce((n, p) => n + p.mesh.triangles.length / 3, 0) +
      ' 个三角面';
    const findings = [...issues, ...review];
    el('diagnostic').hidden = !findings.length;
    const detail = el<HTMLDetailsElement>('checkDetails');
    el('diagnostic').classList.toggle('blocked', !!issues.length);
    el('checkSummary').hidden = !issues.length;
    detail.hidden = !review.length && issues.length < 2;
    if (detail.hidden) detail.open = false;
    el('checkSummary').textContent = issues.length
      ? (work === trial ? '试放 · ' : '') + '暂时无法导出动画。' + issues[0]
      : '';
    detail.querySelector('summary')!.textContent = [
      issues.length && issues.length + ' 项需修正',
      review.length && '画面细节 · ' + review.length,
    ]
      .filter(Boolean)
      .join(' · ');
    showList('issues', issues);
    showList('review', review);
    return findings;
  }
  function hasIris(work: Active) {
    return work.figure.parts.some((p) => p.lens?.some((c) => c.joint.role === 'iris'));
  }
  button('reviewGaze').onclick = button('eyeStudy').onclick = () =>
    void run(async () => {
      const work = current ?? selectedTake();
      if (!work) return;
      const source = artwork.get(work.original);
      if (playing) seek(timeline.valueAsNumber);
      const place = epoch;
      const original = source ? await decodeCanvas(await source()) : undefined;
      if (place !== epoch || (current ?? selectedTake()) !== work || root.hidden || lifetime.signal.aborted)
        return;
      const { sheet, measurements, portraits } = gazeStudy(work, original);
      const target = el('gazeSheet');
      const settings = el('eyeLooks');
      const editable = current === work && !trial;
      const detail = el<HTMLDetailsElement>('eyeDetail');
      detail.open = !portraits.length;
      const motion = work.figure.structure.motion;
      el('eyeHint').textContent = !portraits.length ? '' : editable
        ? '选择转头时的眼神。只改这段动作，随时可以撤销。'
        : '在同一时刻对照眼神。打开工程后可以修改。';
      settings.replaceChildren();
      for (const [i, { name, image, setting }] of portraits.entries()) {
        const same = (motion.centerGaze ?? 0) === setting.centerGaze && motion.gaze === setting.gaze &&
          (motion.gazeY ?? 0) === setting.gazeY;
        const item = document.createElement(editable && i ? 'button' : 'div');
        if (item instanceof HTMLButtonElement) {
          item.type = 'button';
          item.disabled = same;
          item.onclick = () => {
            if (current !== work || !gazeDialog.open || root.hidden || trial || lifetime.signal.aborted) return;
            if (!commit({ kind: 'motion', motion: { ...motion, ...setting } })) return;
            gazeDialog.close();
            offerFrame('眼神', measurements.atMs);
          };
        }
        image.setAttribute('aria-hidden', 'true');
        item.append(image, name);
        settings.append(item);
      }
      target.replaceChildren(sheet);
      gazeDialog.addEventListener('close', () => {
        target.replaceChildren();
        settings.replaceChildren();
      }, { once: true });
      gazeDialog.showModal();
    });
  function refresh() {
    if (!current) return;
    if (!visiting) clearLocation();
    directions.refresh();
    button('eyeStudy').hidden = !hasIris(current);
    refreshTitle();
    const { motion } = current.figure.structure;
    showChecks(current);
    const closed = input('closedAtRest');
    const covered = current.figure.parts.find((p) => p.joint.role === 'face')?.joint.coveredEye;
    const visibleEyes = covered ? [covered.side === 'left' ? -1 : 1] : [-1, 1];
    el('restEyes').hidden = !visibleEyes.every((side) =>
      ['white', 'blink'].every((role) =>
        current!.figure.parts.some((p) => p.joint.role === role && p.joint.dir === side),
      ),
    );
    closed.checked = !!motion.closedAtRest;
    closed.onchange = () => {
      if (closed.checked && motion.idleBlink) {
        closed.checked = false;
        return status('请先关闭下方的待机眨眼，再让角色闭眼休息。');
      }
      const next = { ...motion };
      if (closed.checked) next.closedAtRest = true;
      else delete next.closedAtRest;
      commit({ kind: 'motion', motion: next });
    };
    const idleBlink = input('idleBlink');
    idleBlink.checked = !!motion.idleBlink;
    idleBlink.disabled = !!motion.closedAtRest;
    idleBlink.onchange = () => {
      commit({ kind: 'motion', motion: { ...motion, idleBlink: idleBlink.checked } });
      if (idleBlink.checked && idleTime.hidden && !idle.hidden) idle.click();
    };
    slider(el('idleMotion'), '呼吸', motion.breath ?? 0, 0, 1, 0.05, (breath) => {
      commit({ kind: 'motion', motion: { ...motion, breath } });
      if (breath && idleTime.hidden && !idle.hidden) idle.click();
    });
    const curves = el('curves');
    curves.replaceChildren();
    for (const [channel, color] of [
      ['turn', '#87abe0'],
      ['blink', '#8cd6b9'],
      ['mouth', '#ecaeba'],
    ] as const) {
      const trace = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      trace.setAttribute('stroke', color);
      const points = [];
      for (let i = 0; i <= 160; i++)
        points.push(
          i * 5 + ',' + (45 - 40 * Math.abs(sample(motion, (duration * i) / 160)[channel])).toFixed(1),
        );
      trace.setAttribute('points', points.join(' '));
      curves.append(trace);
    }
    const panel = el('motion');
    const first = !panel.childElementCount;
    const controls = [
      ['turn', '转头', -1],
      ['yaw', '脸部朝向', -1],
      ['gaze', '左右视线', -1],
      ['gazeY', '上下视线', -1],
      ['openEyes', '睁眼幅度', 0],
      ['blink', '闭眼', 0],
      ['blinkMs', '停顿 ms', 40],
      ['mouth', '张口', 0],
      ['arm', '摆臂', 0],
      ['drag', '跟随强度', 0],
      ['hairFlow', '发梢摆动', 0],
      ['clothFlow', '衣料摆动', 0],
      ['leftCorrection', '左眼补偿', -1],
    ] as const;
    for (const [key, label, min] of controls) {
      if (first && key === 'arm') {
        const heading = document.createElement('h2');
        heading.textContent = '身体与跟随';
        panel.append(heading);
      }
      const sleeves = key === 'clothFlow' ? turnSleeves(current.figure) : undefined;
      if (key === 'clothFlow') {
        const follow = slider(panel, '衣袖随转身', sleeves?.strength ?? 0, 0, 1, 0.05, (n) => {
          if (!current || !sleeves || !commit({ kind: 'group', changes: sleeves.change(n) })) return;
          const peak = draftSwing(current.figure)
            .filter(s => sleeves.ids.includes(s.id))
            .sort((a, b) => b.peakPx - a.peakPx)[0];
          if (peak?.peakPx) offerFrame('衣袖摆动', peak.peakMs);
        });
        follow.parentElement!.hidden = !sleeves;
      }
      const control = slider(
        panel,
        label,
        motion[key] ?? (key === 'gazeY' || key === 'yaw' ? 0 : 1),
        min,
        key === 'blinkMs' ? 420 : key === 'hairFlow' || key === 'clothFlow' ? 1.5 : 1,
        key === 'blinkMs' ? 5 : key === 'mouth' ? 0.01 : 0.05,
        (n) => {
          const next = { ...motion, [key]: n };
          commit({ kind: 'motion', motion: next });
          const at =
            key === 'blink' || key === 'blinkMs' || key === 'leftCorrection' || key === 'openEyes'
              ? blinkReviewTime(next, key)
              : key === 'gaze' || key === 'gazeY' || key === 'yaw'
                ? gazeReviewTime(next)
                : key === 'arm'
                  ? 1460
                  : 890;
          offerFrame(key === 'blinkMs' ? '停顿' : label, at);
        },
        (n) => {
          if (!playing && !trial && !input('original').checked) draw({ ...motion, [key]: n });
        },
      );
      if (key === 'leftCorrection') control.parentElement!.hidden = covered?.side === 'left';
      if (key === 'gazeY') control.parentElement!.hidden = !canTiltGaze(current.figure);
      if (key === 'yaw') control.parentElement!.hidden = !canYaw(current.figure);
      if (key === 'blinkMs') {
        let pace = panel.querySelector<HTMLDetailsElement>('.blink-pace');
        if (!pace) {
          pace = document.createElement('details');
          pace.className = 'blink-pace';
          const label = document.createElement('summary');
          label.textContent = '合眼与睁眼速度';
          pace.append(label);
          panel.append(pace);
        }
        const times = blinkTiming(motion);
        for (const [field, title, now, maximum] of [
          ['blinkCloseMs', '合眼 ms', times.closeMs, times.maxCloseMs],
          ['blinkOpenMs', '睁眼 ms', times.openMs, times.maxOpenMs],
        ] as const) {
          slider(pace, title, now, 1, maximum, 1, (n) => {
            const next = { ...motion, [field]: n };
            if (commit({ kind: 'motion', motion: next }))
              offerFrame(title.split(' ')[0], blinkReviewTime(next, field));
          });
        }
      }
      if (key === 'hairFlow' || key === 'clothFlow') {
        const shown = key === 'hairFlow' ? ['hair'] : ['sleeve', 'skirt'];
        control.parentElement!.hidden = !current.figure.parts.some((p) => shown.includes(p.joint.role));
      }
      if (sleeves && !sleeves.strength && !current.figure.parts.some(p => p.joint.role === 'skirt'))
        control.parentElement!.hidden = true;
      if (key === 'mouth') {
        let cadence = panel.querySelector<HTMLSelectElement>('[aria-label="张口节奏"]');
        if (!cadence) {
          cadence = document.createElement('select');
          cadence.setAttribute('aria-label', '张口节奏');
          cadence.add(new Option('轻轻张口一次', 'once'));
          cadence.add(new Option('分两次开合', 'twice'));
          panel.append(cadence);
        }
        cadence.value = motion.singleOpening ? 'once' : 'twice';
        cadence.disabled = motion.mouth === 0;
        cadence.onchange = () => {
          commit({ kind: 'motion', motion: { ...motion, singleOpening: cadence.value === 'once' } });
          offerFrame('开合过渡', 1110);
        };
        for (const [key, text, available] of [
          ['preserveLipShape', '张口时保留原画唇形', current.figure.matchedLips],
          ['reduceLipOverlap', '轻微张口时避免双唇线', !current.figure.structure.jaw.size && !motion.preserveLipShape],
        ] as const) {
          let check = panel.querySelector<HTMLInputElement>('input[name="' + key + '"]');
          if (!check) {
            const option = document.createElement('label');
            option.className = 'row';
            check = document.createElement('input');
            check.name = key;
            check.type = 'checkbox';
            option.append(check, text);
            panel.append(option);
          }
          check.parentElement!.hidden = !available;
          check.checked = !!motion[key];
          check.onchange = () => {
            commit({ kind: 'motion', motion: { ...motion, [key]: check.checked } });
            if (motion.mouth > 0) offerFrame('轻微张口', mouthReviewTime(motion));
          };
        }
      }
    }
    describeSelection();
    draw();
  }
  function commit(action: Edit | 'undo' | 'redo') {
    if (!current) return;
    try {
      const recheck = !!trial;
      const doc = edit(current.doc, action);
      const figure = buildRevision(current.original, doc.past, current.textures);
      if (typeof action === 'object' && action.kind === 'shade' && figure.changed === current.figure.changed)
        throw new Error('选区没有变化，请检查范围和色差');
      current = { ...current, doc, figure, page: figure.page };
      if (
        action === 'undo' ||
        action === 'redo' ||
        action.kind === 'stack' ||
        action.kind === 'bind' ||
        action.kind === 'shade'
      )
        renderLayers(current);
      refresh();
      status(recheck ? '重绘尚未采用，请重新试放。' : '');
      return true;
    } catch (e) {
      if (typeof action === 'object' && action.kind === 'bind') {
        describeSelection();
        draw();
      }
      fail(e);
      return false;
    }
  }
  button('undo').onclick = () => commit('undo');
  button('redo').onclick = () => commit('redo');
  function choose(id?: string, additive = false) {
    if (!current) return;
    if (!additive) selected.clear();
    if (id) {
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
    }
    if (!selected.size) input('solo').checked = input('wire').checked = false;
    if (selected.size) inspect('layer');
    else inspect('animate');
    for (const c of el('layers').querySelectorAll('input')) {
      c.checked = selected.has(c.value);
      if (c.checked && c.value === id) {
        if (c.closest('label')?.hidden) {
          input('findLayer').value = '';
          filterLayers();
        }
        revealLayer(c);
      }
    }
    describeSelection();
    draw();
  }
  function revealLayer(input: HTMLInputElement) {
    const row = input.closest('label')!;
    if (row.hidden) return;
    const frame = el('layers').getBoundingClientRect(),
      box = row.getBoundingClientRect();
    if (box.top < frame.top || box.bottom > frame.bottom) row.scrollIntoView({ block: 'center' });
  }
  function filterLayers() {
    const query = input('findLayer').value.trim().toLowerCase();
    for (const row of el('layers').querySelectorAll('label'))
      row.hidden = ![row.title, row.textContent ?? ''].some((name) => name.toLowerCase().includes(query));
  }
  input('findLayer').oninput = filterLayers;
  button('none').onclick = () => choose();
  for (const [role, label] of Object.entries(roles)) {
    const title = role === 'stationary' ? label + '（静止）' : label;
    select('role').add(new Option(title, role));
    select('insertRole').add(new Option(title, role));
  }

  function cancelSample() {
    if (!picking) return;
    picking = false;
    describeShadeRange();
    status('');
    draw();
  }
  studio.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing) cancelSample();
  });
  function clearRange() {
    picking = false;
    rect = undefined;
    rgb = undefined;
    input('crop').checked = false;
    el('frame').hidden = true;
    // Playing clears a static color range, but it does not change the target layer.
    describeShadeRange();
  }
  button('clear').onclick = () => {
    clearRange();
    status('');
    draw();
  };
  button('split').onclick = () =>
    void run(async () => {
      const w = current,
        layer = currentLayer(),
        range = rect;
      if (!w || !layer || !range || rgb || trial) return;
      const { w: width, h: height } = w.page;
      const [x, y, right, bottom] = range.map((value, i) => value * (i % 2 ? height : width));
      const source = w.figure.structure.bindings.get(layer.id)!;
      const stationary = source.role === 'stationary';
      const follow = stationary || (source.role === 'fixed' && !source.follow) ? undefined : layer.id;
      const changes = await cutPart(
        w,
        layer.id,
        [
          [x, y],
          [right, y],
          [right, bottom],
          [x, bottom],
        ],
        layerName(layer.name).slice(0, 64) + ' · 局部',
        stationary ? { role: 'stationary' } : { role: 'fixed', follow },
        Math.ceil(Math.min(right - x, bottom - y) / 10),
        false,
      );
      const next = await revise(w, changes);
      pack(next);
      lifetime.signal.throwIfAborted();
      if (
        w !== current ||
        range !== rect ||
        currentLayer() !== layer ||
        trial ||
        rgb ||
        input('compare').checked ||
        input('original').checked
      )
        throw new Error('选区已改变，请重新框选。');
      current = next;
      clearRange();
      renderLayers(next);
      choose(changes[1].layer);
      refresh();
      editTool('bind');
      status(
        stationary
          ? '新图层仍是场景道具，位置不变。'
          : follow
            ? '新图层跟随原层。可以改绑或撤销。'
            : '已拆出新图层，请为它选择部位。',
      );
    });
  button('apply').onclick = () => {
    if (
      !rect &&
      !rgb &&
      current?.figure.parts.some((p) => selected.has(p.layer.id) && p.joint.role === 'body')
    ) {
      status('躯干可能包含皮肤，请先框选布料或取色。', true);
      return;
    }
    commit({
      kind: 'shade',
      stain: {
        layers: [...selected],
        shade: shade.valueAsNumber,
        rect,
        sample: rgb ? { rgb, tolerance: tolerance.valueAsNumber } : undefined,
      },
    });
  };
  button('sample').onclick = () => {
    picking = !picking;
    describeShadeRange();
    if (playing) seek(timeline.valueAsNumber);
    else draw();
    status('');
  };
  input('crop').onchange = () => {
    if (input('crop').checked) {
      picking = false;
      describeShadeRange();
      seek(0);
      status('在静止画面上拖动框选。' + (spillLayer() ? '去底色时，框内请留一块干净的背景。' : ''));
    } else {
      rect = undefined;
      el('frame').hidden = true;
      describeSelection();
    }
  };
  input('crop').onkeydown = (e) => {
    if (!input('crop').checked || origin || e.metaKey || e.ctrlKey || !e.key.startsWith('Arrow')) return;
    const layer = spillLayer();
    if (!current || !layer) return;
    e.preventDefault();
    const { w, h } = current.page;
    // Start on the selected surface. Match pointer selections in the
    // resting document coordinate system at any camera zoom.
    const box: NonNullable<Stain['rect']> = rect
      ? [...rect]
      : [
          Math.max(0, layer.x / w),
          Math.max(0, layer.y / h),
          Math.min(1, (layer.x + layer.w) / w),
          Math.min(1, (layer.y + layer.h) / h),
        ];
    const axis = e.key === 'ArrowLeft' || e.key === 'ArrowRight' ? 0 : 1;
    const size = axis ? h : w;
    const step = (e.altKey ? 10 : 1) * (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1);
    const min = e.shiftKey ? box[axis] + 1 / size - box[axis + 2] : -box[axis];
    const delta = Math.min(1 - box[axis + 2], Math.max(step / size, min));
    if (!e.shiftKey) box[axis] += delta;
    box[axis + 2] += delta;
    rect = box;
    seek(0);
    showRange();
    describeShadeRange();
    status(cropKeys);
  };
  const screen = (e: PointerEvent) => {
    const box = viewport.getBoundingClientRect();
    return [
      Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)),
      Math.max(0, Math.min(1, (e.clientY - box.top) / box.height)),
    ];
  };
  let origin: number[] | undefined;
  const coords = (e: PointerEvent) => {
    const [u, v] = screen(e);
    const { x, y, span } = stage!.view;
    return [Math.min(1, Math.max(0, x + u * span)), Math.min(1, Math.max(0, y + v * span))];
  };
  viewport.onpointerdown = (e) => {
    if (!current) return;
    if (studio.classList.contains('directing')) {
      if (e.button === 0 && e.isPrimary) togglePlay();
      return;
    }
    if (picking) {
      const [x, y] = screen(e);
      const c = canvas(1, 1);
      draw();
      const ctx = c.getContext('2d')!;
      ctx.drawImage(
        viewport,
        Math.floor(x * viewport.width),
        Math.floor(y * viewport.height),
        1,
        1,
        0,
        0,
        1,
        1,
      );
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      if (!a) {
        status('这里是透明区域，请在布料上取色。');
        return;
      }
      rgb = [r / 255, g / 255, b / 255];
      picking = false;
      status('已取色');
      describeSelection();
      draw();
    } else if (input('crop').checked) {
      seek(0);
      origin = coords(e);
      viewport.setPointerCapture(e.pointerId);
    } else if (!trial && !input('original').checked) {
      const [x, y] = screen(e);
      if (playing) seek(timeline.valueAsNumber);
      choose(stage?.pick(x, y), e.shiftKey || e.metaKey || e.ctrlKey);
    }
  };
  function showRange() {
    if (!rect) return;
    const view = stage!.view;
    const [x, y, r, b] = rect.map((value, i) => (value - (i % 2 ? view.y : view.x)) / view.span);
    const box = viewport.getBoundingClientRect(),
      parent = viewport.parentElement!.getBoundingClientRect();
    Object.assign(el('frame').style, {
      left: box.left - parent.left + box.width * x + 'px',
      top: box.top - parent.top + box.height * y + 'px',
      width: (r - x) * box.width + 'px',
      height: (b - y) * box.height + 'px',
    });
    el('frame').hidden = false;
  }
  const resize = new ResizeObserver(showRange);
  resize.observe(viewport);
  const tabObserver = new MutationObserver(() => {
    if (root.hidden) {
      cancelSample();
      fringe.close('keep');
      spillDialog.close('cancel');
      restoreInk.close('cancel');
      pieceDialog.close('cancel');
      trailDialog.close('cancel');
      holdDialog.close('cancel');
      gazeDialog.close();
      directions.close();
      irisDialog.close('cancel');
    }
    epoch++;
  });
  tabObserver.observe(root, { attributeFilter: ['hidden'] });
  viewport.onpointermove = (e) => {
    if (!origin) return;
    const [x, y] = coords(e);
    rect = [Math.min(x, origin[0]), Math.min(y, origin[1]), Math.max(x, origin[0]), Math.max(y, origin[1])];
    showRange();
  };
  viewport.onpointercancel = viewport.onpointerup = () => {
    origin = undefined;
    describeSelection();
  };

  function setReference(image: Blob) {
    if (reference) URL.revokeObjectURL(reference);
    reference = URL.createObjectURL(image);
    for (const key of ['preview', 'comparison']) el<HTMLImageElement>(key).src = reference;
    el('preview').hidden = !current;
    input('compare').disabled = false;
    input('compare').parentElement!.hidden = false;
  }
  function display(work: Active, withReference = false) {
    lifetime.signal.throwIfAborted();
    clearFilm();
    stage ??= new Stage(viewport);
    if (!withReference) {
      if (!jobAbort) {
        production = undefined;
        previousRun = '';
        el('usage').hidden =
          el('steps').hidden =
          button('resume').hidden =
          button('underpaint').hidden =
          button('newReview').hidden =
            true;
        el<HTMLTextAreaElement>('intent').readOnly = false;
        el('allowance').hidden = false;
      }
      invalidate();
      if (reference) URL.revokeObjectURL(reference);
      reference = undefined;
      selectedPNG = undefined;
      button('newTake').hidden = true;
      input('compare').disabled = true;
      input('compare').parentElement!.hidden = true;
      button('choosePNG').textContent = '选择参考图';
      for (const id of ['preview', 'comparison']) el(id).removeAttribute('src');
    }
    // Switching inspector panes can draw immediately and cache this
    // figure. Install its camera before the first render of a reopened take.
    const view = !withReference ? work.doc.view : undefined;
    select('focus').value = view?.focus ?? 'all';
    input('compare').checked = input('original').checked = false;
    current = work;
    directions.reopen(work);
    button('sourceFile').disabled = false;
    el('sourceKind').textContent = '分层原稿 · ' + work.doc.kind.toUpperCase();
    updateGenerationMode();
    trial = donor = reviewed = undefined;
    selected.clear();
    clearRange();
    studio.classList.remove('empty', 'generating');
    el('preview').hidden = !reference;
    input('findLayer').value = '';
    input('wire').checked = input('solo').checked = false;
    if(view) for (const id of view.selection)
      if(work.page.layers.some(l=>l.id===id))selected.add(id);
    inspect(view?.pane ?? (work.firstResponse ? 'feedback' : 'animate'));
    editTool('bind');
    describeShadeRange();
    el('intro').hidden = el('comparison').hidden = true;
    viewport.hidden = el('editing').hidden = false;
    for (const id of buttons) button(id).disabled = false;
    renderLayers(work);
    refresh();
    restorePosition(view ?? { at: 0 });
    status('');
  }
  function renderLayers({ page, figure }: Active) {
    const layers = el('layers');
    layers.replaceChildren();
    el('layerTitle').textContent = '图层 · ' + page.layers.length;
    const byId = new Map(page.layers.map((l) => [l.id, l]));
    for (const id of selected) if (!byId.has(id)) selected.delete(id);
    for (const id of [...figure.structure.order].reverse()) {
      const l = byId.get(id)!;
      const label = document.createElement('label'),
        check = document.createElement('input');
      check.type = 'checkbox';
      check.value = l.id;
      check.checked = selected.has(l.id);
      check.onchange = () => choose(l.id, true);
      label.onclick = (event) => {
        if (event.target === check) return;
        event.preventDefault();
        choose(l.id, event.shiftKey || event.metaKey || event.ctrlKey);
      };
      const preview = canvas(56, 56),
        size = Math.max(l.w, l.h);
      preview
        .getContext('2d')!
        .drawImage(
          l.texture,
          ((size - l.w) * 28) / size,
          ((size - l.h) * 28) / size,
          (56 * l.w) / size,
          (56 * l.h) / size,
        );
      const text = document.createElement('span');
      text.className = 'name';
      text.textContent = layerName(l.name);
      label.title = l.name;
      const part = document.createElement('small');
      const binding = figure.structure.bindings.get(l.id)!;
      part.textContent = binding.flex ? '牵引' : binding.grip
        ? binding.role === 'stationary'
          ? '支撑'
          : '握持'
        : binding.follow
          ? '跟随'
          : roles[binding.role];
      label.append(check, preview, text, part);
      layers.append(label);
    }
    filterLayers();
    const chosen = layers.querySelector<HTMLInputElement>('input:checked');
    if (chosen && selected.size === 1) revealLayer(chosen);
  }
  async function openFile(file: File) {
    if (!(await allowReplace())) return;
    if (file.size > 64 * 1024 * 1024) throw new Error('文件超过 64 MiB');
    const previous = current, place = epoch;
    status('正在读取原稿并绑定网格…');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const name = file.name.toLowerCase();
    const work = name.endsWith('.nrig')
      ? await importProject(bytes)
      : await start(bytes, file.name, name.endsWith('.psd') ? 'psd' : 'svg');
    const ready = await prepare(work);
    if (name.endsWith('.nrig')) ready.saved = ready.doc.revision;
    if (current !== previous || place !== epoch) throw new Error('编辑位置已改变，请重新打开');
    display(ready);
  }
  async function openSample() {
    if (!(await allowReplace())) return;
    const previous = current, place = epoch;
    status('正在加载示例角色并绑定网格…');
    const work = await start(sampleArtworkBytes(), SAMPLE_CHARACTER_NAME, 'svg');
    const ready = await prepare(work);
    if (current !== previous || place !== epoch) throw new Error('编辑位置已改变，请重新打开');
    display(ready);
  }
  button('pick').onclick = () => input('file').click();
  button('trySample').onclick = () => void run(() => openSample());
  input('file').onchange = () => {
    const file = input('file').files?.[0];
    input('file').value = '';
    if (file) void run(() => openFile(file));
  };
  let historyVersion = 0;
  const history = select('history');
  const requestOption = (path: string, created: Date) =>
    new Option(
      { png: '分区图', svg: 'SVG', patch: '局部补画' }[ai.requestKind(path)] +
        ' · ' +
        created.toLocaleString(),
      path,
    );
  async function listHistory(silent = false) {
    const version = ++historyVersion;
    const active = silent ? host.getScope() : await requireStorage('找回绘图结果');
    if (!active || active.signal.aborted) {
      if (version === historyVersion) history.replaceChildren(new Option('连接 Nimi 后刷新', ''));
      return;
    }
    const requests = await ai.requests(active);
    lifetime.signal.throwIfAborted();
    if (version !== historyVersion) return;
    const selected = history.value;
    history.replaceChildren(...requests.map((r) => requestOption(r.relativePath, new Date(r.createdAt))));
    if (requests.some((r) => r.relativePath === selected)) history.value = selected;
  }
  async function save(s: NimiAppScope, w: Active, initial?: { job: Production; canWrite: () => boolean }) {
    if (!initial) w = await keepReference(s, w, artwork.get(w.original));
    const body = initial ? await initial.job.takeBytes() : pack(w),
      digest = 'sha256:' + (await sha256(body));
    const assets = s.client.storage.assets,
      relativePath = projects + w.doc.id + '.nrig';
    try {
      lifetime.signal.throwIfAborted();
      if (initial && !initial.canWrite()) return w;
      const receipt = await assets.write({
        relativePath,
        body,
        mediaType: 'application/octet-stream',
        ...(w.digest ? { expectedSha256: w.digest } : {}),
      });
      if (receipt.sha256 !== digest) throw new Error('存档内容不匹配');
    } catch (e) {
      const read = await new Archive(assets).read(relativePath).catch(() => null);
      if (read && read.digest !== digest && read.digest !== w.digest)
        throw new Error('本机已有这个工程的其他版本。要保留当前修改，请另存副本。');
      if (read?.digest !== digest) throw e;
    }
    if (!lifetime.signal.aborted) notifySaved();
    return { ...w, saved: w.doc.revision, digest };
  }
  const open = (path: string) =>
    void run(async () => {
      if (current && changed() && path === projects + current.doc.id + '.nrig') {
        const here = current;
        const entries = await new Archive((await requireStorage('打开 2D 工程')).client.storage.assets).list(path);
        const stored = entries.find((entry) => entry.relativePath === path);
        if (current !== here || !stored || stored.sha256 === here.digest) return;
      }
      if (!path || !(await allowReplace())) return;
      const previous = current, place = epoch;
      const s = await requireStorage('打开 2D 工程');
      const { bytes, digest } = await new Archive(s.client.storage.assets).read(path);
      const work = await unpack(bytes);
      if (path !== projects + work.doc.id + '.nrig') throw new Error('存档身份不匹配');
      const ready = await prepare(work, digest);
      const reference = await readReference(s, ready).catch(() => undefined);
      if (previous !== current || place !== epoch) throw new Error('编辑位置已改变，请重新打开');
      if (reference) {
        ready.firstRequest = reference.firstRequest;
        ready.firstResponse = reference.firstResponse;
        artwork.set(ready.original, async () => reference.image);
      }
      display(ready);
      if (reference) setReference(reference.image);
      else if (ready.sourceLink) status('原画缺失或已改变。仍可编辑分层和动作，在「一起改」里可以找回原画。', true);
    });
  function atEditor(work: Active): Active {
    const focus = select('focus').value;
    const view: NonNullable<Active['doc']['view']> = {
      ...editorPosition(),
      focus: focus === 'page' || focus === 'face' || focus === 'chest' ? focus : 'all',
      pane: !el('feedback').hidden ? 'feedback' : !el('layer').hidden ? 'layer' : 'animate',
      selection: [...selected],
      draft: directions.draft(work),
      skipped: directions.skipped(work),
    };
    return { ...work, doc: { ...work.doc, view } };
  }
  async function saveCurrent() {
    const w = current;
    if (!w || trial) return false;
    const snapshot = atEditor(w);
    const saved = await save(await requireStorage('保存 2D 工程到 Nimi'), snapshot);
    if (!current || current.doc.id !== w.doc.id || lifetime.signal.aborted) return false;
    current = {
      ...current,
      doc: { ...current.doc, view: saved.doc.view },
      saved: saved.saved,
      digest: saved.digest,
      sourceLink: saved.sourceLink,
    };
    directions.refresh();
    refreshTitle();
    status(changed() ? pendingNotice : saveNotice);
    if (completedFor === w.doc.id) job('');
    return !changed();
  }
  button('save').onclick = () =>
    void run(async () => {
      await saveCurrent();
    });
  function nameProject(copy: boolean) {
    if (!current || trial) return;
    const w = current;
    const dialog = document.getElementById('rename') as HTMLDialogElement;
    const field = dialog.querySelector('input')!;
    field.value = projectTitle(w.doc.name) + (copy ? ' 副本' : '');
    field.maxLength = 256;
    dialog.returnValue = 'cancel';
    dialog.showModal();
    field.select();
    dialog.addEventListener(
      'close',
      () => {
        const name = field.value.trim();
        if (!name || dialog.returnValue !== 'ok' || current !== w) return;
        if (!copy) {
          if (name === projectTitle(w.doc.name)) return;
          current = { ...w, doc: { ...w.doc, name, revision: w.doc.revision + 1 } };
          directions.refresh();
          refreshTitle();
          return;
        }
        void run(async () => {
          const duplicate = atEditor({
            ...w,
            doc: { ...withoutReview(w.doc), name, id: crypto.randomUUID() },
            digest: undefined,
          });
          const saved = await save(await requireStorage('另存工程副本到 Nimi'), duplicate);
          if (current === w && directions.changed(w)) {
            status('已另存「' + name + '」。未发意见和审阅选择留在当前工程，还没有保存。');
          } else if (current === w) {
            current = saved;
            directions.refresh();
            refreshTitle();
            updateGenerationMode();
          } else status('已另存「' + name + '」，继续编辑当前工程。');
        });
      },
      { once: true },
    );
  }
  button('copy').onclick = () => nameProject(true);
  button('title').onclick = () => nameProject(false);
  button('sourceFile').onclick = () => {
    if (!current || trial) return;
    download(current.bytes, current.doc.name + ' · 分层原稿.' + current.doc.kind);
  };
  button('carry').onclick = () => {
    try {
      if (current) download(portable(atEditor(current)), current.doc.name + '.nrig');
    } catch (e) {
      fail(e);
    }
  };
  function deliver(cropToPage: boolean) {
    void run(async () => {
      if (!current || trial) return;
      const w = current;
      status('正在准备动画…');
      const glb = await exportGLB(w.figure, { cropToPage });
      lifetime.signal.throwIfAborted();
      download(new Uint8Array(glb), w.doc.name + (cropToPage ? ' · 原画幅.glb' : '.glb'));
      status('');
    });
  }
  button('deliver').onclick = () => deliver(false);
  button('framedFile').onclick = () => deliver(true);
  void listHistory(true).catch(() => {
    if (historyVersion === 1) history.replaceChildren(new Option('连接 Nimi 后刷新', ''));
  });

  let choice: Choices | undefined,
    candidate: Active | undefined,
    jobAbort: AbortController | undefined,
    raw: Uint8Array<ArrayBuffer> | undefined;
  let rawFormat: ai.RequestKind = 'svg';
  let completedFor: string | undefined;
  const artistAnswer = el<HTMLTextAreaElement>('artistAnswer');
  const answers = new Map<string, string>();
  let approvedAnswer: ReturnType<typeof answerReview>;
  function job(text: string, documentId?: string, diagnostic?: string) {
    completedFor = documentId;
    el('clarify').hidden = true;
    artistAnswer.value = '';
    el('artistQuestion').textContent = '';
    el('job').textContent = text;
    el('jobFindings').replaceChildren();
    const details = el<HTMLDetailsElement>('jobDetails');
    details.hidden = !diagnostic;
    details.querySelector('summary')!.textContent = '查看诊断';
    details.open = false;
    el('jobReason').textContent = diagnostic ?? '';
  }
  function outcome(r: Receipt) {
    if (r.waiting) {
      const failed = r.status === 'paused' && r.timings?.at(-1)?.phase === 'failed' && r.result;
      job(
        failed ? failed + '未自动重发。' : '上一步的云端结果未确认，可能已计费。未自动重发。',
        undefined,
        failed ? undefined : r.result,
      );
    } else if (noLayerSource(r)) {
      job([r.result, noLayerMessage].filter(Boolean).join(' '));
    } else if (r.status === 'ready') {
      job(candidate ? '初稿已备好。打开工程，看看动作是否合意。' : '已保存初稿。', undefined, r.result);
      el('jobDetails').querySelector('summary')!.textContent = r.findings?.length
        ? '助手的判断与画面提醒'
        : '查看制作助手的说明';
      showList('jobFindings', r.findings ?? []);
    } else if (r.status === 'review') {
      const findings = r.findings ?? [];
      const issue = candidate?.figure.issues[0];
      let lead = issue ? '暂时无法导出动画。' + issue : '请先核对候选，再决定是否保存。';
      if (!issue && r.candidate?.paintedEyes)
        lead = '原画里眼睛是闭着的。点「睁眼」看看补画的眼形和瞳色是否合意。';
      if (r.candidate?.fitted === false) {
        lead = '重绘稿没有对齐原画。可打开候选工程修改，或在「找回绘图结果」里查找之前的分区图。';
      } else if (r.needsFace) {
        if (r.opening) lead = '已保留睁眼试稿。眼口尚未绑定，当前只能保存分层工程。';
        else if (r.originalEyes === 'closed')
          lead = '分层已保留。原画中的双眼闭着，还需要睁眼时的画面才能制作注视动作。';
        else if (r.originalEyes === 'obscured')
          lead = '还需确认侧脸或遮挡处的眼位。分层已保留，暂时无法导出动画。';
        else lead = '眼睛和嘴唇还没分开。分层已保留，暂时无法导出动画。';
      }
      const canAnswer = !current && canAnswerReview(r);
      job(lead, undefined, canAnswer ? undefined : r.result);
      if (canAnswer) {
        el('clarify').hidden = false;
        el('artistQuestion').textContent = r.result;
        artistAnswer.value = answers.get(r.id) ?? '';
      }
      const details = el<HTMLDetailsElement>('jobDetails');
      details.hidden = !findings.length && (canAnswer || !r.result);
      details.querySelector('summary')!.textContent = canAnswer
        ? '查看检查结果'
        : findings.length
          ? r.result
            ? '助手说明与检查结果'
            : '查看检查结果'
          : '制作助手的观察';
      details.open = !canAnswer && !!r.result && !r.needsFace && !issue;
      showList('jobFindings', findings);
    } else job(r.result || '已保留当前进度。');
  }
  function updateGenerationMode() {
    const mode = ai.generationMode(
      current ? { id: current.doc.id, name: projectTitle(current.doc.name) } : undefined,
      completedFor,
    );
    const auto = input('auto');
    el('paired').hidden = !selectedPNG || !!current || !!jobAbort || !!production;
    el('autoChoice').hidden = !mode.initial || !!production;
    auto.disabled = !mode.initial || !!jobAbort;
    if (!mode.initial) auto.checked = false;
    el('generationMode').hidden = !mode.notice;
    el('generationMode').textContent = mode.notice;
    if (mode.clearCompletion) job('');
  }
  const disclosure = el('choice').textContent;
  const invalidate = () => {
    choice = undefined;
    approvedAnswer = undefined;
    reviewSource = undefined;
    button('send').hidden = true;
    button('verify').hidden = !!production;
    el('choice').textContent = disclosure;
    button('send').disabled = true;
  };
  artistAnswer.oninput = () => {
    const id = production?.current.id;
    if (!id || el('clarify').hidden) return;
    if (artistAnswer.value) answers.set(id, artistAnswer.value);
    else answers.delete(id);
    invalidate();
  };
  studio.addEventListener('input', () => {
    epoch++;
  });
  studio.addEventListener(
    'click',
    (event) => {
      // Watching a preview or reading the cost of a step doesn't move
      // the author to another project or editing position.
      if (event.target instanceof Element && event.target.closest('#rig-filmViews, #rig-steps')) return;
      if (playingTake !== undefined && event.target instanceof Element && event.target.closest('#rig-play')) return;
      epoch++;
    },
    true,
  );
  // Selecting an illustration and opening a saved take both replace the
  // reference. Only the newest read may supply it or enable a cost approval.
  let latestRead = 0;
  let fresh = false;
  async function paint(newProject = false) {
    if (jobAbort) {
      inspect('generate');
      return;
    }
    if (newProject && !(await allowReplace())) return;
    fresh = newProject;
    studio.classList.add('generating');
    inspect('generate');
    input('reference').click();
  }
  button('png').onclick = button('choosePNG').onclick = () => paint();
  input('reference').oncancel = () => {
    if (!current && !reference) studio.classList.remove('generating');
    fresh = false;
  };
  input('reference').onchange = async () => {
    const file = input('reference').files?.[0];
    input('reference').value = '';
    const replace = fresh;
    fresh = false;
    if (!file || jobAbort) return;
    const before = current, place = epoch, request = ++latestRead;
    const here = () => !lifetime.signal.aborted && !root.hidden && !jobAbort && request === latestRead;
    invalidate();
    button('verify').disabled = true;
    try {
      const { image } = await readIllustration(file);
      if (file.type === 'image/png') await decodeCanvas(image).catch(() => {
        throw new Error('无法打开这张 PNG，请检查文件是否完整。');
      });
      if (!here()) return;
      if (before !== current || (replace && current && place !== epoch))
        throw new Error('编辑位置已改变，请重新选择原画。');
      status('');
      startBrief(image, replace);
    } catch (error) {
      if (here()) fail(error);
    } finally {
      if (request === latestRead && !jobAbort) button('verify').disabled = false;
    }
  };
  function startBrief(file: File, replace = false) {
    selectedPNG = file;
    if (replace && current) {
      clearTrial();
      seek(0);
      current = undefined;
      selected.clear();
      studio.classList.add('empty');
      directions.refresh();
      el('diagnostic').hidden = el('editing').hidden = true;
      viewport.hidden = true;
      status('');
      updateGenerationMode();
    }
    clearFilm();
    previousRun = '';
    production = undefined;
    invalidate();
    button('newTake').hidden = true;
    el('makingTitle').textContent = '让原画动起来';
    el('allowance').hidden = false;
    el<HTMLTextAreaElement>('intent').readOnly = false;
    button('verify').hidden = button('verify').disabled = false;
    el('usage').hidden =
      el('steps').hidden =
      button('resume').hidden =
      button('underpaint').hidden =
      button('newReview').hidden =
        true;
    button('chooseGuide').disabled = false;
    if (candidate || raw) {
      button('redrawAi').hidden = button('adopt').hidden = button('raw').hidden = true;
      candidate = raw = undefined;
      job('之前的结果保留在「制作记录」。');
    } else job('');
    input('auto').checked = false;
    setReference(file);
    updateGenerationMode();
    if (!current) {
      el('intro').hidden = true;
      el('comparison').hidden = false;
    }
    button('choosePNG').textContent = '更换参考图';
  }
  button('newTake').onclick = () =>
    void run(async () => {
      const owner = production;
      if (!owner || jobAbort || owner.current.waiting || owner.current.painting) return;
      const { id, name } = owner.current;
      const source = await owner.source();
      if (owner !== production || id !== runs.value || jobAbort || lifetime.signal.aborted) return;
      startBrief(new File([source], name + '.png', { type: 'image/png' }));
      const intent = el<HTMLTextAreaElement>('intent');
      intent.focus();
      intent.select();
    });
  button('chooseGuide').onclick = () => input('guide').click();
  input('guide').onchange = () => {
    const file = input('guide').files?.[0];
    const png = selectedPNG;
    input('guide').value = '';
    if (!file || !png || current || jobAbort) return;
    const place = epoch;
    void run(async () => {
      if (file.size > 64 * 1024 * 1024) throw new Error('文件超过 64 MiB');
      button('chooseGuide').disabled = true;
      job('正在按分层稿提取原画…');
      try {
        const name = png.name.replace(/\.png$/i, '').slice(0, 240);
        const [bytes, source] = await Promise.all([file.arrayBuffer(), decodeCanvas(png)]);
        const guide = await prepare(await start(new Uint8Array(bytes), name, 'svg'));
        const { work, review } = await matchArtwork(guide, source);
        if (current || jobAbort || lifetime.signal.aborted || selectedPNG !== png) return;
        if (epoch !== place) {
          job('你已切换工作位置。需要继续时，请重新选择分层稿。');
          return;
        }
        if (!work) {
          job([...guide.figure.issues, ...(guide.page.review ?? []), ...review].join('。'));
          return;
        }
        if (review.length) work.doc.referenceReview = review;
        artwork.set(work.original, async () => png);
        display(work, true);
        job('已按分层稿提取原画。请检查转头、眼口和袖口后保存。', work.doc.id);
      } catch (error) {
        if (!current && !jobAbort && !lifetime.signal.aborted && selectedPNG === png)
          job('未能提取原画。' + message(error));
      } finally {
        button('chooseGuide').disabled = false;
      }
    });
  };
  const runs = select('runs');
  let production: Production | undefined;
  let extension: Limits | undefined;
  let reviewSource: ReviewSource | undefined;
  let previousRun = '';
  function showReceipt(r: Receipt) {
    if (lifetime.signal.aborted) return;
    if (jobAbort && !current && !r.editBase && !candidate) {
      const control = button('motionView');
      if (r.candidate?.fitted && !r.needsFace && !r.partition &&
          production?.current.id === r.id && production.playableTake === r.candidate.number) {
        el('filmViews').hidden = control.hidden = false;
        if (!sheet) button('frames').hidden = true;
        if (playingTake !== r.candidate.number) control.textContent = playingTake ? '试播新版' : '试播草稿';
      } else if (!reviewing) control.hidden = true;
    }
    const usage = el('usage');
    usage.hidden = false;
    const tokens = r.inputTokens + r.outputTokens;
    usage.textContent =
      '看图和修正 ' +
      r.calls +
      ' / ' +
      r.maxCalls +
      ' 次' +
      (r.maxDrawings ? ' · 绘图 ' + r.drawings + ' / ' + r.maxDrawings + ' 次' : ' · 未重新绘图') +
      (r.missingUsage ? ' · ' + r.missingUsage + ' 次未返回用量' : '');
    el('tokenUsage').textContent = tokens ? '已报告 ' + tokens.toLocaleString() + ' 个文本模型 token' : '';
    el('steps').hidden = !r.steps.length && !r.timings?.length && !tokens;
    el('timing').hidden = !r.timings?.length && !tokens;
    el('callTimes').replaceChildren(
      ...(r.timings ?? []).map((t) => {
        const row = document.createElement('p');
        const seconds = (ms: number) => (ms / 1000).toFixed(2) + ' 秒';
        row.textContent = [
          '第 ' + t.step + ' 步',
          t.mode === 'stream' ? '流式' : '同步',
          t.firstMs === undefined ? '' : '首次返回 ' + seconds(t.firstMs),
          t.unavailableAction ? '操作不可用，未执行' : '',
          (t.phase === 'completed' ? '完成 ' : t.phase === 'failed' ? '未完成 ' : '已停止 ') +
            seconds(t.elapsedMs),
        ]
          .filter(Boolean)
          .join(' · ');
        if (t.traceId) {
          const code = document.createElement('code');
          code.textContent = t.traceId;
          row.append(document.createElement('br'), code);
        }
        return row;
      }),
    );
    el('timeline').replaceChildren(
      ...r.steps.map((step) => {
        const li = document.createElement('li');
        li.textContent = step.label;
        return li;
      }),
    );
    const item = runs.namedItem(r.id) as HTMLOptionElement | null;
    if (!item) {
      const entry = new Option(r.name + ' · ' + new Date(r.created).toLocaleString(), r.id);
      entry.id = r.id;
      runs.prepend(entry);
    }
    runs.value = r.id;
  }
  const budget = select('budget');
  for (const { maxCalls, maxDrawings } of productionBudgets) {
    const label = maxCalls + ' 步 · ' + maxDrawings + ' 次绘图';
    budget.add(new Option(label, String(maxCalls), maxCalls === 10, maxCalls === 10));
  }
  function limits() {
    const plan = productionBudgets[budget.selectedIndex];
    if (!plan) throw new Error('请先选择制作的用量上限。');
    return plan;
  }
  async function listTakes() {
    const s = await requireStorage('查看制作记录');
    const options: HTMLOptionElement[] = [];
    for await (const { id, record } of listProductions(s)) {
      if (lifetime.signal.aborted || jobAbort) return;
      const option = new Option(
        record ? record.name + ' · ' + new Date(record.created).toLocaleString() : '未能读取这份制作记录',
        id,
      );
      option.disabled = !record;
      option.id = id;
      options.push(option);
    }
    if (lifetime.signal.aborted || jobAbort) return;
    runs.replaceChildren(...options);
    if (!options.length) runs.add(new Option('暂无制作记录', ''));
    button('retrieve').disabled = !runs.value;
  }
  function offer(work: Active | undefined, record?: Production, source?: Blob) {
    const position = playingTake !== undefined && !viewport.hidden && !playing
      ? { ...editorPosition(), focus: select('focus').value }
      : undefined;
    const wasReviewing = !!reviewing;
    endMotionReview();
    if (wasReviewing) showFrames('still');
    if (work && record?.current.candidate?.fitted && !record.current.editBase?.stageReference) {
      work.firstRequest = record.firstRequest;
      work.firstResponse = record.firstResponse;
      artwork.set(work.original, source ? async () => source : () => record.source());
    }
    candidate = work;
    button('adopt').hidden = button('redrawAi').hidden = !candidate;
    const r = record?.current;
    button('adopt').textContent = r?.editBase ? '回到工程对照' : '打开工程，继续改';
    if(r?.editBase) button('redrawAi').hidden=true;
    if (!current && work && reference && r?.candidate?.fitted && !r.needsFace && !r.partition) {
      stage ??= new Stage(viewport);
      reviewing = work.figure;
      backdrop.hidden = scenePiece.hidden = hasBackdrop(work);
      select('focus').value = position?.focus ?? 'all';
      timeline.valueAsNumber = position?.at ?? 0;
      idleTime.valueAsNumber = position?.idleAt ?? 0;
      showIdle(position?.idleAt !== undefined);
      button('play').disabled = false;
      viewport.setAttribute('aria-label', '候选动作预览');
      button('frames').hidden = !sheet;
      if (button('frames').textContent === '试放画面') button('frames').textContent = '关键帧';
      el('filmViews').hidden = button('motionView').hidden = false;
      button('reviewGaze').hidden = !hasIris(work);
      showFrames('motionView');
    }
  }
  let timer: number | undefined;
  const busyProduction = (running: boolean) => {
    window.clearInterval(timer);
    el('making').hidden = el('stopCost').hidden = !running;
    if (running) {
      const started = performance.now();
      const elapsed = () => {
        const total = Math.floor((performance.now() - started) / 1000);
        el('elapsed').textContent = Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
      };
      elapsed();
      timer = window.setInterval(elapsed, 1000);
      const text = el<HTMLTextAreaElement>('intent').value.trim();
      el('brief').textContent = text;
      el('brief').hidden = !text;
      el('generate').scrollTop = 0;
    }
    for (const k of ['choosePNG', 'find', 'verify', 'retrieve']) button(k).disabled = running;
    button('pauseJob').hidden = button('stop').hidden = !running;
    button('pauseJob').disabled = button('stop').disabled = false;
    budget.disabled = runs.disabled = history.disabled = running;
    el<HTMLTextAreaElement>('intent').disabled = running;
    button('send').hidden = true;
    if (running)
      button('underpaint').hidden = button('useRegions').hidden = button('newReview').hidden = true;
    button('resume').hidden = true;
    updateGenerationMode();
  };
  // Continuing a paid task always uses its saved intent. A new brief is
  // an explicit, separate choice even when the original PNG is still here.
  function showBrief(r: Receipt) {
    el('makingTitle').textContent = r.name;
    el<HTMLTextAreaElement>('intent').value = r.intent;
    el<HTMLTextAreaElement>('intent').readOnly = true;
    el('allowance').hidden = el('autoChoice').hidden = button('verify').hidden = true;
    input('auto').checked = false;
    button('choosePNG').textContent = '换原画，另开制作';
    selectedPNG = undefined;
    button('newTake').hidden = r.waiting || !!r.painting;
    button('newTake').textContent = noLayerSource(r) ? '用原画另做一版' : '改要求，另做一版';
    resumeOption(r);
  }
  function reviewMap(r: Receipt) {
    if (current || r.id !== runs.value || !canReviewMap(r)) return;
    if (pickedMap) return pickedMap;
    if (r.opening || canRequestEyes(r) || (r.candidate?.fitted && !r.needsFace)) return;
    return r.mapResult;
  }
  function resumeOption(r: Receipt) {
    const plate = reviewMap(r);
    const regions = button('useRegions');
    const search = !current && !r.waiting && canReviewMap(r) && noLayerSource(r);
    regions.hidden = !plate && !search;
    regions.textContent = !plate ? '查找同一张原画的分区图'
      : pickedMap ? '用这份分区图继续' : '用已画好的分区继续';
    const needsDrawing = canRequestEyes(r);
    button('underpaint').textContent = r.needsFace ? '另建睁眼候选' : '检查并补画遮挡处';
    button('underpaint').hidden =
      !r.candidate?.fitted ||
      !!r.painting ||
      !!r.partition ||
      (!!r.needsFace && !needsDrawing) ||
      (r.waiting && !r.needsFace) ||
      r.id !== runs.value;
    button('newReview').hidden =
      !r.candidate?.fitted ||
      !!r.painting ||
      needsDrawing ||
      (!r.waiting && r.status !== 'ready') ||
      r.id !== runs.value;
    const resume = button('resume');
    resume.hidden = !canResume(r);
    resume.textContent = correctionLimit(r) ? '再检查和修正 6 步 · 不重绘' : '继续制作';
    if (r.status === 'review' && r.editBase) resume.textContent = '另做一版 · 不重绘';
    if (r.status === 'review' && r.opening) resume.textContent = '沿用睁眼试稿继续';
  }
  async function readTake(id: string) {
    const s = await requireStorage('读取制作记录');
    const record = await Production.read(s, id, showReceipt);
    const [work, source] = await Promise.all([record.draft(), record.source()]);
    // The author may reopen an automatically saved take via the production
    // history. Only that exact revision can be used for the next saved edit.
    if (work && record.current.candidate) {
      const path = projects + work.doc.id + '.nrig';
      const entry = (await new Archive(s.client.storage.assets).list(path)).find(
        (a) => a.relativePath === path,
      );
      if (entry?.sha256 === record.current.candidate.digest) {
        work.digest = entry.sha256;
        work.saved = work.doc.revision;
      }
    }
    const selection =
      work && record.current.needsFace && !record.current.partition && !current
        ? await portraitPreview(record, work, await decodeCanvas(source), await previousSelection(record))
        : undefined;
    return { record, work, source, selection };
  }
  const loadingTakes = new Map<string, ReturnType<typeof readTake>>();
  async function restoreProduction() {
    const id = runs.value;
    if (!id || jobAbort) return;
    // The selector changes before the project and its artwork finish loading.
    // Do not leave the previous take's image, cost or actions under the new name.
    if (production?.current.id !== id) {
      offer(undefined);
      clearFilm();
      invalidate();
      raw = undefined;
      for (const key of ['raw', 'usage', 'steps', 'underpaint', 'resume', 'newReview', 'newTake'])
        el(key).hidden = true;
    }
    if (production && production.current.id !== id) {
      el('preview').hidden = true;
      if (reference) URL.revokeObjectURL(reference);
      reference = undefined;
      input('compare').checked = false;
      input('compare').parentElement!.hidden = true;
      showReference();
      previousRun = '';
      production = undefined;
      el('makingTitle').textContent = '制作记录';
      el<HTMLTextAreaElement>('intent').value = '';
      job('正在打开这份记录…');
    }
    const request = ++latestRead,
      original = reference;
    const wanted = () =>
      !lifetime.signal.aborted &&
      id === runs.value &&
      !jobAbort &&
      reference === original &&
      request === latestRead;
    // Opening the history and choosing its first row can overlap. Share
    // the read here and keep the journal lock exclusive across windows.
    const loading = loadingTakes.get(id) ?? readTake(id).finally(() => loadingTakes.delete(id));
    loadingTakes.set(id, loading);
    const loaded = await loading.catch((error) => {
      if (wanted()) {
        job('未能打开这份记录，请刷新进度重试。');
        throw error;
      }
    });
    if (!loaded || !wanted()) return;
    const { record, work, source, selection } = loaded;
    status('');
    invalidate();
    clearFilm();
    production = record;
    previousRun = record.current.id;
    setReference(source);
    if (!current) {
      el('comparison').hidden = false;
      el('intro').hidden = true;
    }
    if (selection) showFilm(...selection.display);
    const r = record.current;
    showReceipt(r);
    offer(work, record, source);
    raw = undefined;
    button('raw').hidden = true;
    el('paired').hidden = true;
    showBrief(r);
    outcome(r);
    const check = selection?.text.lidCheck;
    if (check && !r.waiting && !r.painting) {
      const details = el<HTMLDetailsElement>('jobDetails');
      if (details.hidden) details.querySelector('summary')!.textContent = '查看眼框检查';
      details.hidden = false;
      const row = document.createElement('li');
      row.textContent = (r.opening ? '睁眼试稿 · ' : '上次眼框 · ') + check.message;
      el('jobFindings').prepend(row);
    }
    if (work && r.candidate?.fitted && !r.partition && !r.needsFace && !current) {
      // Opening a saved result is local. Never require another model call
      // to see a sleeve or prop moving against the source illustration.
      const image = await decodeCanvas(source);
      const checks = takeChecks(work, record.reference(work, image), true);
      const replay = await tryDelivery(work, checks, r.editBase ? undefined : image);
      if (production !== record || runs.value !== id || jobAbort || current || lifetime.signal.aborted)
        return;
      if (checks.blockers.length && !work.figure.issues.length) status(checks.blockers[0], true);
      await reviewMotion(
        work,
        image,
        (frame, name, details, detailName) => {
          if (production === record && runs.value === id && !jobAbort) showFilm(frame, name, details, detailName);
        },
        r.editBase,
        'all',
        replay?.measurements.timesMs,
        replay,
      );
    }
  }
  const takes = async () => {
    inspect('generate');
    if (jobAbort) return;
    studio.classList.add('generating');
    await listTakes();
    if (lifetime.signal.aborted || jobAbort) return;
    el<HTMLDetailsElement>('takes').open = true;
    if (runs.value) await restoreProduction();
    else job('还没有保存的制作记录。选择一张原画即可开始。');
    el('takes').scrollIntoView({ block: 'nearest' });
  };
  button('retrieve').onclick = () => void run(restoreProduction);
  runs.onchange = () => void restoreProduction().catch(fail);
  el<HTMLDetailsElement>('takes').ontoggle = () => {
    if (el<HTMLDetailsElement>('takes').open && !runs.options.length) void listTakes().catch(fail);
  };
  budget.onchange = invalidate;
  el('intent').oninput = invalidate;
  async function verify(continuing: boolean, seed?: ReviewSource) {
    invalidate();
    const request = latestRead;
    const file = selectedPNG;
    const prior = continuing ? production?.current : undefined;
    const answer = prior && !el('clarify').hidden ? answerReview(prior, artistAnswer.value) : undefined;
    // Finished edit proposals are immutable. Further work keeps the
    // original merge base in a new production.
    if (!seed && prior?.status === 'review' && (prior.editBase || prior.opening)) seed = 'candidate';
    if (continuing && (!prior || prior.id !== runs.value)) throw new Error('请先查看要继续的制作记录。');
    if (!prior && !file) throw new Error('请先选择一张有权使用的 PNG 或 JPEG 原画。');
    const drawing = seed ? seed==='eyes'||seed==='occlusion' : !prior || !!prior.illustrator;
    let verified = await choices(await requireAi('让原画动起来', drawing), drawing);
    if (
      request !== latestRead ||
      file !== selectedPNG ||
      lifetime.signal.aborted ||
      jobAbort ||
      (prior && (prior !== production?.current || prior.id !== runs.value)) ||
      (answer?.answer ?? '') !== (prior && !el('clarify').hidden ? artistAnswer.value.trim() : '') ||
      (typeof seed === 'object' && (!prior || reviewMap(prior) !== seed))
    )
      return;
    if (
      prior &&
      !seed &&
      prior.candidate?.fitted &&
      !prior.painting &&
      (prior.directorRevision !== verified.director.revision ||
        prior.illustrationRevision !== verified.illustrator?.revision ||
        prior.director !== verified.director.provider ||
        prior.illustrator !== verified.illustrator?.provider)
    ) {
      seed = 'candidate';
      verified = { director: verified.director };
    }
    if (answer && seed) throw new Error('要补充要求，请选「继续制作」。另开检查只使用已保存的要求。');
    approvedAnswer = answer;
    reviewSource = seed;
    choice = verified;
    previousRun = prior?.id ?? '';
    extension = prior && !seed ? correctionLimit(prior) : undefined;
    if ((seed === 'occlusion' || seed === 'eyes') && !verified.illustrator?.mask) {
      choice = undefined;
      throw new Error('此绘图模型没有开放蒙版补画，请选择能同时接收底图和蒙版的模型。');
    }
    if (!seed && prior && noLayerSource(prior, verified.illustrator)) {
      choice = undefined;
      throw new Error(noLayerMessage);
    }
    const plan = seed ? reviewLimit(seed) : (extension ?? prior ?? limits());
    const decisions = seed ? plan.maxCalls : plan.maxCalls - (prior?.calls ?? 0);
    const remaining = seed
      ? plan.maxDrawings
      : Math.min(plan.maxDrawings - (prior?.drawings ?? 0), Math.max(0, decisions - afterDrawing.patch));
    const summary = el('choice');
    summary.replaceChildren();
    const note = (text: string, warn = false) => {
      const p = document.createElement('p');
      p.textContent = text;
      if (warn) p.className = 'warn';
      summary.append(p);
    };
    const limit = (name: string, n: number, model: string) => {
      const p = document.createElement('p'),
        title = document.createElement('strong');
      title.textContent = name + ' · 最多 ' + n + ' 次';
      p.append(title, model);
      summary.append(p);
    };
    if (seed && prior?.waiting) note('上次云端结果未确认，仍可能计费。新任务会另计费用。', true);
    if (answer) note('看图模型将收到这段问答，补充要求会保存在本次制作里。\n' + answer.answer);
    if (seed === 'eyes') note('只为闭眼的原稿补画睁眼特写。另存候选，眼形和瞳色由你确认。');
    else if (seed === 'occlusion') note('只补画被遮住的部分。另存候选，保留原来的动作和绑定。');
    else if (typeof seed === 'object')
      note('用' + (seed === pickedMap ? '你选的分区图' : '这次保存的分区图') + '重新分层并制作动作。另存候选，原记录不变。');
    else if (seed === 'candidate' && prior?.opening)
      note('沿用这份睁眼试稿，重新核对上次的眼口选区。另存候选，原记录不变。眼形和瞳色仍由你决定。');
    else if (seed) note('检查结果另存为新候选，原记录不变。');
    limit('看图和修正', decisions, verified.director.provider);
    if (remaining > 0 && !verified.illustrator) throw new Error('这次修改需要支持补画的绘图模型。');
    if (remaining > 0 && verified.illustrator) limit(seed ? '局部补画' : '绘图', remaining, verified.illustrator.provider);
    else if (prior?.painting && !seed) note('将按上次请求找回绘图，不重新提交。');
    else note(typeof seed === 'object' || prior?.partition ? '沿用已有分区图，不重新绘图。' : '沿用已有分层，不重新绘图。');
    note(
      '看图模型会收到原画、要求和试放画面。' +
        (remaining > 0
          ? seed === 'eyes'
            ? '绘图模型只收到面部特写、眼部选区和要求。'
            : verified.illustrator?.mask
              ? '绘图会发送原画、要求和局部选区。'
              : '绘图会发送原画和要求。'
          : ''),
    );
    if (
      !seed &&
      !prior?.smallMap &&
      !prior?.candidate &&
      !prior?.partition &&
      !prior?.painting &&
      remaining > 1 &&
      decisions > afterDrawing.png + 1 &&
      verified.illustrator?.role === 'reference' &&
      verified.illustrator?.formats.includes('png')
    )
      note('分区输入超限时，助手可在上述额度内用较小副本再画一次。');
    if (
      prior &&
      !seed &&
      !prior.waiting &&
      !prior.painting &&
      !prior.restoreOnly &&
      !prior.eyesOnly &&
      remaining > 0 &&
      decisions > afterDrawing.png &&
      verified.illustrator?.role === 'reference' &&
      verified.illustrator?.formats.includes('png') &&
      prior.failedDrawing !== 'png'
    ) {
      const guideNote = '只缩小绘制分区时的参考图。细小部件可能更难识别，剪图和取色仍用原画。';
      if (prior.smallMap) note(guideNote);
      else if (prior.status === 'paused' && prior.drawings && !prior.candidate && !prior.partition) {
        const option = document.createElement('label');
        const compact = document.createElement('input');
        compact.type = 'checkbox';
        compact.id = 'rig-smallMap';
        option.append(compact, '用较小的参考图重新分区');
        summary.append(option);
        note(guideNote);
      }
    }
    if (remaining > 0 && verified.illustrator?.mask && !seed && !prior?.restoreOnly)
      note('闭眼时可能在额度内补画睁眼特写。完全被挡住的眼睛不补画。新增眼形和瞳色由你确认。');
    const goal = prior
      ? authorIntent(answer?.intent ?? prior.intent, prior.editBase?.dialogue)
      : el<HTMLTextAreaElement>('intent').value;
    for (const line of requirementSummary(goal)) note(line);
    note('请使用已获准的素材。按实际用量计费，金额未知。停止后仍可能计费。', true);
    const more = document.createElement('details'),
      title = document.createElement('summary');
    title.textContent = '每步执行上限';
    more.append(
      title,
      '每次看图最多等待 5 分钟，输出上限 ' + verified.director.maxOutput.toLocaleString() + ' 个 token。',
      '若所选操作明确不可用，助手可用剩余次数改选一次。结果不明时暂停。',
    );
    summary.append(more);
    button('send').textContent =
      seed === 'eyes' && prior?.waiting
        ? '同意另计费用，新建睁眼候选'
        : seed === 'occlusion' || seed === 'eyes'
          ? '同意检查，最多补画一次'
          : seed
            ? '同意并开始检查'
            : prior
              ? '同意并继续制作'
              : '同意并开始制作';
    button('send').disabled = button('send').hidden = false;
    button('verify').hidden = true;
    job('');
    button('send').scrollIntoView({ block: 'nearest' });
  }
  button('verify').onclick = () => void run(() => verify(false));
  button('cancelQuote').onclick = () => {
    invalidate();
    if (production) outcome(production.current);
    const back = !button('useRegions').hidden
      ? button('useRegions')
      : production?.current.needsFace
        ? button('underpaint')
        : button('resume');
    if (!back.hidden) back.focus();
    else if (!button('verify').hidden) button('verify').focus();
  };
  button('useRegions').onclick = () =>
    void run(async () => {
      const draft = production;
      if (!draft || current || jobAbort || draft.current.id !== runs.value) return;
      const start = draft.current;
      const selected = reviewMap(start);
      const version = latestRead;
      const stillHere = () => production === draft && !current && !jobAbort && draft.current === start &&
        runs.value === start.id && latestRead === version && reviewMap(start) === selected;
      if (!selected) job('正在本机查找这张原画的分区图…');
      let map: MapResult | undefined, bytes: Uint8Array<ArrayBuffer>;
      try {
        map = selected ?? await draft.previousMap();
        if (!stillHere()) return;
        if (!map) return job('没有找到同一张原画的可用分区图。未调用模型。');
        const source = await draft.source();
        bytes = await ai.savedDrawing(draft.scope, 'png', map.partition, map.digest);
        await readMap(await decodeCanvas(source), bytes);
      } catch {
        if (stillHere()) job('无法核对这份分区图，请检查本机的原画和分区记录。未调用模型。');
        return;
      }
      if (!stillHere()) return;
      if (!selected) {
        pickedMap = map;
        showFilm(bytes, '同一张原画的分区图');
        resumeOption(start);
        job('找到了这张原画的分区图。用它继续会另存候选，保留这次记录。');
        return;
      }
      await verify(true, map);
    });
  history.onchange = () => {
    if (!pickedMap) return;
    pickedMap = undefined;
    invalidate();
    if (production) resumeOption(production.current);
    else button('useRegions').hidden = true;
    button('raw').hidden = true;
  };
  button('resume').onclick = () => void run(() => verify(true));
  button('newReview').onclick = () => void run(() => verify(true, 'candidate'));
  button('underpaint').onclick = () =>
    void run(() => verify(true, production?.current.needsFace ? 'eyes' : 'occlusion'));
  async function make() {
    if (jobAbort || !choice) return;
    if(directions.running()) { job('请先等本轮修改结束，或在「一起改」里暂停。'); return; }
    const authorized = choice;
    const clarification = approvedAnswer;
    const seed = reviewSource;
    const prior = previousRun ? production : undefined;
    const smallMap =
      !!prior && !seed && !!el('choice').querySelector<HTMLInputElement>('#rig-smallMap:checked');
    if (previousRun && (previousRun !== prior?.current.id || runs.value !== previousRun)) return;
    if (typeof seed === 'object' && (!prior || reviewMap(prior.current) !== seed)) {
      invalidate();
      job('选择的分层已改变。请重新选择并核对费用。');
      return;
    }
    if (!prior) production = undefined;
    const file = selectedPNG;
    if (!prior && !file) return;
    const auto = !prior && !current && input('auto').checked;
    const place = epoch;
    const controller = (jobAbort = new AbortController());
    const signal = AbortSignal.any([controller.signal, lifetime.signal]);
    // @nimi-authority: rule.studio.artwork-first-save
    const canShow = () => auto && !current && epoch === place && !signal.aborted && !!studio.offsetWidth;
    let paused = false;
    busyProduction(true);
    offer(undefined);
    raw = undefined;
    button('raw').hidden = true;
    button('pauseJob').onclick = () => {
      paused = true;
      button('pauseJob').disabled = true;
      job('本步结束后暂停。已完成的部分会保留。');
    };
    button('stop').onclick = () => {
      controller.abort();
      button('stop').disabled = true;
      job('已停止等待，正在核对本次用量…');
    };
    const progress = (text: string) => {
      if (!signal.aborted && !paused) job(text);
    };
    try {
      const s = await requireAi('让原画动起来', !!authorized.illustrator);
      signal.throwIfAborted();
      const verified = await choices(s,!!authorized.illustrator);
      if (JSON.stringify(verified) !== JSON.stringify(authorized))
        throw new Error('模型已变化，请重新核对。');
      // An eye review has its own journal. Give its first inspection the
      // previous alignment on this same drawing, without applying it.
      const previousStudy = seed === 'candidate' && prior && !prior.current.waiting
        ? prior.current.opening
        : undefined;
      const priorMarks = prior && previousStudy ? await previousSelection(prior) : undefined;
      signal.throwIfAborted();
      production = prior
        ? seed
          ? await prior.reviewFrom(seed, verified, showReceipt)
          : prior
        : await Production.start(
            s,
            file!,
            el<HTMLTextAreaElement>('intent').value,
            verified,
            limits(),
            showReceipt,
          );
      const active = production;
      if (prior && !seed && (smallMap || extension || prior.current.status === 'review')) {
        await active.update({
          ...extension,
          ...(smallMap ? { smallMap: true } : {}),
          ...(clarification && { intent: clarification.intent }),
          status: 'paused',
        });
        if (clarification) {
          answers.delete(active.current.id);
          el('brief').textContent = clarification.intent;
        }
      }
      let work = await produce(active, verified, {
        signal,
        progress,
        pause: () => paused,
        show: (frame, name, details, title) => showFilm(frame, name, details, title, true),
        clarification,
        priorMarks: previousStudy && active.current.opening?.digest === previousStudy.digest
          ? priorMarks
          : undefined,
      });
      if (signal.aborted) return;
      if (work && canShow() && active.current.status === 'ready' && !paused) {
        job('正在保存初稿…');
        work = await save(s, work, { job: active, canWrite: canShow });
        if (lifetime.signal.aborted) return;
      }
      // Never offer an editable copy without its pending local write receipt.
      if (work?.digest && canShow() && active.current.status === 'ready' && !paused) {
        work.firstRequest = active.firstRequest;
        work.firstResponse = active.firstResponse;
        artwork.set(work.original, () => active.source());
        display(work, true);
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches && document.visibilityState === 'visible')
          togglePlay(true);
      } else offer(work, active);
      outcome(active.current);
      if(active.current.editBase)directions.returned(active);
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (signal.aborted) {
        const id = production?.current.painting?.request;
        const stopped = production;
        const activeScope = host.getScope();
        job(
          id && stopped && activeScope && !activeScope.signal.aborted
            ? await ai.cancelArtwork(activeScope, id, undefined, (error) =>
                settleDrawingFailure(stopped, id, error),
              )
            : '已停止。已提交的步骤仍可能计费。',
        );
      } else if (isNimiConnectionRequiredError(error)) {
        job(error.result.prompted ? '' : connectionNotice(error.result));
      } else job(message(error));
      if (production) {
        const owner = production;
        offer(await owner.draft().catch(() => undefined), owner);
      }
    } finally {
      jobAbort = undefined;
      button('pauseJob').onclick = button('stop').onclick = null;
      busyProduction(false);
      invalidate();
      if (production) {
        const r = production.current;
        showBrief(r);
        void listHistory(true).catch(() => {});
      }
    }
  }
  button('send').onclick = () => void make();
  button('find').onclick = () =>
    void run(async () => {
      if (jobAbort) return;
      if (!history.value) {
        await listHistory(false);
        return;
      }
      invalidate();
      const controller = (jobAbort = new AbortController());
      busyProduction(true);
      button('pauseJob').hidden = true;
      const signal = AbortSignal.any([controller.signal, lifetime.signal]);
      const path = history.value;
      pickedMap = undefined;
      let requestId: string | undefined;
      button('stop').onclick = () => controller.abort();
      try {
        const s = await requireStorage('找回绘图结果');
        const fmt = ai.requestKind(path);
        const result = await ai.recover(s, path, fmt);
        requestId = result.r.id;
        raw = result.bytes ?? (await ai.result(s, result.job!, signal, job, fmt));
        rawFormat = fmt;
        if (!result.bytes) await ai.storeResult(s, result.r.id, raw, fmt);
        button('raw').hidden = false;
        button('useRegions').hidden = true;
        button('raw').textContent =
          fmt === 'png' ? '下载分区图 PNG' : fmt === 'patch' ? '下载补画参考图' : '下载 AI 原稿文本';
        if (fmt === 'patch') {
          if (!current && reference) showFilm(raw, '补画参考');
          job('已找回局部补画。请回到原制作任务核对效果。只会使用选区内的笔触。');
          return;
        }
        if (fmt === 'png') {
          if (!current && reference) {
            showFilm(raw, '分区图');
            const draft = production;
            if (draft && canReviewMap(draft.current) && history.value === path) {
              pickedMap = { partition: result.r.id, digest: await sha256(raw) };
            }
          }
          job('已找回分区图。请对照原画，确认是要继续的那一份。');
          return;
        }
        const work = await prepare(await start(raw, '分层原画', 'svg', true));
        work.doc.referenceReview = ['这是分层原稿，请自行对照原画。'];
        offer(work);
        job('已找回分层原稿，没有重新请求绘图。');
      } catch (error) {
        if (signal.aborted) job('已停止查找，没有重新请求绘图。');
        else if (isNimiConnectionRequiredError(error)) {
          job(error.result.prompted ? '' : connectionNotice(error.result));
        } else if (error instanceof ai.ArtworkIssue) {
          if (requestId && production) await settleDrawingFailure(production, requestId, error);
          job(error.message, undefined, error.diagnostic);
        } else job(message(error));
      } finally {
        jobAbort = undefined;
        button('stop').onclick = null;
        busyProduction(false);
        if (production) resumeOption(production.current);
      }
    });
  button('raw').onclick = () => {
    if (raw)
      download(
        raw,
        rawFormat === 'png' ? 'parts.png' : rawFormat === 'patch' ? 'underpaint.png' : 'artwork.svg.txt',
      );
  };
  function showScene(target: Active) {
    reviewing = target.figure;
    const whole = target === withScene,
      cut = target === piece?.work;
    backdrop.setAttribute('aria-pressed', String(whole));
    scenePiece.setAttribute('aria-pressed', String(cut));
    scenePiece.textContent = piece ? '所选静物' : '圈选静物';
    button('adopt').textContent = whole ? '打开带背景的工程' : cut ? '打开带静物的工程' : '打开工程，继续改';
    el('sceneNote').hidden = !whole && !cut;
    el('backdropNote').hidden = !whole;
    el('pieceNote').hidden = !cut;
    if (!viewport.hidden) draw();
  }
  function toggleScene(mode: 'backdrop' | 'piece' | 'edit') {
    void run(async () => {
      const base = candidate;
      const source = base && artwork.get(base.original);
      if (!base || !source || !reviewing || current || jobAbort) return;
      const cached = mode === 'backdrop' ? withScene : piece?.work;
      if (cached && mode !== 'edit') return showScene(reviewing === cached.figure ? base : cached);
      const here = () =>
        candidate === base && reviewing && !current && !jobAbort && !root.hidden && !lifetime.signal.aborted;
      backdrop.disabled = scenePiece.disabled = button('adopt').disabled = true;
      if (mode === 'backdrop') backdrop.textContent = '补全背景中…';
      else if (playing) seek(timeline.valueAsNumber);
      try {
        const place = epoch;
        const image = await decodeCanvas(await source());
        if (!here()) return;
        if (mode === 'backdrop') {
          const next = await addBackdrop(base, image);
          if (!here()) return;
          withScene = next;
          showScene(next);
        } else {
          if (epoch !== place || (viewport.hidden && mode !== 'edit')) return;
          const selected = await chooseScenePiece(
            pieceDialog,
            base,
            { source: image, prior: piece },
            timeline.valueAsNumber,
          );
          if (!selected || !here()) return;
          piece = selected;
          showScene(piece.work);
          if (viewport.hidden) showFrames('motionView');
        }
      } finally {
        backdrop.disabled = scenePiece.disabled = button('adopt').disabled = false;
        backdrop.textContent = '原画背景';
        if (here() && document.activeElement === document.body)
          (mode === 'backdrop' ? backdrop : scenePiece).focus({ preventScroll: true });
      }
    });
  }
  backdrop.onclick = () => toggleScene('backdrop');
  scenePiece.onclick = () => toggleScene('piece');
  button('pieceEdit').onclick = () => toggleScene('edit');
  button('adopt').onclick = () =>
    void run(async () => {
      const target = selectedTake();
      if (!target) return;
      const record = production;
      if (record?.current.editBase) {
        const r = record.current;
        if (!current || !belongsTo(current, r)) {
          if (!(await allowReplace()) || production !== record) return;
          const previous = current, place = epoch;
          const project = r.editBase!.project;
          const archive = new Archive((await requireStorage('读取原工程')).client.storage.assets);
          const path = projects + project + '.nrig';
          const exists = (await archive.list(path)).some((e) => e.relativePath === path);
          let base: Active;
          if (exists) {
            const entry = await archive.read(path);
            base = await prepare(await unpack(entry.bytes), entry.digest);
          } else {
            const seed = await record.editSource();
            base = { ...seed, doc: { ...seed.doc, id: project } };
          }
          if (previous !== current || place !== epoch || production !== record || !belongsTo(base, r))
            throw new Error('工程或候选已变动，请重新选择。');
          if (!r.editBase!.stageReference) {
            base.firstRequest = record.firstRequest;
            base.firstResponse = record.firstResponse;
            artwork.set(base.original, () => record.source());
          }
          display(base);
        }
        directions.returned(record);
        inspect('feedback');
        return;
      }
      if (!(await allowReplace()) || target !== selectedTake()) return;
      const position =
        reviewing === target.figure
          ? { focus: select('focus').value, ...editorPosition() }
          : undefined;
      display(target, true);
      if (position) {
        select('focus').value = position.focus;
        stage!.focus(position.focus);
        restorePosition(position);
      }
      job('已打开候选「' + target.doc.name + '」，请核对后保存。', target.doc.id);
      if (!target.figure.issues.length) inspect('feedback');
      candidate = undefined;
      button('redrawAi').hidden = button('adopt').hidden = true;
    });
  const directions = feedback(studio, {
    current: () => current,
    reviewEdited: refreshSaved,
    passiveScope: () => host.getScope(),
    requireAi,
    requireStorage,
    position: editorPosition,
    source: (work) => artwork.get(work.original),
    link: (work, source) => artwork.set(work.original, source),
    pair: (work, image) => {
      current = work;
      artwork.set(work.original, async () => image);
      // A separate creation brief still owns its own submitted PNG.
      if (!selectedPNG && !production) setReference(image);
      refreshTitle();
      status('已添加参考图。保存工程后，重开就能继续使用。');
    },
    resume: async (id) => {
      const work = current;
      if (!work || jobAbort || directions.running()) return;
      await listTakes();
      if (work !== current || jobAbort || lifetime.signal.aborted) return;
      runs.value = id;
      if (runs.value !== id) throw new Error('没有找到上次的进度。');
      inspect('generate');
      el<HTMLDetailsElement>('takes').open = true;
      await restoreProduction();
    },
    unavailable: () => !!(jobAbort || trial || busy),
    signal: lifetime.signal,
    message,
    apply: (work) => {
      current = work;
      renderLayers(work);
      refresh();
      draw();
      status('已应用这次修改。保存工程后可以重开继续。');
    },
  });
  function resetPrivateWorkspace() {
    epoch++;
    if (playing) pausePlayback();
    current = undefined;
    loaded = undefined;
    donor = undefined;
    trial = undefined;
    reviewed = undefined;
    selected.clear();
    clearRange();
    if (reference) URL.revokeObjectURL(reference);
    reference = undefined;
    selectedPNG = undefined;
    for (const id of ['preview', 'comparison']) el(id).removeAttribute('src');
    el('preview').hidden = el('comparison').hidden = true;
    viewport.hidden = el('editing').hidden = true;
    el('intro').hidden = false;
    el('layers').replaceChildren();
    el('layerTitle').textContent = '图层';
    el('title').textContent = '原画';
    el('saved').textContent = '';
    for (const id of buttons) button(id).disabled = true;
    button('sourceFile').disabled = true;
    studio.classList.remove('generating', 'reviewing', 'directing');
    inspect('generate');
    status('');
    host.onPrivateClosed?.();
  }

  function clearPrivateState() {
    historyVersion++;
    history.replaceChildren(new Option('连接 Nimi 后刷新', ''));
    jobAbort?.abort();
    production = undefined;
    previousRun = '';
    choice = undefined;
    candidate = undefined;
    raw = undefined;
    answers.clear();
    loadingTakes.clear();
    runs.replaceChildren();
    button('retrieve').disabled = true;
    button('raw').hidden = true;
    button('adopt').hidden = button('redrawAi').hidden = true;
    clearFilm();
    invalidate();
    directions.clearPrivate();
    if (current && (current.digest || current.sourceLink)) {
      resetPrivateWorkspace();
    } else if (!current && reference && !selectedPNG) {
      resetPrivateWorkspace();
    }
  }

  function onScopeChange(
    nextScope: NimiAppScope | null,
    reason: NimiScopeChangeReason,
    retained: boolean,
    clearPrivate = false,
  ) {
    if (clearPrivate) {
      clearPrivateState();
    }
    if (nextScope) {
      void listHistory(true).catch(() => {});
      return;
    }
    if (retained || reason === 'transient-disconnect') return;
    if (reason === 'manual-disconnect') {
      historyVersion++;
      history.replaceChildren(new Option('连接 Nimi 后刷新', ''));
      return;
    }
    // signed-out, revoked, or non-retained session-changed: clear private Nimi state.
    if (!clearPrivate) {
      clearPrivateState();
    }
  }

  inspect('generate');
  return {
    open,
    openSample: () => {
      void run(() => openSample());
    },
    takes,
    pick: () => button('pick').click(),
    paint: () => paint(true),
    importFile: (file: File) => {
      void run(() => openFile(file));
    },
    onScopeChange,
    away: () => {
      if (playing) seek(timeline.valueAsNumber);
    },
    close: () => {
      lifetime.abort();
      window.clearInterval(timer);
      fringe.close('keep');
      spillDialog.close('cancel');
      restoreInk.close('cancel');
      pieceDialog.close('cancel');
      trailDialog.close('cancel');
      holdDialog.close('cancel');
      gazeDialog.close();
      directions.close();
      irisDialog.close('cancel');
      el<HTMLDialogElement>('unsaved').close();
      resize.disconnect();
      tabObserver.disconnect();
      cancelAnimationFrame(frame);
      clearFilm();
      stage?.dispose();
      if (reference) URL.revokeObjectURL(reference);
      studio.remove();
    },
  };
}
