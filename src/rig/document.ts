import { z } from 'zod';
import { sha256 } from '../glb';
import { encode } from '../storage';
import { duration, editSchema, slot, motion, type Page, type Edit } from './rig';
import { idleDuration } from './idle';

// Idle is a separate loop. While it is on screen, keep the point the
// author will return to in the listening gesture as well.
export const playhead = z.strictObject({
  at: z.int().min(0).max(duration),
  idleAt: z.int().min(0).max(idleDuration).optional(),
});
export type Playhead = z.infer<typeof playhead>;

const meshSchema = z
  .strictObject({
    rest: z.array(z.number().min(-32768).max(32768)).min(6).max(2048),
    uv: z.array(z.number().min(0).max(1)).min(6).max(2048),
    triangles: z.array(z.int().nonnegative()).min(3).max(6144),
  })
  .refine(
    (m) =>
      m.rest.length === m.uv.length &&
      m.uv.length % 2 === 0 &&
      m.triangles.length % 3 === 0 &&
      m.triangles.every((i) => 2 * i < m.uv.length),
    { message: '网格索引无效' },
  );

const basis = z.strictObject({
  motion,
  layers: z
    .array(
      z
        .strictObject({
          id: z.string().regex(/^p[0-9]+$/),
          name: z.string().max(512),
          bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
          binding: slot,
          mesh: meshSchema,
          seam: z.array(z.number().min(0).max(1)).max(1024).optional(),
          eyelid: z.array(z.number().min(-0.5).max(0.5)).min(1).max(8192).optional(),
        })
        .refine(
          ({ seam, binding, mesh }) =>
            !seam || (binding.role === 'sleeve' && seam.length * 2 === mesh.rest.length),
          { message: '袖缝权重与绑定网格不符' },
        ),
    )
    .min(2)
    .max(128),
});
export type Basis = z.infer<typeof basis>;
export function matchBasis(page: Page, source: Basis) {
  if (source.layers.length !== page.layers.length) throw new Error('分层原稿数量与绑定不匹配');
  const bindings = new Map<string, Basis['layers'][number]['binding']>();
  for (const [i, entry] of source.layers.entries()) {
    const layer = page.layers[i];
    if (
      layer.id !== entry.id ||
      layer.name !== entry.name ||
      entry.bounds.some((v, k) => [layer.x, layer.y, layer.w, layer.h][k] !== v)
    )
      throw new Error('原稿与已保存的绑定错位，请核对 ' + entry.name);
    if (entry.eyelid && (entry.binding.role !== 'blink' || entry.eyelid.length !== layer.texture.width))
      throw new Error('闭眼曲线与原稿图层不符 · ' + entry.name);
    bindings.set(entry.id, entry.binding);
  }
  return { bindings, motion: source.motion };
}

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
  referenceReview: z.array(z.string().max(150)).max(4).optional(),
  view: z
    .strictObject({
      ...playhead.shape,
      focus: z.enum(['all', 'page', 'face', 'chest']),
      pane: z.enum(['animate', 'feedback', 'layer']),
      selection: z.array(z.string().regex(/^p\d+$/)).max(128),
      draft: z.strictObject({ id: z.uuid(), text: z.string().min(1).max(1600) }).optional(),
      skipped: z
        .strictObject({
          digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
          ids: z.array(z.string().max(256)).max(2048),
        })
        .optional(),
    })
    .optional(),
});
// These fields precede the edit history in the v1 metadata. Even a
// 256-character title made entirely of JSON escapes fits in this prefix.
const heading = schema.pick({
  format: true,
  id: true,
  name: true,
  kind: true,
  revision: true,
  original: true,
});
export const headingBytes = 2048;
export function readHeading(prefix: Uint8Array, size: number) {
  const length = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength).getUint32(0);
  if (length > 12 * 1024 * 1024 || length + 4 >= size || size > 64 * 1024 * 1024)
    throw new Error('工程不完整');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(prefix.subarray(4, 4 + length), {
    stream: true,
  });
  // The quote after a comma in a title is escaped by JSON.stringify.
  const end = text.indexOf(',"past":[');
  if (end < 0) throw new Error('工程标题不完整');
  const { id, name, revision } = heading.parse(JSON.parse(text.slice(0, end) + '}}').doc);
  return { id, name, revision };
}

export type Document = z.infer<typeof schema>;
export type FeedbackDraft = NonNullable<Document['view']>['draft'];

// A local note may be sent before the next project save. The receipt
// consumes the draft on disk, never text typed after that submission.
export function savedDraft(doc: Document, submitted?: ReadonlySet<string>) {
  const draft = doc.view?.draft;
  return draft && !submitted?.has(draft.id) ? draft : undefined;
}

export function reviewChanged(
  doc: Document,
  draft: FeedbackDraft,
  submitted?: ReadonlySet<string>,
  choices?: { digest: string; skipped: ReadonlySet<string> },
) {
  const saved = savedDraft(doc, submitted);
  if (draft?.id !== saved?.id || draft?.text !== saved?.text) return true;
  if (!choices) return false;
  const prior = doc.view?.skipped;
  const ids = prior?.digest === choices.digest ? prior.ids : [];
  return choices.skipped.size !== ids.length || ids.some((id) => !choices.skipped.has(id));
}
// Local project files may retain a verified PNG in Studio storage. Only
// immutable content and a production UUID can identify it, never a path.
const sourceLink = z.strictObject({
  original: z.hash('sha256'),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  production: z.uuid().optional(),
});
export type SourceLink = z.infer<typeof sourceLink>;
// A file brought in from outside may name an expected illustration. Its
// checksum can check a file the author chooses, never grant a local lookup.
const expectedSource = sourceLink.omit({ production: true });
export type Work = {
  doc: Document;
  bytes: Uint8Array<ArrayBuffer>;
  sourceLink?: SourceLink;
  expectedSource?: z.infer<typeof expectedSource>;
};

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
    return past.length
      ? { ...doc, revision, past: past.slice(0, -1), future: [past.at(-1)!, ...future] }
      : doc;
  if (action === 'redo')
    return future.length ? { ...doc, revision, past: [...past, future[0]], future: future.slice(1) } : doc;
  if (past.length >= 2048) throw new Error('已到达此工程的修订上限');
  return { ...doc, revision, past: [...past, editSchema.parse(action)], future: [] };
}

// A strictly sized JSON section followed by the immutable original. No
// archive member paths, external references or executable project content.
export function pack({ doc, bytes, basis, sourceLink, expectedSource }: Work & { basis: Basis }) {
  const { format, id, name, kind, revision, original, ...history } = doc;
  const meta = encode({
    doc: { format, id, name, kind, revision, original, ...history },
    basis,
    sourceLink,
    expectedSource,
  });
  const packed = new Uint8Array(4 + meta.length + bytes.length);
  if (meta.length > 12 * 1024 * 1024 || packed.length > 64 * 1024 * 1024)
    throw new Error('工程超过存档大小限制');
  new DataView(packed.buffer).setUint32(0, meta.length);
  packed.set(meta, 4);
  packed.set(bytes, 4 + meta.length);
  return packed;
}
export async function unpack(packed: Uint8Array<ArrayBuffer>): Promise<Work & { basis: Basis }> {
  const n = new DataView(packed.buffer, packed.byteOffset, packed.length).getUint32(0);
  if (n > 12 * 1024 * 1024 || 4 + n >= packed.length || packed.length > 64 * 1024 * 1024)
    throw new Error('工程不完整');
  const {
    doc,
    basis: saved,
    sourceLink: link,
    expectedSource: expected,
  } = z
    .strictObject({
      doc: schema,
      basis,
      sourceLink: sourceLink.optional(),
      expectedSource: expectedSource.optional(),
    })
    .parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(packed.subarray(4, 4 + n))));
  if (link && expected) throw new Error('工程中有两份参考图记录，请核对来源。');
  const bytes = packed.slice(4 + n);
  if (doc.original !== (await sha256(bytes))) throw new Error('工程原稿发生变化，不能应用旧绑定');
  return {
    doc, bytes, basis: saved,
    ...(link && { sourceLink: link }),
    ...(expected && { expectedSource: expected }),
  };
}

// Review choices and unsent words belong to one editor, never a production
// snapshot, a copy or an exported project. Preserve the visible frame.
export function withoutReview(doc: Document): Document {
  if (!doc.view) return doc;
  const { draft, skipped, ...view } = doc.view;
  return { ...doc, view };
}
function detached({ doc, bytes, basis }: Work & { basis: Basis }) {
  return { doc: withoutReview(doc), bytes, basis };
}
export function portable(work: Work & { basis: Basis }) {
  return pack(detached(work));
}
// @nimi-authority: rule.studio.artwork-reference
export async function importProject(bytes: Uint8Array<ArrayBuffer>) {
  const original = await unpack(bytes);
  const work = detached(original);
  const match = original.sourceLink ?? original.expectedSource;
  return {
    ...work,
    doc: { ...work.doc, id: crypto.randomUUID() },
    ...(match && { expectedSource: { original: match.original, digest: match.digest } }),
  };
}
