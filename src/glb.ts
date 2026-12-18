import { z } from 'zod';
import { Matrix4, Quaternion, Vector3 } from 'three';

const index = z.int().nonnegative();
const vector = z.tuple([z.number(), z.number(), z.number()]);
const node = z.object({
  children: z.array(index).optional(),
  translation: vector.optional(),
  scale: vector.optional(),
  rotation: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  matrix: z.array(z.number()).length(16).optional(),
});
const range = z.object({ inputMaxValue: z.number().positive(), outputScale: z.number().positive() });
const meta = z.object({
  name: z.string().min(1),
  authors: z.array(z.string().min(1)).min(1),
  licenseUrl: z.string(),
  avatarPermission: z.string().optional(),
  allowRedistribution: z.boolean().optional(),
  creditNotation: z.string().optional(),
});
const extension = z.object({
  specVersion: z.literal('1.0'),
  meta,
  humanoid: z.object({ humanBones: z.record(z.string(), z.object({ node: index })) }),
  lookAt: z
    .object({
      type: z.enum(['bone', 'expression']),
      rangeMapVerticalDown: range.optional(),
      rangeMapVerticalUp: range.optional(),
    })
    .optional(),
  expressions: z
    .object({
      preset: z
        .record(
          z.string(),
          z.object({
            morphTargetBinds: z.array(z.object({ node: index, index, weight: z.number() })).optional(),
            isBinary: z.boolean().optional(),
            overrideBlink: z.string().optional(),
            overrideMouth: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});
const envelope = z.object({
  asset: z.object({ version: z.literal('2.0') }),
  buffers: z.array(z.object({ byteLength: index.positive(), uri: z.never().optional() })).length(1),
  images: z.array(z.object({ bufferView: index, uri: z.never().optional() })).optional(),
  nodes: z.array(node).nonempty(),
  extensionsUsed: z.array(z.string()),
});
const vrm = envelope.extend({
  extensions: z.object({ VRMC_vrm: extension }),
  meshes: z
    .array(z.object({ primitives: z.array(z.object({ attributes: z.object({ POSITION: index }) })).min(1) }))
    .min(1),
});
const required = [
  'hips',
  'spine',
  'head',
  ...['left', 'right'].flatMap((side) =>
    ['UpperLeg', 'LowerLeg', 'Foot', 'UpperArm', 'LowerArm', 'Hand'].map((part) => side + part),
  ),
];

export function parseGLB(bytes: Uint8Array) {
  if (bytes.length < 32 || bytes.length > 64 * 1024 * 1024) throw new Error('二进制文件长度无效，上限为 64 MiB。');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u = (offset: number) => view.getUint32(offset, true);
  const offset = 20 + u(12);
  if (
    u(0) !== 0x46546c67 ||
    u(4) !== 2 ||
    u(8) !== bytes.length ||
    u(16) !== 0x4e4f534a ||
    offset % 4 ||
    offset + 8 > bytes.length ||
    u(offset + 4) !== 0x004e4942 ||
    u(offset) % 4 ||
    offset + 8 + u(offset) !== bytes.length
  )
    throw new Error('需要完整的 GLB 2.0 文件。');
  const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(20, offset)));
  const doc = envelope.parse(json);
  if (doc.buffers[0].byteLength > u(offset) || u(offset) - doc.buffers[0].byteLength > 3)
    throw new Error('内嵌数据长度与声明不符。');
  return json;
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('');
}

export function inspectBody(bytes: Uint8Array) {
  const source = parseGLB(bytes);
  if (z.object({ extensions: z.object({ VRM: z.object({}) }) }).safeParse(source).success)
    throw new Error('检测到 VRM 0.x。请在原工具导出 VRM 1.0 后再创作动作。');
  const {
    nodes,
    extensionsUsed,
    extensions: { VRMC_vrm: ext },
  } = vrm.parse(source);
  if (!extensionsUsed.includes('VRMC_vrm')) throw new Error('缺失 VRM 1.0 扩展。');
  const boneMap = ext.humanoid.humanBones;
  const byNode = new Map<number, string>();
  for (const [name, { node }] of Object.entries(boneMap)) {
    if (!nodes[node] || byNode.has(node)) throw new Error('骨骼映射无效或重复。');
    byNode.set(node, name);
  }
  for (const k of required) if (!boneMap[k]) throw new Error('VRM 1.0 缺少必需的骨骼 ' + k);
  const parents = new Map<number, number>();
  nodes.forEach((n, i) =>
    n.children?.forEach((c) => {
      if (!nodes[c] || parents.has(c)) throw new Error('节点缺失或存在多个父节点。');
      parents.set(c, i);
    }),
  );
  const visited = new Set<number>();
  const world = new Map<number, Matrix4>();
  function transform(i: number, depth = 0): Matrix4 {
    if (world.has(i)) return world.get(i)!;
    if (visited.has(i) || depth > 512) throw new Error('模型层级循环或过深。');
    visited.add(i);
    const n = nodes[i];
    const local = n.matrix
      ? new Matrix4().fromArray(n.matrix)
      : new Matrix4().compose(
          new Vector3(...(n.translation ?? [0, 0, 0])),
          new Quaternion(...(n.rotation ?? [0, 0, 0, 1])),
          new Vector3(...(n.scale ?? [1, 1, 1])),
        );
    const parent = parents.get(i);
    if (parent !== undefined) local.premultiply(transform(parent, depth + 1));
    world.set(i, local);
    return local;
  }
  nodes.forEach((_, i) => transform(i));
  const bones = Object.entries(boneMap).map(([name, { node }]) => {
    let parent = parents.get(node);
    while (parent !== undefined && !byNode.has(parent)) parent = parents.get(parent);
    return {
      name,
      parent: parent === undefined ? undefined : byNode.get(parent),
      position: new Vector3().setFromMatrixPosition(transform(node)),
    };
  });
  if (bones.some((b) => (b.name === 'hips' ? b.parent : !b.parent))) throw new Error('人形骨架必须从 hips 开始。');
  function requireAncestor(child: string, ancestor: string) {
    let cursor = bones.find((b) => b.name === child);
    if (!cursor) return;
    while (cursor?.parent && cursor.parent !== ancestor) {
      const parent: string = cursor.parent;
      cursor = bones.find((b) => b.name === parent);
    }
    if (cursor?.parent !== ancestor) throw new Error(child + ' 的层级应位于 ' + ancestor + ' 下方。');
  }
  requireAncestor('head', 'spine');
  for (const side of ['left', 'right']) {
    requireAncestor(side + 'Eye', 'head');
    requireAncestor(side + 'Hand', side + 'LowerArm');
    requireAncestor(side + 'LowerArm', side + 'UpperArm');
    requireAncestor(side + 'Foot', side + 'LowerLeg');
    requireAncestor(side + 'LowerLeg', side + 'UpperLeg');
  }
  const at = (k: string) => bones.find((b) => b.name === k)!.position;
  const preset = ext.expressions?.preset;
  const bound = (k: string) => !!preset?.[k]?.morphTargetBinds?.some((b) => b.weight > 0);
  const eye = boneMap.leftEye && boneMap.rightEye ? at('leftEye').clone().lerp(at('rightEye'), 0.5) : null;
  const limitations: string[] = [];
  if (!bound('blink')) limitations.push('未找到眨眼形变。');
  if (!eye || ext.lookAt?.type !== 'bone') limitations.push('未找到可用于注视补偿的双眼骨与骨骼 LookAt。');
  const warnings: string[] = [];
  if (!bound('happy') || !bound('aa')) warnings.push('模型缺少笑容或讲话形变。');
  if ([preset?.happy?.overrideBlink, preset?.happy?.overrideMouth].some((o) => o === 'blend' || o === 'block'))
    warnings.push('该模型的笑容会削弱眨眼或口型。');
  return {
    bones,
    meta: ext.meta,
    eye,
    spine: at('spine'),
    head: at('head'),
    lookAt: ext.lookAt,
    limitations,
    warnings,
    preset,
  };
}
export type Body = ReturnType<typeof inspectBody>;
