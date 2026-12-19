import { z } from 'zod';
import { parseGLB } from './glb';
import { numericFields, type Blink } from './project';

const index = z.int().nonnegative();
const raw = z.object({
  asset: z.object({ extras: z.object({ bodySha256: z.hash('sha256').optional() }).optional() }),
  extensions: z.object({
    VRMC_vrm_animation: z.object({
      specVersion: z.literal('1.0'),
      expressions: z.object({ preset: z.object({ blink: z.object({ node: index }) }) }),
    }),
  }),
  animations: z
    .array(
      z.object({
        samplers: z.array(z.object({ input: index, output: index, interpolation: z.string().optional() })),
        channels: z.array(z.object({ sampler: index, target: z.object({ path: z.string(), node: index }) })),
      }),
    )
    .length(1),
  buffers: z.array(z.object({ byteLength: index })),
  bufferViews: z.array(
    z.object({
      buffer: z.literal(0),
      byteOffset: index.default(0),
      byteLength: index,
      byteStride: index.optional(),
    }),
  ),
  accessors: z.array(
    z.object({
      componentType: index,
      type: z.string(),
      bufferView: index.optional(),
      count: index,
      byteOffset: index.default(0),
      sparse: z.unknown().optional(),
      normalized: z.boolean().optional(),
    }),
  ),
  nodes: z.array(z.object({})),
});

// Import the blink track only. Keep the target project's pose, gaze and timing.
export function importBlinks(bytes: Uint8Array, bodySha256: string): Blink[] {
  const doc = raw.parse(parseGLB(bytes));
  const [clip] = doc.animations;
  const { node } = doc.extensions.VRMC_vrm_animation.expressions.preset.blink;
  const channels = clip.channels.filter((c) => c.target.node === node);
  if (!doc.nodes[node] || channels.length !== 1 || channels[0].target.path !== 'translation')
    throw new Error('找不到单独的眨眼轨道。');
  const sampler = clip.samplers[channels[0].sampler];
  if (!sampler || (sampler.interpolation !== undefined && sampler.interpolation !== 'LINEAR'))
    throw new Error('眨眼导入仅支持 LINEAR 插值。请先在原工具转换并核对停顿。');
  if (doc.asset.extras?.bodySha256 && doc.asset.extras.bodySha256 !== bodySha256)
    throw new Error('动作与当前模型不匹配。');
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = 28 + data.getUint32(12, true);
  function values(id: number, dimensions: 1 | 3) {
    const accessor = doc.accessors[id];
    if (
      !accessor ||
      accessor.componentType !== 5126 ||
      accessor.type !== (dimensions === 1 ? 'SCALAR' : 'VEC3') ||
      accessor.normalized ||
      accessor.sparse !== undefined ||
      accessor.bufferView === undefined ||
      accessor.count > 4096
    )
      throw new Error('眨眼轨道需使用浮点关键帧。');
    const view = doc.bufferViews[accessor.bufferView];
    if (!view || view.byteOffset + view.byteLength > doc.buffers[0].byteLength)
      throw new Error('眨眼缓冲区不完整。');
    const stride = view.byteStride ?? 4 * dimensions;
    const end = accessor.byteOffset + (accessor.count - 1) * stride + 4 * dimensions;
    if (stride < 4 * dimensions || stride % 4 || end > view.byteLength) throw new Error('眨眼关键帧越界。');
    return Array.from({ length: accessor.count }, (_, i) =>
      data.getFloat32(base + view.byteOffset + accessor.byteOffset + i * stride, true),
    );
  }
  const time = values(sampler.input, 1).map((t) => Math.round(t * 1000));
  const weight = values(sampler.output, 3);
  const minimum = Math.fround(numericFields.blink.weight.minValue!);
  if (
    weight.length !== time.length ||
    time.some((v, i) => !Number.isFinite(v) || v < 0 || (i > 0 && v <= time[i - 1])) ||
    weight.some((v) => !Number.isFinite(v) || (v !== 0 && v < minimum) || v > 1)
  )
    throw new Error('眨眼时间或权重无效。');
  const result: Blink[] = [];
  for (let i = 0; i < weight.length; ) {
    if (weight[i] === 0) {
      i++;
      continue;
    }
    if (i === 0 || weight[i + 1] !== weight[i] || weight[i + 2] !== 0)
      throw new Error('眨眼需要独立的闭眼、停顿和睁眼阶段。复杂曲线请先在原工具整理。');
    // The editor's 0.01 minimum is just below the boundary in float32.
    // Recover an editor step only if it preserves the exact VRMA sample.
    const step = Math.round(weight[i] * 100) / 100;
    result.push({
      id: crypto.randomUUID(),
      start: time[i - 1],
      close: time[i] - time[i - 1],
      hold: time[i + 1] - time[i],
      open: time[i + 2] - time[i + 1],
      weight: Math.fround(step) === weight[i] ? step : weight[i],
    });
    i += 3;
  }
  if (!result.length) throw new Error('没有可编辑的眨眼。');
  return result;
}
