import { waitForNimiShell, type NimiAppScope } from '@nimiplatform/app-shell';
import { Archive } from '../storage';
import { sha256 } from '../glb';
import { canvas, decodeCanvas, importArtwork } from './artwork';
import { edit, pack, start, unpack, matchBasis, type Work, type Basis } from './document';
import { buildFigure, exportGLB, Stage } from './stage';
import { duration, roles, sample, structure, type Edit, type Page, type Role, type Stain } from './rig';
import * as ai from './illustrate';
import { layout } from './view';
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
) {
  const row = document.createElement('label'),
    input = document.createElement('input'),
    output = document.createElement('output');
  row.className = 'slider';
  row.textContent = label;
  Object.assign(input, { type: 'range', min, max, step, value });
  output.value = input.value;
  input.oninput = () => (output.value = input.value);
  input.onchange = () => change?.(input.valueAsNumber);
  row.append(input, output);
  box.append(row);
  return input;
}
type Figure = ReturnType<typeof buildFigure>;
type Active = Work & {
  basis: Basis;
  page: Page;
  figure: Figure;
  original: Figure;
  digest?: string;
  saved?: number;
};
const projects = 'rig/projects/';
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

export function mountRigStudio(root: HTMLElement) {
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
  const fail = (e: unknown) => status(message(e), true);
  const scope = async () => {
    const active = (await waitForNimiShell({ signal: lifetime.signal })).scope;
    if (!active) throw new Error('请连接 Nimi 后使用本机存档或 AI 功能');
    lifetime.signal.throwIfAborted();
    return active;
  };
  let current: Active | undefined, stage: Stage | undefined, loaded: Figure | undefined;
  let frame = 0,
    playing = false,
    epoch = 0,
    busy = false;
  let rect: Stain['rect'],
    rgb: NonNullable<Stain['sample']>['rgb'] | undefined,
    picking = false;
  let reference: string | undefined;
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
  const changed = () => current && current.saved !== current.doc.revision;
  const allowReplace = () => !changed() || confirm('尚未保存当前修订。放弃未保存的修改并打开其他工程？');
  function refreshTitle() {
    if (!current) return;
    const { doc } = current;
    el('title').textContent =
      (doc.generated ? 'AI · ' : '') +
      doc.name +
      ' · r' +
      doc.revision +
      (changed() ? ' · 未保存' : ' · 已保存');
    button('undo').disabled = !doc.past.length;
    button('redo').disabled = !doc.future.length;
    button('save').disabled = !changed();
    button('deliver').disabled = current.figure.issues.length > 0;
  }
  function currentLayer() {
    return selected.size === 1 ? current?.page.layers.find((l) => selected.has(l.id)) : undefined;
  }
  function draw() {
    if (!current || !stage) return;
    const figure = input('original').checked ? current.original : current.figure;
    if (loaded !== figure) {
      stage.load(figure);
      stage.focus(select('focus').value);
      loaded = figure;
      showRange();
    }
    const active = currentLayer();
    const part =
      active &&
      figure.parts.find(
        (p) =>
          p.layer === active ||
          (['iris', 'light'].includes(figure.structure.bindings.get(active.id)!.role) &&
            p.joint.role === 'white' &&
            p.joint.dir === (active.x + active.w / 2 >= p.joint.headX ? 1 : -1)),
      );
    const t = timeline.valueAsNumber;
    stage.draw(
      sample(figure.structure.motion, t),
      input('wire').checked ? part?.layer.id : undefined,
      input('solo').checked ? part?.layer.id : undefined,
    );
    el('timecode').textContent = t + ' ms';
  }
  function seek(ms: number) {
    cancelAnimationFrame(frame);
    playing = false;
    button('play').textContent = '播放';
    timeline.valueAsNumber = ms;
    draw();
  }
  function togglePlay() {
    if (playing) {
      seek(timeline.valueAsNumber);
      return;
    }
    clearRange();
    playing = true;
    button('play').textContent = '暂停';
    const start = performance.now() - timeline.valueAsNumber;
    function tick(time: number) {
      if (!playing) return;
      timeline.valueAsNumber = Math.round((time - start) % duration);
      if (studio.offsetWidth) draw();
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }
  button('play').onclick = togglePlay;
  button('reset').onclick = () => seek(0);
  button('test').onclick = () => seek(890);
  button('half').onclick = () => seek(807);
  timeline.oninput = () => seek(timeline.valueAsNumber);
  for (const id of ['wire', 'solo', 'original']) input(id).onchange = draw;
  select('focus').onchange = () => {
    stage?.focus(select('focus').value);
    draw();
    showRange();
  };
  input('compare').onchange = () => {
    el('comparison').hidden = !input('compare').checked;
    viewport.hidden = !current || input('compare').checked;
    el('intro').hidden = !!current || input('compare').checked;
  };

  function describeSelection() {
    const label = selected.size + ' 层 · ' + (rect ? '框内' : '全层') + (rgb ? ' · 已取色' : '');
    el('selection').textContent = label + '。同层含皮肤时请框选布料或取色。';
    button('apply').disabled = !selected.size;
    const l = currentLayer(),
      host = el('joint'),
      role = select('role');
    host.replaceChildren();
    role.hidden = !l;
    el('part').textContent = l ? l.name : '选一个图层以调整部位和支点';
    if (!current || !l) return;
    const binding = current.figure.structure.bindings.get(l.id)!;
    role.value = binding.role;
    role.onchange = () => commit({ kind: 'bind', layer: l.id, settings: { role: role.value as Role } });
    if (binding.role === 'sleeve')
      slider(host, '袖型宽度', binding.width ?? 1, 0.7, 1.5, 0.05, (n) => {
        commit({ kind: 'bind', layer: l.id, settings: { ...binding, width: n } });
        status('已重算 ' + l.name + ' 的轮廓与绑定。请播放检查袖口和肩部。');
      });
    if (binding.role === 'sleeve')
      slider(host, '肩袖贴合', binding.attachment ?? 1, 0, 1, 0.05, (n) => {
        commit({ kind: 'bind', layer: l.id, settings: { ...binding, attachment: n } });
      });
    if (['arm', 'sleeve'].includes(binding.role)) {
      const part = current.figure.parts.find((p) => p.layer === l)!;
      const [px, py] = part.joint.pivot;
      const pivot: [number, number] = binding.pivot ?? [
        Math.max(0, Math.min(1, (px - l.x) / l.w)),
        Math.max(0, Math.min(1, (py - l.y) / l.h)),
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
  }

  function refresh() {
    if (!current) return;
    refreshTitle();
    const { figure } = current;
    const { motion } = figure.structure;
    input('original').checked = false;
    el('issues').classList.toggle('warn', !!figure.issues.length);
    el('issues').textContent = figure.issues.length
      ? figure.issues.join(' · ')
      : figure.parts.length +
        ' 张网格 · ' +
        figure.parts.reduce((n, p) => n + p.mesh.triangles.length / 3, 0) +
        ' 个三角面。请复核眼口、发梢、颈肩和袖口。';
    const panel = el('motion');
    panel.replaceChildren();
    const controls = [
      ['turn', '转头', -1],
      ['gaze', '注视', -1],
      ['blink', '闭眼', 0],
      ['blinkMs', '停顿 ms', 40],
      ['mouth', '张口', 0],
      ['arm', '摆臂', 0],
      ['drag', '发梢与袖摆', 0],
      ['leftCorrection', '左眼补偿', -1],
    ] as const;
    for (const [key, label, min] of controls)
      slider(panel, label, motion[key], min, key === 'blinkMs' ? 420 : 1, key === 'blinkMs' ? 5 : 0.05, (n) => {
        commit({ kind: 'motion', motion: { ...motion, [key]: n } });
        if (!playing) seek(key === 'leftCorrection' ? 807 : key === 'gaze' ? 690 : 890);
      });
    describeSelection();
    draw();
  }
  function commit(action: Edit | 'undo' | 'redo') {
    if (!current) return;
    try {
      const doc = edit(current.doc, action);
      const figure = buildFigure(
        current.page,
        structure(current.page, doc.past, current.original.structure),
        current.basis,
      );
      if (typeof action === 'object' && action.kind === 'shade' && figure.changed === current.figure.changed)
        throw new Error('选区没有变化，请检查范围和色差');
      current = { ...current, doc, figure };
      refresh();
      status('修订 ' + doc.revision + ' 已保留在工作区');
    } catch (e) {
      fail(e);
    }
  }
  button('undo').onclick = () => commit('undo');
  button('redo').onclick = () => commit('redo');
  function choose(filter: (p: Figure['parts'][number]) => boolean) {
    selected.clear();
    for (const part of current?.figure.parts ?? []) if (filter(part)) selected.add(part.layer.id);
    el('layers')
      .querySelectorAll('input')
      .forEach((c) => (c.checked = selected.has(c.value)));
    describeSelection();
    draw();
    if (!selected.size) status('未选中图层');
  }
  button('left').onclick = () => choose((p) => p.joint.role === 'sleeve' && p.joint.dir === 1);
  button('top').onclick = () => choose((p) => ['body', 'collar', 'sleeve'].includes(p.joint.role));
  button('none').onclick = () => choose(() => false);
  for (const [role, label] of Object.entries(roles)) select('role').add(new Option(label, role));

  function clearRange() {
    picking = false;
    rect = undefined;
    rgb = undefined;
    input('crop').checked = false;
    el('frame').hidden = true;
    describeSelection();
  }
  button('clear').onclick = clearRange;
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
    picking = true;
    seek(0);
    status('请点选要匹配的颜色。仅在已选图层和范围内生效。');
  };
  input('crop').onchange = () => {
    if (input('crop').checked) {
      picking = false;
      seek(0);
      status('在原始姿态上拖动框选布料。');
    } else {
      rect = undefined;
      el('frame').hidden = true;
      describeSelection();
    }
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
      status('已取色 RGB ' + [r, g, b].join('、'));
      describeSelection();
    } else if (input('crop').checked) {
      seek(0);
      origin = coords(e);
      viewport.setPointerCapture(e.pointerId);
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
    if (root.hidden) epoch++;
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

  async function prepare(work: Work & { basis?: Basis }, digest?: string): Promise<Active> {
    const page = await importArtwork(work.bytes, work.doc.kind, work.basis);
    const original = buildFigure(
      page,
      structure(page, [], work.basis ? matchBasis(page, work.basis) : undefined),
      work.basis,
    );
    const figure = work.doc.past.length
      ? buildFigure(page, structure(page, work.doc.past, original.structure), original.basis)
      : original;
    return {
      ...work,
      basis: original.basis,
      page,
      figure,
      original,
      digest,
      saved: digest ? work.doc.revision : undefined,
    };
  }
  function display(work: Active) {
    lifetime.signal.throwIfAborted();
    stage ??= new Stage(viewport);
    current = work;
    selected.clear();
    clearRange();
    input('copyName').value = '';
    input('compare').checked = false;
    select('focus').value = 'all';
    el('intro').hidden = el('comparison').hidden = true;
    viewport.hidden = el('editing').hidden = false;
    for (const id of buttons) button(id).disabled = false;
    const layers = el('layers');
    layers.replaceChildren();
    el('layerTitle').textContent = '图层 · ' + work.page.layers.length;
    for (const l of [...work.page.layers].reverse()) {
      const label = document.createElement('label'),
        check = document.createElement('input');
      check.type = 'checkbox';
      check.value = l.id;
      check.onchange = () => {
        if (check.checked) selected.add(l.id);
        else selected.delete(l.id);
        describeSelection();
        draw();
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
      text.textContent = l.name;
      text.title = l.name;
      label.append(check, preview, text);
      layers.append(label);
    }
    refresh();
    seek(0);
    status('已打开 ' + work.doc.name + '。拖动时间线检查动作，修改后请保存。');
  }
  async function openFile(file: File) {
    if (file.size > 64 * 1024 * 1024) throw new Error('文件超过 64 MiB');
    const previous = current;
    status('正在读取原稿并绑定网格…');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const name = file.name.toLowerCase();
    const work = name.endsWith('.nrig')
      ? await unpack(bytes)
      : await start(bytes, file.name, name.endsWith('.psd') ? 'psd' : 'svg');
    const ready = await prepare(work);
    if (current !== previous) throw new Error('编辑位置已改变，请重新打开');
    display(ready);
  }
  button('import').onclick = button('pick').onclick = () => input('file').click();
  input('file').onchange = () => {
    const file = input('file').files?.[0];
    input('file').value = '';
    if (file && allowReplace()) void run(() => openFile(file));
  };
  async function list() {
    const s = await scope();
    const box = select('stored');
    const items = [];
    let cursor = '';
    do {
      const result = await s.client.storage.assets.list({ prefix: projects, ...(cursor ? { cursor } : {}) });
      items.push(...result.assets);
      cursor = result.nextCursor;
    } while (cursor);
    const requests = await ai.requests(s);
    lifetime.signal.throwIfAborted();
    box.replaceChildren(
      ...items
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(
          (a) =>
            new Option(
              new Date(a.updatedAt).toLocaleString() +
                ' · ' +
                a.relativePath.slice(projects.length, projects.length + 6),
              a.relativePath,
            ),
        ),
    );
    select('history').replaceChildren(
      ...requests.map(
        (r) =>
          new Option(
            new Date(r.createdAt).toLocaleString() + ' · ' + r.relativePath.split('/').at(-1)!.slice(0, 6),
            r.relativePath,
          ),
      ),
    );
  }
  async function save(s: NimiAppScope, w: Active) {
    const body = pack(w),
      digest = 'sha256:' + (await sha256(body));
    const assets = s.client.storage.assets,
      relativePath = projects + w.doc.id + '.nrig';
    try {
      lifetime.signal.throwIfAborted();
      const receipt = await assets.write({
        relativePath,
        body,
        mediaType: 'application/octet-stream',
        ...(w.digest ? { expectedSha256: w.digest } : {}),
      });
      if (receipt.sha256 !== digest) throw new Error('存档内容不匹配');
    } catch (e) {
      const read = await new Archive(assets).read(relativePath).catch(() => null);
      if (read?.digest !== digest) throw e;
    }
    return { ...w, saved: w.doc.revision, digest };
  }
  button('refresh').onclick = () => void run(list);
  button('open').onclick = () =>
    void run(async () => {
      const path = select('stored').value;
      if (!path || !allowReplace()) return;
      const previous = current;
      const { bytes, digest } = await new Archive((await scope()).client.storage.assets).read(path);
      const work = await unpack(bytes);
      if (path !== projects + work.doc.id + '.nrig') throw new Error('存档身份不匹配');
      const ready = await prepare(work, digest);
      if (previous !== current) throw new Error('编辑位置已改变，请重新打开');
      display(ready);
    });
  button('save').onclick = () =>
    void run(async () => {
      if (!current) return;
      const w = current;
      const saved = await save(await scope(), w);
      if (current.doc.id === w.doc.id) {
        current = { ...current, saved: saved.saved, digest: saved.digest };
        refreshTitle();
      }
      status('已保存 r' + w.doc.revision + '。工程包含原稿、局部修改和动作。');
      await list();
    });
  button('copy').onclick = () =>
    void run(async () => {
      if (!current) return;
      const w = current;
      const name = input('copyName').value.trim() || w.doc.name + ' 副本';
      if (name.length > 256) throw new Error('工程名称过长');
      const duplicate = { ...w, doc: { ...w.doc, name, id: crypto.randomUUID() }, digest: undefined };
      const saved = await save(await scope(), duplicate);
      if (current === w) display(saved);
      status('已另存 ' + name);
      await list();
    });
  button('carry').onclick = () => {
    try {
      if (current) download(pack(current), current.doc.name + '.nrig');
    } catch (e) {
      fail(e);
    }
  };
  button('deliver').onclick = () =>
    void run(async () => {
      if (!current) return;
      const w = current;
      status('正在烘焙网格和动作…');
      const glb = await exportGLB(w.figure);
      lifetime.signal.throwIfAborted();
      download(new Uint8Array(glb), w.doc.name + '-r' + w.doc.revision + '.glb');
      status('已生成独立 GLB · Listening。保留 .nrig 工程以继续编辑。');
    });
  void list().catch(() => {
    el('stored').replaceChildren(new Option('连接 Nimi 后刷新', ''));
  });

  let choice: ai.Choice | undefined,
    candidate: Active | undefined,
    jobAbort: AbortController | undefined,
    raw: Uint8Array<ArrayBuffer> | undefined;
  let jobId = '',
    jobOwner: NimiAppScope | undefined;
  function job(text: string) {
    el('job').textContent = text;
  }
  const invalidate = () => {
    choice = undefined;
    button('send').disabled = true;
  };
  studio.addEventListener('input', () => {
    epoch++;
  });
  studio.addEventListener(
    'click',
    () => {
      epoch++;
    },
    true,
  );
  input('reference').onchange = () => {
    invalidate();
    if (reference) URL.revokeObjectURL(reference);
    const file = input('reference').files?.[0];
    if (!file) return;
    reference = URL.createObjectURL(file);
    for (const id of ['preview', 'comparison']) el<HTMLImageElement>(id).src = reference;
    el('preview').hidden = false;
    input('compare').disabled = false;
  };
  button('verify').onclick = () =>
    void run(async () => {
      invalidate();
      if (!input('reference').files?.[0]) throw new Error('请先选择一张有权使用的 PNG 参考图');
      choice = await ai.describe(await scope());
      el('choice').textContent =
        choice.provider +
        '。发送 1 张 PNG 及要求，生成 1 份分层 SVG。费用由所选服务收取，金额未知，取消后仍可能计费。请确认拥有相应权限。';
      button('send').disabled = !!jobAbort;
    });
  async function generate(resume: boolean) {
    if (jobAbort) return;
    const op = (jobAbort = new AbortController());
    const signal = AbortSignal.any([op.signal, lifetime.signal]);
    const place = epoch;
    const direction = el<HTMLTextAreaElement>('intent').value;
    const file = input('reference').files?.[0];
    const auto = !current && !resume && input('auto').checked;
    const canShow = () => auto && !current && epoch === place && !signal.aborted && !!studio.offsetWidth;
    const selectedChoice = choice;
    invalidate();
    button('find').disabled = true;
    button('stop').disabled = false;
    try {
      const s = (jobOwner = await scope());
      jobId = '';
      candidate = undefined;
      raw = undefined;
      button('adopt').hidden = button('raw').hidden = true;
      let submissionId: string, svg: Uint8Array<ArrayBuffer> | undefined;
      let submitted: Awaited<ReturnType<typeof ai.submit>>['job'] | undefined;
      if (resume) {
        const path = select('history').value;
        if (!path) throw new Error('没有可找回的请求');
        const saved = await ai.recover(s, path);
        submissionId = saved.r.id;
        svg = saved.svg;
        if (epoch === place) el<HTMLTextAreaElement>('intent').value = saved.r.instruction;
        submitted = saved.job;
      } else {
        if (!file || file.type !== 'image/png' || !selectedChoice) throw new Error('请选择 PNG 并核对模型');
        if (file.size > 32 * 1024 * 1024) throw new Error('原图超过 32 MiB');
        await decodeCanvas(file);
        job('正在保存请求…');
        const submission = await ai.submit(s, selectedChoice, file, direction, signal, () => {
          void list().catch(fail);
          job('已保留请求身份。若结果未知，可用原请求找回。');
        });
        submitted = submission.job;
        submissionId = submission.request.id;
      }
      jobId = submitted?.jobId || '';
      if (signal.aborted && jobId) {
        await s.client.ai.scenarioJobs.cancel(jobId, 'Stopped artwork generation');
        return;
      }
      if (!svg && submitted) {
        svg = await ai.result(s, submitted, signal, job);
        signal.throwIfAborted();
        raw = svg;
        button('raw').hidden = false;
        await ai.storeResult(s, submissionId, svg);
      }
      if (!svg) throw new Error('找不到已完成的 SVG');
      raw = svg;
      button('raw').hidden = false;
      const work = await start(svg, 'AI-' + submissionId.slice(0, 8) + '.svg', 'svg', true);
      signal.throwIfAborted();
      candidate = await prepare(work);
      signal.throwIfAborted();
      button('adopt').hidden = false;
      if (canShow() && !candidate.figure.issues.length) {
        candidate = await save(s, candidate);
        if (canShow()) {
          display(candidate);
          candidate = undefined;
          button('adopt').hidden = true;
          job('已保存本机初稿。请与参考图对照检查遮挡与比例。');
          await list();
          return;
        }
      }
      job('候选已就绪。' + (candidate.figure.issues.join(' · ') || '请确认后打开，不会修改当前作品。'));
    } catch (e) {
      if (!signal.aborted) job(message(e) + '。已提交的请求请按原记录核对，不会自动重试。');
    } finally {
      jobAbort = undefined;
      jobId = '';
      jobOwner = undefined;
      button('find').disabled = false;
      button('stop').disabled = true;
    }
  }
  button('raw').onclick = () => {
    if (raw) download(raw, 'artwork.svg.txt');
  };
  button('find').onclick = () => void generate(true);
  button('send').onclick = () => void generate(false);
  button('stop').onclick = () => {
    jobAbort?.abort();
    job('已停止等待，请找回原请求核对取消和计费状态。');
    if (jobId)
      void jobOwner?.client.ai.scenarioJobs
        .cancel(jobId, 'Stopped artwork generation')
        .then((r) => job('取消回执 · ' + (r.job.stopOutcome ?? '未确认') + '。请核对实际费用。'))
        .catch(() => job('取消未确认，请按原请求核对。'));
  };
  button('adopt').onclick = () => {
    if (!candidate || !allowReplace()) return;
    display(candidate);
    candidate = undefined;
    button('adopt').hidden = true;
  };
  return () => {
    lifetime.abort();
    resize.disconnect();
    tabObserver.disconnect();
    cancelAnimationFrame(frame);
    stage?.dispose();
    if (reference) URL.revokeObjectURL(reference);
    studio.remove();
  };
}
