import type { NimiAppScope } from '@nimiplatform/app-shell';
import { Archive } from './storage';
import { ProjectShelf } from './rig/shelf';
import { artworkPreview, coverLimit, preview } from './library-cover';
import type { Motion } from './project';

type Assets = NimiAppScope['client']['storage']['assets'];
type Entry = {
  path: string;
  kind: 'motion' | 'rig';
  name: string;
  updated: string;
  revision?: number;
  detail: string;
  motion?: Motion;
  cover?: () => Promise<string>;
  key?: string;
};

// Only request the small embedded portrait or static original visible in the library.
// Full, verified project reads stay with each editor on open.
async function slice(assets: Assets, relativePath: string, sha: string, offset: number, length: number) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length <= 0 || length > coverLimit)
    throw Error('无缩略图');
  const { asset, body, range } = await assets.read({ relativePath, offset, length });
  if (
    asset.relativePath !== relativePath ||
    asset.sha256 !== sha ||
    range.offset !== offset ||
    range.length !== length
  )
    throw Error('原稿已改变');
  const bytes = new Uint8Array(length);
  let at = 0;
  for await (const part of body) {
    bytes.set(part, at);
    at += part.length;
  }
  if (at !== length) throw Error('缩略图不完整');
  return bytes;
}

async function portrait(assets: Assets, hash: string) {
  const read = (start: number, size: number) =>
    slice(assets, 'motion/models/' + hash + '.vrm', 'sha256:' + hash, start, size);
  const head = new DataView((await read(0, 20)).buffer);
  const length = head.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(await read(20, length)));
  const image = json.images?.[json.extensions.VRMC_vrm.meta.thumbnailImage];
  if (!image || !['image/png', 'image/jpeg'].includes(image.mimeType)) throw Error('无角色缩略图');
  const view = json.bufferViews[image.bufferView];
  return new Blob([await read(28 + length + (view.byteOffset ?? 0), view.byteLength)], {
    type: image.mimeType,
  });
}

export function projectTitle(name: string) {
  return name.replace(/^AI-[a-f0-9]{8}\.svg$/, '分层原画').replace(/\.(?:psd|svg|vrm)$/i, '') || name;
}

export function distinguish(entries: Entry[]) {
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    const key = entry.kind + ' ' + entry.name;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const versions = new Set(group.map((e) => e.revision));
    if (versions.size === group.length) {
      for (const e of group) e.detail += ' · 版本 ' + e.revision;
    } else {
      group
        .slice()
        .sort((a, b) => a.path.localeCompare(b.path))
        .forEach((e, i) => {
          e.name += ' · ' + (i + 1);
        });
    }
  }
}
function text(tag: string, value: string) {
  const el = document.createElement(tag);
  el.textContent = value;
  return el;
}

export function library(open: (kind: Entry['kind'], path: string) => void) {
  let shelf = new ProjectShelf();
  const covers = new Map<string, Promise<string>>();
  const recent = document.getElementById('recent')!;
  const empty = document.getElementById('noProjects')!;
  const search = document.getElementById('search') as HTMLInputElement;
  const kinds = Array.from(document.querySelectorAll<HTMLButtonElement>('#library [data-kind]'));
  let filter = '',
    round = 0,
    connected = false;
  let activeScope: NimiAppScope | null = null;
  function emptyMessage() {
    if (search.value || filter) return '没有匹配的工程';
    return connected
      ? '保存在本机的工程会显示在这里'
      : '打开本地文件或示例角色即可开始编辑和导出。连接 Nimi 后显示本机工程。';
  }
  function show() {
    let count = 0;
    for (const b of recent.querySelectorAll('button')) {
      const match =
        (!filter || b.dataset.kind === filter) &&
        b.title.toLowerCase().includes(search.value.trim().toLowerCase());
      b.hidden = !match;
      if (match) count++;
    }
    empty.hidden = count > 0;
    empty.textContent = emptyMessage();
  }
  search.oninput = show;
  for (const b of kinds)
    b.onclick = () => {
      filter = b.dataset.kind!;
      for (const k of kinds) k.setAttribute('aria-pressed', String(k === b));
      show();
    };
  const rows = new WeakMap<Element, Entry>();
  const visible = new IntersectionObserver(async (items) => {
    const scope = activeScope;
    for (const item of items) {
      if (!item.isIntersecting || !item.target.isConnected) continue;
      visible.unobserve(item.target);
      const entry = rows.get(item.target);
      if (!entry?.cover || !entry.key || !scope || scope.signal.aborted) continue;
      const cover = covers.get(entry.key) ?? entry.cover();
      covers.set(entry.key, cover);
      await cover
        .then((url) => {
          if (!item.target.isConnected || activeScope !== scope || scope.signal.aborted) return;
          const image = new Image();
          image.src = url;
          image.alt = '';
          item.target.prepend(image);
        })
        .catch(() => {
          /* An optional cover never determines whether a project opens. */
        });
    }
  });
  function tile(entry: Entry) {
    const { name, updated, motion, detail, kind, path } = entry;
    const button = document.createElement('button');
    button.dataset.kind = kind;
    button.title = name;
    button.disabled = !entry.revision;
    button.onclick = () => open(kind, path);
    const cover = text('span', '');
    cover.className = 'cover';
    cover.append(text('b', kind === 'rig' ? '原画' : '动作'));
    const fallback = text('em', kind === 'rig' ? 'PSD / SVG' : 'VRM');
    cover.append(fallback);
    if (motion) {
      const track = text('span', '');
      track.className = 'miniTrack';
      for (const b of motion.blinks) {
        const mark = document.createElement('i');
        mark.style.left = (100 * b.start) / motion.duration + '%';
        mark.style.width = (100 * (b.open + b.hold + b.close)) / motion.duration + '%';
        track.append(mark);
      }
      cover.append(track);
    }
    const date = new Date(updated).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    button.append(cover, text('strong', name), text('small', detail), text('time', date));
    if (entry.cover) {
      rows.set(cover, entry);
      visible.observe(cover);
    }
    return button;
  }
  function clearPrivate() {
    round++;
    connected = false;
    activeScope = null;
    visible.disconnect();
    covers.clear();
    shelf = new ProjectShelf();
    recent.replaceChildren();
    show();
  }
  function showEmpty(isConnected: boolean) {
    connected = isConnected;
    if (!recent.childElementCount) show();
  }
  async function refresh(scope: NimiAppScope | null) {
    if (!scope || scope.signal.aborted) {
      showEmpty(false);
      return;
    }
    const request = ++round;
    connected = true;
    activeScope = scope;
    const assets = scope.client.storage.assets;
    const archive = new Archive(assets);
    if (!recent.childElementCount) {
      empty.hidden = false;
      empty.textContent = '正在读取本机工程…';
    }
    const [docs, illustrations] = await Promise.all([archive.list(), shelf.list(assets, scope.signal)]);
    const entries: Entry[] = [];
    for (const a of docs) {
      if (request !== round || activeScope !== scope || scope.signal.aborted) return;
      const base = { path: a.relativePath, kind: 'motion' as const, updated: a.updatedAt };
      try {
        const { project: p } = await archive.open(a.relativePath);
        const m = p.current.motion;
        entries.push({
          ...base,
          name: projectTitle(p.name),
          revision: p.revision,
          motion: m,
          key: p.bodySha256,
          cover: () => portrait(assets, p.bodySha256).then(preview),
          detail: [
            m.duration / 1000 + ' 秒',
            m.blinks.length + ' 次眨眼',
            m.lean + '° 前倾',
            p.candidates.length ? p.candidates.length + ' 个建议' : '',
          ]
            .filter(Boolean)
            .join(' · '),
        });
      } catch {
        entries.push({ ...base, name: '工程无法读取', detail: '请检查动作存档' });
      }
    }
    for (const item of illustrations) {
      const entry: Entry = {
        path: item.relativePath,
        kind: 'rig',
        updated: item.updatedAt,
        name: item.heading ? projectTitle(item.heading.name) : '无法读取原画',
        revision: item.heading?.revision,
        detail: item.heading ? '分层与动作' : '请检查原画存档',
      };
      if (item.heading) {
        const {
          sizeBytes,
          sha256,
          heading: { sourceOffset },
        } = item;
        entry.key = sha256;
        entry.cover = () =>
          artworkPreview(sizeBytes - sourceOffset, (offset, length) => {
            scope.signal.throwIfAborted();
            return slice(assets, item.relativePath, sha256, sourceOffset + offset, length);
          });
      }
      entries.push(entry);
    }
    if (request !== round || activeScope !== scope || scope.signal.aborted) return;
    entries.sort((a, b) => b.updated.localeCompare(a.updated));
    distinguish(entries);
    const keys = new Set(entries.map((e) => e.key));
    for (const key of covers.keys()) if (!keys.has(key)) covers.delete(key);
    visible.disconnect();
    recent.replaceChildren(...entries.map(tile));
    show();
  }
  show();
  return { refresh, clearPrivate, showEmpty };
}
