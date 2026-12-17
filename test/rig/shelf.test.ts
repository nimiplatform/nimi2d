import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NimiAppScope } from '@nimiplatform/app-shell';
import { sha256 } from '../../src/glb';
import { start, edit, pack, headingBytes, readHeading, type Basis } from '../../src/rig/document';
import { defaultMotion } from '../../src/rig/rig';
import { ProjectShelf, projects, selectedProject } from '../../src/rig/shelf';
import { generationMode } from '../../src/rig/illustrate';

const basis: Basis = {
  motion: defaultMotion,
  layers: ['p0', 'p1'].map((id) => ({
    id,
    name: id,
    bounds: [0, 0, 8, 8],
    binding: { role: 'arm' },
    mesh: { rest: [0, 0, 8, 0, 8, 8], uv: [0, 0, 1, 0, 1, 1], triangles: [0, 1, 2] },
  })),
};
const signal = new AbortController().signal;
async function archives() {
  const files = new Map<string, { sha256: string; bytes: Uint8Array<ArrayBuffer> }>();
  const reads: string[] = [];
  let stale = '';
  const save = async (key: string, bytes: Uint8Array<ArrayBuffer>) =>
    files.set(key, { bytes, sha256: 'sha256:' + (await sha256(bytes)) });
  const info = (relativePath: string) => {
    const f = files.get(relativePath)!;
    return { relativePath, sha256: f.sha256, sizeBytes: f.bytes.length, updatedAt: '2026-12-18T01:45:00Z' };
  };
  const assets = {
    async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
      assert.equal(prefix, projects);
      const i = Number(cursor || 0);
      return {
        assets: [info(Array.from(files.keys())[i])],
        nextCursor: i + 1 < files.size ? String(i + 1) : '',
      };
    },
    async read({ relativePath, offset, length }: { relativePath: string; offset: number; length: number }) {
      assert.equal(offset, 0);
      assert.ok(length <= headingBytes);
      reads.push(relativePath);
      const bytes = files.get(relativePath)!.bytes;
      return {
        asset: info(stale || relativePath),
        range: { offset, length, totalSize: bytes.length },
        body: (async function* () {
          for (let i = 0; i < length; i += 7) yield bytes.slice(i, Math.min(length, i + 7));
        })(),
      };
    },
  } as unknown as NimiAppScope['client']['storage']['assets'];
  return {
    assets,
    save,
    reads,
    replaceDuringRead: (id: string) => {
      stale = id;
    },
  };
}

test('archive headings survive escaped and maximum-length titles with bounded reads', async () => {
  for (const name of ['左袖,"past":[🎨\n试验', '\u0000'.repeat(256), '主角'.repeat(128)]) {
    const w = await start(new Uint8Array(2 ** 20), name, 'psd');
    const bytes = pack({ ...w, basis });
    assert.deepEqual(readHeading(bytes.subarray(0, headingBytes), bytes.length), {
      id: w.doc.id,
      name,
      revision: 1,
    });
  }
});

test('project list paginates, skips corrupted rows, uses stable selections and reads only changed digests', async () => {
  const { assets, save, reads, replaceDuringRead } = await archives();
  const a = await start(new Uint8Array(2 ** 20), '左袖', 'psd'),
    b = await start(new Uint8Array(2 ** 20), '左袖', 'psd');
  const first = projects + a.doc.id + '.nrig',
    second = projects + b.doc.id + '.nrig',
    damaged = projects + 'bad.nrig';
  await save(damaged, new Uint8Array(48));
  await save(first, pack({ ...a, basis }));
  await save(second, pack({ ...b, basis }));
  const shelf = new ProjectShelf();
  const rows = await shelf.list(assets, signal);
  assert.ok(rows[0].disabled);
  assert.equal(rows[1].label, '左袖 · r1 · ' + a.doc.id.slice(0, 6));
  assert.notEqual(rows[1].label, rows[2].label);
  assert.equal(selectedProject(rows, ''), first);
  assert.equal(selectedProject(rows, second), second);
  assert.equal(selectedProject(rows, second, first), first);
  assert.equal(selectedProject(rows, damaged), '');
  reads.length = 0;
  await shelf.list(assets, signal);
  assert.deepEqual(reads, [damaged]);
  const changed = edit(a.doc, { kind: 'motion', motion: defaultMotion });
  await save(first, pack({ ...a, basis, doc: changed }));
  replaceDuringRead(second);
  const stale = await shelf.list(assets, signal);
  assert.equal(stale[1].disabled, true);
  replaceDuringRead('');
  const updated = await shelf.list(assets, signal);
  assert.match(updated[1].label, /左袖 · r2/);
  assert.equal(selectedProject(updated, second), second);
});

test('completed draft feedback follows only its own project and cannot clear a running or reviewable request', () => {
  const a = { id: 'a', name: '甲' },
    b = { id: 'b', name: '乙' };
  assert.ok(generationMode().initial);
  assert.equal(generationMode(a, a.id).clearCompletion, false);
  assert.equal(generationMode(b, a.id).clearCompletion, true);
  assert.equal(generationMode(b).clearCompletion, false);
  assert.equal(generationMode(b).initial, false);
  assert.match(generationMode(b).notice, /乙.*候选/);
});
