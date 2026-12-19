import { canvas, pixels, tint } from './artwork';
import { lensPaint } from './iris-motion';
import { gazeTravel, neutral } from './rig';
import { Stage, type Figure } from './stage';

type Eye = Figure['parts'][number];
export type IrisReview = {
  id: string;
  side: 'viewerLeft' | 'viewerRight';
  layerOnly: boolean;
  appearanceChanged: boolean;
  gazeChanged: boolean;
  shadeChanged: boolean;
  glintAdded: boolean;
};

function eyeOf(figure: Figure, id: string) {
  return figure.parts.find((p) => p.layer.id === id && p.lens?.some((q) => q.joint.role === 'iris'));
}

const irisOf = (eye: Eye) => eye.lens!.find((p) => p.joint.role === 'iris')!;

function sclera(figure: Figure, eye: Eye) {
  const { layer } = eye;
  const stains = figure.structure.stains.filter((s) => s.layers.includes(layer.id));
  if (!stains.length) return layer.texture;
  const image = pixels(layer.texture);
  for (const stain of stains) tint(image.data, image.width, image.height, layer, figure.page, stain);
  const paint = canvas(image.width, image.height);
  paint.getContext('2d')!.putImageData(image, 0, 0);
  return paint;
}

function unshaded(eye: Eye, figure: Figure) {
  const children = eye.lens!.map((child) => ({ ...child, map: child.layer.texture }));
  const inferred = figure.structure.redraws.get(eye.layer.id)?.fromSelection;
  return pixels(lensPaint(eye.layer, eye.layer.texture, children, !!eye.joint.pupil, inferred)).data;
}

// A different editable mask can have exactly the same composite and motion.
// The existing projection uses the available width on the eye, not the box centre.
export function reviewIrises(current: Figure, proposed: Figure): IrisReview[] {
  const result: IrisReview[] = [];
  for (const eye of proposed.parts) {
    const id = eye.layer.id;
    if (!eye.lens) continue;
    const before = eyeOf(current, id);
    if (!before) continue;
    const layers = [eye, ...eye.lens].map((p) => p.layer.id);
    const changed = layers.some((key) => {
      const prev = current.structure.redraws.get(key);
      const next = proposed.structure.redraws.get(key);
      return (
        next?.fromSelection &&
        (!prev || next.digest !== prev.digest || next.bounds.some((n, i) => n !== prev.bounds[i]))
      );
    });
    if (!changed) continue;
    const a = pixels(before.map).data;
    const b = pixels(eye.map).data;
    const resized = before.map.width !== eye.map.width || before.map.height !== eye.map.height;
    const appearanceChanged = resized || a.some((value, i) => value !== b[i]);
    let shadeChanged = false;
    if (
      appearanceChanged &&
      current.structure.stains.some((s) => s.layers.some((key) => layers.includes(key)))
    ) {
      const prior = unshaded(before, current);
      const fresh = unshaded(eye, proposed);
      shadeChanged = resized || prior.some((value, i) => a[i] - value !== b[i] - fresh[i]);
    }
    const prev = before.joint.pupil?.travel, next = eye.joint.pupil?.travel;
    const prevY = before.joint.verticalReach, nextY = eye.joint.verticalReach;
    const gazeChanged =
      gazeTravel(before.joint) !== gazeTravel(eye.joint) ||
      prevY?.length !== nextY?.length ||
      !!prevY?.some((v, i) => v !== nextY?.[i]) ||
      prev?.length !== next?.length ||
      !!prev?.some((v, i) => v !== next?.[i]);
    const glint = (e: Eye) => e.lens!.some((p) => p.joint.role === 'light');
    result.push({
      id,
      side: eye.joint.dir > 0 ? 'viewerRight' : 'viewerLeft',
      layerOnly: !appearanceChanged && !gazeChanged,
      appearanceChanged,
      gazeChanged,
      shadeChanged,
      glintAdded: !glint(before) && glint(eye),
    });
  }
  return result;
}

// The slider keeps both versions loaded instead of uploading every layer
// again on every input. A single comparison sheet reuses just one Stage.
export function irisPreview(board: HTMLCanvasElement, labels: [string, string] = ['当前', '校准后']) {
  const ctx = board.getContext('2d')!;
  const views: { surface: HTMLCanvasElement; stage: Stage; loaded?: Figure }[] = [];
  function draw(current: Figure, proposed: Figure | undefined, ids: string[], gaze?: number, white = false) {
    if (!ids.length || ids.length > 2) throw new Error('请选中需要对照的眼睛。');
    const gazes = gaze === undefined ? [-1, 1] : [gaze];
    const cell = gaze === undefined ? 296 : 432;
    const height = gaze === undefined ? 208 : 304;
    const header = gaze === undefined ? 30 : 48;
    const versions = proposed ? [current, proposed] : [current];
    board.width = cell * (gazes.length + 1);
    board.height = ids.length * versions.length * height;
    ctx.fillStyle = '#272a31';
    ctx.fillRect(0, 0, board.width, board.height);
    ctx.fillStyle = '#f6f5f1';
    ctx.font = (gaze === undefined ? 15 : 24) + 'px system-ui';
    ctx.textAlign = 'center';
    for (const [row, figure] of versions.entries()) {
      const index = gaze === undefined ? 0 : row;
      if (!views[index]) {
        const surface = canvas(1, 1);
        views.push({ surface, stage: new Stage(surface) });
      }
      const viewport = views[index];
      const { stage, surface } = viewport;
      if (viewport.loaded !== figure) {
        // Match the crop to the comparison panel, including tall portraits.
        const { w, h } = figure.page;
        stage.load(figure, Math.ceil(2 * cell * Math.max(w / h, h / w)));
        viewport.loaded = figure;
      }
      for (const [i, id] of ids.entries()) {
        const eye = eyeOf(figure, id);
        const prior = eyeOf(current, id);
        if (!eye || !prior) throw new Error('找不到对应的眼睛。');
        const { x, y, w, h } = prior.layer;
        const top = (i * versions.length + row) * height;
        const label = labels[row];
        const side = ids.length === 2 ? (eye.joint.dir > 0 ? '画面右眼 · ' : '画面左眼 · ') : '';
        const title = (text: string, col: number) =>
          ctx.fillText(text, (col + 0.5) * cell, top + header * 0.72);
        title(side + label + (white ? '眼白' : '虹膜'), 0);
        const cx = cell / 2,
          cy = top + (height + header) / 2;
        // The two isolated layers share the same scale and origin. An eye
        // corner mistaken for a pupil stays visibly off to one side.
        const part = white ? eye : irisOf(eye);
        const bounds = versions.map((v) => {
          const q = eyeOf(v, id)!;
          return (white ? q : irisOf(q)).layer;
        });
        const left = Math.min(...bounds.map((q) => q.x)),
          upper = Math.min(...bounds.map((q) => q.y));
        const width = Math.max(...bounds.map((q) => q.x + q.w)) - left;
        const extent = Math.max(...bounds.map((q) => q.y + q.h)) - upper;
        const zoom = Math.min((cell - 32) / width, (height - header - 32) / extent);
        const p = part.layer;
        ctx.drawImage(
          white ? sclera(figure, eye) : part.map,
          cx + (p.x - left - width / 2) * zoom,
          cy + (p.y - upper - extent / 2) * zoom,
          p.w * zoom,
          p.h * zoom,
        );
        const scale = Math.min((cell - 12) / (1.5 * w), (height - header - 8) / (1.8 * h));
        stage.focus({ x, y: y - h / 4, w, h: h * 1.5 });
        const { view } = stage;
        const rx = surface.width / (view.span * figure.page.w);
        const ry = surface.height / (view.span * figure.page.h);
        for (const [k, value] of gazes.entries()) {
          const { centerGaze, gazeY } = figure.structure.motion;
          stage.draw({ ...neutral, gaze: value, centerGaze, gazeY });
          if (surface.getContext('webgl2')?.isContextLost()) throw new Error('画面中断，请重新核对眼神。');
          title(label + (gaze === undefined ? (value < 0 ? ' · 向左看' : ' · 向右看') : '眼神'), k + 1);
          ctx.drawImage(
            surface,
            (x - w / 4 - view.x * figure.page.w) * rx,
            (y - h * 0.4 - view.y * figure.page.h) * ry,
            w * 1.5 * rx,
            h * 1.8 * ry,
            (k + 1) * cell + cx - 0.75 * w * scale,
            cy - 0.9 * h * scale,
            w * 1.5 * scale,
            h * 1.8 * scale,
          );
        }
      }
    }
  }
  return { draw, dispose: () => views.forEach((v) => v.stage.dispose()) };
}

export function irisComparison(current: Figure, proposed: Figure, ids: string[], labels?: [string, string]) {
  const board = canvas(1, 1);
  const preview = irisPreview(board, labels);
  try {
    preview.draw(current, proposed, ids);
    return board;
  } finally {
    preview.dispose();
  }
}
