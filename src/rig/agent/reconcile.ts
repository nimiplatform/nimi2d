import { layerName } from '../layer-name';
import { addedBackdrop } from '../backdrop';
import { pack } from '../document';
import { motionDefaults } from './requirements';
import { revise, type Active } from '../project';
import {
  gripFor,
  operations,
  roles,
  supportsSide,
  supportsSway,
  type Binding,
  type Edit,
  type Motion,
  type Operation,
  type Redraw,
  type Structure,
} from '../rig';

export type Choice = {
  id: string;
  // The set of independent edges can shrink when the author edits a layer.
  edgeIds?: string[];
  label: string;
  before: string;
  current: string;
  proposed: string;
  conflict: boolean;
  rebind?: true;
  blocked?: string;
};

const labels: Record<string, string> = {
  turn: '转头',
  yaw: '脸部朝向',
  gaze: '左右视线',
  gazeY: '上下视线',
  centerGaze: '眼神回中',
  blink: '闭眼',
  blinkMs: '闭眼停顿',
  blinkCloseMs: '合上眼睛',
  blinkOpenMs: '睁开眼睛',
  breeze: '轻风',
  openEyes: '睁眼幅度',
  mouth: '张口',
  arm: '摆臂',
  drag: '发梢与袖摆',
  leftCorrection: '左眼补偿',
  hairFlow: '发梢摆动',
  clothFlow: '衣料摆动',
  leftInward: '左臂内收',
  rightInward: '右臂内收',
  singleOpening: '单次张口',
  preserveLipShape: '保留原画唇形',
  reduceLipOverlap: '减轻唇线重叠',
  closedAtRest: '起始闭眼',
  idleBlink: '待机眨眼',
  breath: '待机呼吸',
  gain: '运动幅度',
  swayDelayMs: '摆动延后',
  sleeveFollow: '转身时的袖料跟随',
  width: '宽度',
  attachment: '肩袖贴合',
  pivot: '转动中心',
  side: '左右侧',
  role: '绑定部位',
  follow: '跟随',
  grip: '握持',
  flex: '多点牵引',
  coveredEye: '眼部遮挡',
  cut: '下缘约束',
};

// The editor, a reopened project and the working copy can all have
// different object identities and different ordering of optional fields.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(b)) return false;
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>;
  return (
    Object.keys(left).every((k) => same(left[k], right[k])) &&
    Object.keys(right).every((k) => k in left || right[k] === undefined)
  );
}

function display(v: unknown, key: string): string {
  if (v == null) return '默认';
  if (typeof v === 'boolean') return v ? '开' : '关';
  if (v === 'bottom') return '贴齐下缘';
  if (v === 'left' || v === 'right') return v === 'left' ? '角色左侧' : '角色右侧';
  if (Array.isArray(v)) return v.map((n) => display(n, '')).join('，');
  if (typeof v === 'number') return Number(v.toFixed(3)) + (key.endsWith('Ms') ? ' 毫秒' : '');
  return String(v);
}

function bindingLabel(b: Binding, key: keyof Binding, name: (id: string) => string) {
  if (key === 'swayDelayMs' && !b.swayDelayMs) return '不延后';
  if (key === 'sleeveFollow') return b.sleeveFollow ? Math.round(b.sleeveFollow * 100) + '%' : '关闭';
  if (key === 'breeze') {
    const wind = b.breeze;
    if (!wind) return '无';
    const direction = { left: '左', right: '右', up: '上', down: '下' }[wind.direction];
    return (
      '向' +
      direction +
      ' · ' +
      Math.round(wind.strength * 100) +
      '% · ' +
      wind.startMs +
      '–' +
      wind.endMs +
      ' 毫秒'
    );
  }
  if (key === 'coveredEye' && b.coveredEye) {
    const { side, layer } = b.coveredEye;
    return (side === 'left' ? '左眼' : '右眼') + (layer ? '被' + name(layer) + '遮住' : '在侧面');
  }
  if (key === 'role' || key === 'follow' || key === 'grip' || key === 'flex') {
    if (b.flex)
      return [...new Set(b.flex.map((p) => name(p.target)))].join('、') + ' · ' + b.flex.length + ' 处接触';
    if (b.grip) return b.grip.map(({ hand, cuff }) => name(hand) + '与' + name(cuff)).join('、');
    if (b.follow) return '跟随' + name(b.follow);
    return roles[b.role];
  }
  return display(b[key], key);
}

// A redraw carries a full binding snapshot. Its pixels, motion settings
// and masks have different owners, even when stored in one edit.
function paint(r?: Redraw) {
  return (
    r && [
      r.digest,
      r.bounds,
      r.insert,
      r.outlineFrom,
      r.backdropUnder,
      r.fromSelection,
      r.keepGrid,
      r.jaw,
      r.accessory,
      r.scenePiece,
    ]
  );
}
function appearance(s: Structure, id: string) {
  const grid = s.paintBases.get(id);
  return {
    ink: paint(s.redraws.get(id)),
    grid: grid && [paint(grid.source), grid.edges],
    jaw: s.jaw.has(id),
    masks: s.stains.filter((stain) => stain.layers.includes(id)).map(({ layers, ...mask }) => mask),
  };
}

// An author's extra mask may survive the redraw. Comparing the whole
// appearance would offer that same redraw again and compound its tint.
type Appearance = ReturnType<typeof appearance>;
function applied(before: Appearance, target: Appearance, now: Appearance) {
  const { masks: old, ...base } = before;
  const { masks: wanted, ...next } = target;
  const { masks, ...current } = now;
  if (!same(base, next) && !same(next, current)) return false;
  if (same(old, wanted) || same(masks, wanted)) return true;
  const delta = wanted.slice(old.length);
  return (
    delta.length > 0 &&
    same(wanted.slice(0, old.length), old) &&
    masks.length >= wanted.length &&
    same(masks.slice(-delta.length), delta)
  );
}

function references(b: Binding) {
  return [
    ...(b.flex?.map((p) => p.target) ?? []),
    ...(b.breeze ? [b.breeze.root.target] : []),
    ...(b.grip?.flatMap((p) => [p.hand, p.cuff]) ?? []),
    ...(b.follow ? [b.follow] : []),
    ...(b.coveredEye?.layer ? [b.coveredEye.layer] : []),
  ];
}

// Keep a cut and its replacement layers together. A later brush stroke
// on one of those layers belongs to the same replay, in original order.
function artwork(edits: Edit[], base: Structure, proposed: Structure, current: Structure) {
  const groups: { layers: Set<string>; edits: Operation[] }[] = [];
  const batches = edits.flatMap((edit) => {
    const all = [...operations([edit])];
    // The same tool call may tint an unrelated layer. Leave that choice
    // independent unless it actually touches one of the repainted parts.
    return [
      all.filter((op) => op.kind === 'redraw'),
      ...all
        .filter(
          (op) =>
            op.kind === 'stack' ||
            op.kind === 'shade' ||
            (op.kind === 'bind' && !base.bindings.has(op.layer)),
        )
        .map((op) => [op]),
    ];
  });
  for (const changes of batches) {
    if (!changes.length) continue;
    const layers = new Set<string>();
    for (const op of changes) {
      if (op.kind === 'motion') continue;
      if (op.kind === 'shade') {
        for (const id of op.stain.layers) layers.add(id);
        continue;
      }
      layers.add(op.layer);
      if (op.kind === 'stack') for (const id of [op.inFrontOf, ...(op.together ?? [])]) layers.add(id);
      if (op.kind === 'redraw') {
        // A depth anchor is not a paint target. Only a new anchor needs
        // to be created in the same replay as the layer that uses it.
        if (op.insert) {
          if (!base.bindings.has(op.insert.anchor)) layers.add(op.insert.anchor);
          for (const ref of references(proposed.bindings.get(op.layer)!))
            if (!base.bindings.has(ref)) layers.add(ref);
        }
        if (op.outlineFrom) layers.add(op.outlineFrom);
        for (const layer of op.backdropUnder ?? []) layers.add(layer);
      }
    }
    const group = { layers, edits: changes };
    for (let i = groups.length - 1; i >= 0; i--) {
      const earlier = groups[i];
      if (![...layers].some((id) => earlier.layers.has(id))) continue;
      for (const id of earlier.layers) layers.add(id);
      group.edits.unshift(...earlier.edits);
      groups.splice(i, 1);
    }
    groups.push(group);
  }
  // Keep a shared edge pass together for the author, except where a
  // later brush stroke or tint needs its own decision. Never split a cut.
  return groups.flatMap(group => {
    if (group.layers.size < 2 || !group.edits.every(op =>
      op.kind === 'redraw' && op.cleanup === 'edge' && op.keepShade && !op.insert &&
      !op.outlineFrom && !op.backdropUnder && base.bindings.has(op.layer)
    )) return [group];
    const edited = [...group.layers].filter(id =>
      !current.bindings.has(id) || !same(appearance(base, id), appearance(current, id)));
    if (!edited.length) return [group];
    const remaining = [...group.layers].filter(id => !edited.includes(id));
    return [remaining, ...edited.map(id => [id])].filter(ids => ids.length).map(ids => ({
      layers: new Set(ids),
      edits: group.edits.filter(op => op.kind === 'redraw' && ids.includes(op.layer)),
    }));
  });
}
function plan(base: Active, proposed: Active, current: Active, selected: ReadonlySet<string>) {
  for (const work of [proposed, current]) {
    if (
      work.doc.original !== base.doc.original ||
      work.doc.kind !== base.doc.kind ||
      !same(work.basis, base.basis)
    )
      throw new Error('原稿或初始绑定不同，不能把修改套到这件作品上。');
  }
  const past = base.doc.past;
  if (!past.every((op, i) => same(op, proposed.doc.past[i])))
    throw new Error('候选没有沿用这次修改前的版本，请重新对照。');
  let shared = 0;
  while (shared < past.length && same(past[shared], current.doc.past[shared])) shared++;
  // Undo can be the author's last deliberate choice. Ignore only the
  // redo history that was already there when the request was sent.
  const known = [...past, ...base.doc.future];
  const undone = current.doc.future.filter((op, i) => !same(op, known[current.doc.past.length + i]));
  const authored = [...operations([...current.doc.past.slice(shared), ...undone])];
  const changes = proposed.doc.past.slice(past.length);
  const a = base.figure.structure,
    b = proposed.figure.structure,
    c = current.figure.structure;
  const names = new Map([...current.page.layers, ...proposed.page.layers].map((l) => [l.id, l.name]));
  const name = (id: string) => layerName(names.get(id) ?? '缺失图层');
  const choices: Choice[] = [];
  const take = (choice: Choice) => {
    choices.push(choice);
    if (!selected.has(choice.id)) return false;
    if (choice.blocked) throw new Error(choice.blocked);
    return true;
  };
  const edits: Operation[] = [];
  const motion = { ...c.motion };
  const defaults: Partial<Motion> = motionDefaults;
  const touched = (key: keyof Motion) => {
    const original = a.motion[key] ?? defaults[key];
    return original !== (c.motion[key] ?? defaults[key]) ||
      authored.some((op) => op.kind === 'motion' && (op.motion[key] ?? defaults[key]) !== original);
  };
  const conflict = (key: keyof Motion) => {
    if (key === 'idleBlink' || key === 'closedAtRest') return touched('idleBlink') || touched('closedAtRest');
    // A late rotation changes the look the artist just chose, even
    // when the pupil path itself would be untouched.
    if (key === 'turn') return touched('turn') || touched('yaw');
    if (key === 'yaw' || key === 'gaze' || key === 'centerGaze' || key === 'gazeY')
      return touched('yaw') || (key === 'yaw' && touched('turn')) ||
        touched('gaze') || touched('centerGaze') || touched('gazeY');
    if (key === 'reduceLipOverlap' || key === 'preserveLipShape')
      return touched('reduceLipOverlap') || touched('preserveLipShape');
    return touched(key);
  };
  for (const k of new Set([...Object.keys(a.motion), ...Object.keys(b.motion)] as (keyof typeof motion)[])) {
    const before = a.motion[k] ?? defaults[k],
      target = b.motion[k] ?? defaults[k],
      now = c.motion[k] ?? defaults[k];
    if (before === target || target === now) continue;
    if (
      take({
        id: 'motion.' + k,
        label: labels[k],
        before: display(before, k),
        current: display(now, k),
        proposed: display(target, k),
        // Two controls acting on the same expression can override each
        // other even when their individual values still look independent.
        conflict: conflict(k),
        ...(k === 'idleBlink' && target && c.motion.closedAtRest && {
          blocked: '当前版本平时闭眼，不能再加待机眨眼。',
        }),
        ...(k === 'preserveLipShape' && target && base.figure.matchedLips && !current.figure.matchedLips && {
          blocked: '口部图层已经改变，原来的开合方式不能直接套用。',
        }),
      })
    ) {
      if (b.motion[k] === undefined) delete motion[k];
      else Object.assign(motion, { [k]: b.motion[k] });
    }
  }
  if (!same(motion, c.motion)) edits.push({ kind: 'motion', motion });
  const bindings = new Map<string, Binding>();
  const missing = (id: string) =>
    !c.bindings.has(id) || !same(paint(c.additions.get(id)), paint(a.additions.get(id)));
  const changedLayer = (id: string) =>
    a.bindings.has(id) &&
    (!same(a.bindings.get(id), c.bindings.get(id)) || !same(appearance(a, id), appearance(c, id)));
  // Planting a wrist changes how that arm moves, even if the edit itself
  // only adds a support. The opposite arm and facial timing stay independent.
  const armChanged = (binding: Binding) =>
    !!binding.grip &&
    (a.motion.arm !== c.motion.arm ||
      binding.grip.some(({ cuff }) => {
        const arm = base.figure.parts.find((p) => p.layer.id === cuff);
        if (!arm) return false;
        const side = arm.joint.dir > 0 ? 'leftInward' : 'rightInward';
        return (a.motion[side] ?? 0) !== (c.motion[side] ?? 0);
      }));
  const occupied = (item: string, binding: Binding) =>
    binding.grip?.some(({ hand, cuff }) =>
      [hand, cuff].some((layer) => {
        const owner = gripFor(c, layer)?.item;
        return owner && owner !== item && !same(a.bindings.get(owner)?.grip, c.bindings.get(owner)?.grip);
      }),
    );
  const inUse = '手或袖口已用于另一处握持或支撑，请先核对现有绑定。';
  for (const [id, before] of a.bindings) {
    const target = b.bindings.get(id)!;
    if (same(before, target)) continue;
    const now = c.bindings.get(id);
    const next = { ...now } as Binding;
    const keys = Object.keys({ ...before, ...target }) as (keyof Binding)[];
    const changed = keys.filter((k) => !same(before[k], target[k]));
    const connection: (keyof Binding)[] = ['flex', 'grip', 'follow', 'role'];
    const primary = connection.find((k) => changed.includes(k));
    // A role switch or new parent can remove independent sway. Show
    // that timing change with the binding, including a late author edit.
    if (primary && (changed.includes('swayDelayMs') || (now?.swayDelayMs && !supportsSway(target))))
      connection.push('swayDelayMs');
    // A change of anatomy can invalidate the former side and independent
    // cloth motion. Never offer half of that reassignment as a valid edit.
    if (changed.includes('role')) {
      if (changed.includes('side') || (now?.side && !supportsSide(target.role))) connection.push('side');
      if (changed.includes('cut') || (now?.cut && !['arm', 'sleeve'].includes(target.role))) connection.push('cut');
    }
    if (primary && (changed.includes('sleeveFollow') || (now?.sleeveFollow && (target.role !== 'sleeve' || target.follow))))
      connection.push('sleeveFollow');
    for (const k of changed) {
      // A switch from following one hand to several pins is one choice.
      const linked = connection.includes(k);
      if (linked && k !== primary) continue;
      const fields = linked ? connection : [k];
      if (now && fields.every((key) => same(now[key], target[key]))) continue;
      const differs = (u: Binding) =>
        fields.some((key) => !same(u[key], before[key])) ||
        ((k === 'swayDelayMs' || k === 'sleeveFollow' || k === 'side') &&
          (u.role !== before.role || u.follow !== before.follow));
      const refs =
        k === 'coveredEye' && target.coveredEye?.layer
          ? [target.coveredEye.layer]
          : linked || k === 'breeze'
            ? references(target)
            : [];
      const absent =
        missing(id) ||
        refs.some((ref) =>
          a.bindings.has(ref)
            ? missing(ref)
            : c.bindings.has(ref) && !same(paint(c.additions.get(ref)), paint(b.additions.get(ref))),
        );
      const conflict =
        !now ||
        differs(now) ||
        (linked && !!target.grip && (armChanged(target) || [id, ...refs].some(changedLayer))) ||
        authored.some(
          (op) => (op.kind === 'bind' || op.kind === 'redraw') && op.layer === id && differs(op.settings),
        );
      const included = fields.filter(key => key !== k && ['side', 'swayDelayMs', 'cut', 'sleeveFollow'].includes(key));
      const describe = (binding: Binding) => [k, ...included].map(key => bindingLabel(binding, key, name)).join(' · ');
      const label = k === 'grip' && target.role === 'stationary' ? '支撑' : labels[k];
      if (
        take({
          id: id + '.' + k,
          label: name(id) + ' · ' + [label, ...included.map(key => labels[key])].join('与'),
          before: describe(before),
          current: now ? describe(now) : '图层已移除',
          proposed: describe(target),
          conflict,
          ...(linked && now && now.role !== 'fixed' && now.role !== target.role && { rebind: true as const }),
          ...(k === 'side' && target.side && now && !supportsSide(now.role) && {
            blocked: '当前部位不能单独设定左右侧，请先核对绑定。',
          }),
          ...(k === 'sleeveFollow' && now && (now.role !== 'sleeve' || now.follow) && {
            blocked: '当前部位已不是独立衣袖，请先核对绑定。',
          }),
          ...(k === 'swayDelayMs' && now && !supportsSway(now) && {
            blocked: '这个图层的绑定已改变，无法单独延后摆动。',
          }),
          ...(absent && { blocked: '原来的图层已不在当前版本，请先恢复它。' }),
          ...(linked && occupied(id, target) && { blocked: inUse }),
        })
      ) {
        for (const key of fields) {
          if (target[key] === undefined) delete next[key];
          else Object.assign(next, { [key]: target[key] });
        }
        bindings.set(id, next);
      }
    }
  }
  const chosen = new Set<Operation>();
  for (const { layers, edits: ops } of artwork(changes, a, b, c)) {
    const ids = [...layers];
    const added = ids.filter((id) => !a.bindings.has(id));
    // The initial cut knows where to insert a new object. Its final
    // binding knows what the object carries or supports after touch-ups.
    const drivers = added.flatMap((id) => references(b.bindings.get(id)!));
    const anchors = ops.flatMap((op) => (op.kind === 'redraw' && op.insert ? [op.insert.anchor] : []));
    const stacked = ops.flatMap((op) => (op.kind === 'stack' ? [op.layer, ...(op.together ?? [])] : []));
    const snapshot = (s: Structure) => ({
      paint: ids.map((id) => appearance(s, id)),
      added: added.map((id) => [paint(s.additions.get(id)), s.bindings.get(id)]),
      order: stacked.map((id) => s.order[s.order.indexOf(id) - 1]),
    });
    const before = snapshot(a),
      now = snapshot(c),
      target = snapshot(b);
    if (
      same(before, target) ||
      (same(now.order, target.order) &&
        same(now.added, target.added) &&
        target.paint.every((item, i) => applied(before.paint[i], item, now.paint[i])))
    )
      continue;
    const redraw = ops.filter((op) => op.kind === 'redraw');
    const transfers = redraw.filter(op => op.outlineFrom);
    const cleanup = redraw.length && redraw.every(op => op.cleanup === redraw[0].cleanup && !op.insert)
      ? redraw[0].cleanup
      : undefined;
    const paintTitle = transfers.length ? '轮廓随「' + [...new Set(transfers.map(op => name(op.layer)))].join('、') + '」移动'
      : cleanup === 'edge' ? '淡化亮边' : cleanup === 'paper' ? '清理底色' : '重绘';
    const shade = ops.some((op) => op.kind === 'shade');
    const title = [redraw.length ? paintTitle : '', shade ? '调色' : '', stacked.length ? '画序' : '']
      .filter(Boolean)
      .join('与');
    const replace = ops.some(
      (op) => op.kind === 'redraw' && !op.keepShade && appearance(c, op.layer).masks.length,
    );
    let blocked: string | undefined;
    const backdrop = added.some((id) => addedBackdrop(proposed, id));
    if (added.some((id) => c.bindings.has(id)))
      blocked = '这个位置已有另一张新图层，请基于当前版本重新修改。';
    // A full sheet behind the previous anchor can cover a newly moved layer.
    else if (backdrop && c.order[0] !== a.order[0])
      blocked = '底层已经改变，请按现在的画面重新放入背景。';
    else if ([...ids, ...drivers, ...anchors].some((id) => a.bindings.has(id) && missing(id)))
      blocked = '原来的图层已不在当前版本，请先恢复它。';
    else if (added.some((id) => occupied(id, b.bindings.get(id)!))) blocked = inUse;
    else if (replace) blocked = '这次重绘会清除已有调色，请保留选区后重新修改。';
    const changed =
      !same(before, now) ||
      drivers.some(changedLayer) ||
      anchors.some((id) => a.order[0] === id && c.order[0] !== id) ||
      added.some((id) => armChanged(b.bindings.get(id)!));
    let label = ids.map(name).join('、') + (cleanup || transfers.length ? '' : ' · ' + title);
    if (cleanup && ids.length > 2) {
      const regions = [...new Set(ids.map(id => roles[b.bindings.get(id)!.role]))];
      label = (regions.length > 3 ? regions.slice(0, 3).join('、') + '等' : regions.join('、')) +
        ' · ' + ids.length + ' 层';
    }
    if (added.length === 1 && ids.length === 1) {
      const id = added[0],
        binding = b.bindings.get(id)!;
      if (binding.grip)
        label =
          name(id) +
          ' · ' +
          (binding.role === 'stationary' ? '支撑' : '握持') +
          bindingLabel(binding, 'grip', name);
      else if (binding.follow) label = name(id) + ' · 跟随' + name(binding.follow);
      else if (b.additions.get(id)?.scenePiece) label = name(id) + ' · 静物';
      else if (backdrop) label = name(id);
    }
    if (
      take({
        id: 'art.' + ids.join('.'),
        ...(cleanup === 'edge' && { edgeIds: ids }),
        ...(transfers.length > 0 && { rebind: true as const }),
        label,
        before: '修改前',
        current: changed ? '已有其他修改' : '保持原样',
        proposed: transfers.length || cleanup ? title : added.length ? '增加 ' + added.length + ' 层' : '采用' + title,
        conflict: changed,
        ...(blocked && { blocked }),
      })
    )
      for (const op of ops) chosen.add(op);
  }
  // Replay the chosen drawing operations once, preserving their dependency
  // order. Take existing-layer settings from the author's merged controls.
  for (const op of operations(changes)) {
    if (!chosen.has(op)) continue;
    if (op.kind === 'redraw' && a.bindings.has(op.layer)) {
      edits.push({ ...op, settings: bindings.get(op.layer) ?? c.bindings.get(op.layer)! });
    } else edits.push(op);
  }
  for (const [layer, settings] of bindings) edits.push({ kind: 'bind', layer, settings });
  return { choices, edits };
}

export function propose(base: Active, proposed: Active, current: Active) {
  const { choices } = plan(base, proposed, current, new Set());
  return { choices };
}

export async function applyChoices(
  base: Active,
  proposed: Active,
  current: Active,
  selected: readonly string[],
): Promise<Active> {
  const { edits } = plan(base, proposed, current, new Set(selected));
  if (!edits.length) return current;
  const result = await revise(current, edits);
  // An independently unchecked stacking change can leave the old anchor
  // above a character layer, even with no concurrent edit by the author.
  for (const op of edits)
    if (
      op.kind === 'redraw' &&
      op.insert &&
      op.layer !== result.figure.structure.order[0] &&
      addedBackdrop(result, op.layer)
    )
      throw new Error('这组修改会让背景挡住角色，请一并核对画序。');
  const issue = result.figure.issues.find((issue) => !current.figure.issues.includes(issue));
  if (issue) throw new Error(issue);
  for (const [id, count] of result.figure.missedMasks) {
    if (count > (current.figure.missedMasks.get(id) ?? 0))
      throw new Error('调色未命中原选区，请检查轮廓和取色。');
  }
  pack(result);
  return result;
}
