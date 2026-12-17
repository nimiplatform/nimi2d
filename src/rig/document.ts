import { z } from 'zod';
import { sha256 } from '../glb';
import { encode } from '../storage';
import { editSchema, type Edit } from './rig';

const schema = z.strictObject({
  format: z.literal('studio-layers-1'),
  id: z.uuid(),
  name: z.string().min(1).max(256),
  kind: z.enum(['psd', 'svg']),
  revision: z.int().positive(),
  original: z.hash('sha256'),
  past: z.array(editSchema).max(2048),
  future: z.array(editSchema).max(2048),
  generated: z.boolean(),
});
export type Document = z.infer<typeof schema>;
export type Work = { doc: Document; bytes: Uint8Array<ArrayBuffer> };

export async function start(
  bytes: Uint8Array<ArrayBuffer>,
  name: string,
  kind: Document['kind'],
  generated = false,
): Promise<Work> {
  const doc = schema.parse({
    format: 'studio-layers-1',
    id: crypto.randomUUID(),
    name,
    kind,
    revision: 1,
    original: await sha256(bytes),
    past: [],
    future: [],
    generated,
  });
  return { doc, bytes };
}

export function edit(doc: Document, action: Edit | 'undo' | 'redo'): Document {
  const { past, future } = doc;
  const revision = doc.revision + 1;
  if (action === 'undo')
    return past.length ? { ...doc, revision, past: past.slice(0, -1), future: [past.at(-1)!, ...future] } : doc;
  if (action === 'redo')
    return future.length ? { ...doc, revision, past: [...past, future[0]], future: future.slice(1) } : doc;
  if (past.length >= 2048) throw new Error('已到达此工程的修订上限');
  return { ...doc, revision, past: [...past, editSchema.parse(action)], future: [] };
}

// A strictly sized JSON section followed by the immutable original. No
// archive member paths, external references or executable project content.
export function pack({ doc, bytes }: Work) {
  const meta = encode(doc);
  const packed = new Uint8Array(4 + meta.length + bytes.length);
  if (meta.length > 4 * 1024 * 1024 || packed.length > 64 * 1024 * 1024)
    throw new Error('工程超过存档大小限制');
  new DataView(packed.buffer).setUint32(0, meta.length);
  packed.set(meta, 4);
  packed.set(bytes, 4 + meta.length);
  return packed;
}
export async function unpack(packed: Uint8Array<ArrayBuffer>): Promise<Work> {
  const n = new DataView(packed.buffer, packed.byteOffset, packed.length).getUint32(0);
  if (n > 4 * 1024 * 1024 || 4 + n >= packed.length || packed.length > 64 * 1024 * 1024)
    throw new Error('工程不完整');
  const doc = schema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(packed.subarray(4, 4 + n))),
  );
  const bytes = packed.slice(4 + n);
  if (doc.original !== (await sha256(bytes))) throw new Error('工程原稿发生变化，不能应用旧绑定');
  return { doc, bytes };
}
