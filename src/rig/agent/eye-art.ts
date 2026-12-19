import { canvas, decodeCanvas, pixels } from '../artwork';
import { savedDrawing } from '../illustrate';
import type { Active } from '../project';
import { eyeGrid, type EyeStudy } from './eye-grid';
import { irisChoices } from './iris-choices';
import {
  checkOpening,
  eyeOpeningMask,
  faceDetail,
  faceOf,
  faceWindow,
  type ClosedEyeMarks,
  type Marks,
} from './portrait';
import type { Production } from './record';

const studySide = 1024;

// Use the same crop for both the submitted mask and the local extraction.
// A small face in a full-body drawing would have only a few eye pixels.
export function eyeFrame(face: { x: number; y: number; w: number; h: number }, w: number, h: number) {
  const side = Math.max(face.w, face.h);
  const offset = (start: number, length: number, limit: number) =>
    Math.max(0, Math.min(limit - side, start - Math.floor((side - length) / 2)));
  return { x: offset(face.x, face.w, w), y: offset(face.y, face.h, h), side };
}

function portraitFrame(work: Active, source: HTMLCanvasElement) {
  const { w, h } = work.page;
  const rect = faceWindow(faceOf(work), w, h);
  const x = Math.floor((rect.x * source.width) / w),
    y = Math.floor((rect.y * source.height) / h);
  return eyeFrame(
    {
      x,
      y,
      w: Math.ceil(((rect.x + rect.w) * source.width) / w) - x,
      h: Math.ceil(((rect.y + rect.h) * source.height) / h) - y,
    },
    source.width,
    source.height,
  );
}

export function encodePNG(bitmap: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) =>
    bitmap.toBlob((b) => (b ? resolve(b) : reject(new Error('无法生成补画素材。'))), 'image/png'),
  );
}

function square(input: HTMLCanvasElement, frame: ReturnType<typeof eyeFrame>, size: number, mask = false) {
  const out = canvas(size, size),
    g = out.getContext('2d')!;
  if (mask) {
    g.fillStyle = 'black';
    g.fillRect(0, 0, size, size);
    g.imageSmoothingEnabled = false;
  }
  g.drawImage(input, frame.x, frame.y, frame.side, frame.side, 0, 0, size, size);
  return out;
}

export async function eyeInputs(work: Active, source: HTMLCanvasElement, eyes: ClosedEyeMarks) {
  const frame = portraitFrame(work, source);
  const mask = eyeOpeningMask(work, source, eyes);
  const [portrait, selection] = await Promise.all([
    encodePNG(square(source, frame, studySide)),
    encodePNG(square(mask, frame, studySide, true)),
  ]);
  return { portrait, selection };
}

// Never use the drawing service's background, even if the returned face
// looks identical. Only pixels in the original eye selections may change.
export async function openView(
  work: Active,
  source: HTMLCanvasElement,
  eyes: ClosedEyeMarks,
  png: Uint8Array<ArrayBuffer>,
) {
  const image = await decodeCanvas(new Blob([png], { type: 'image/png' }));
  return eyeStudy(work, source, eyes, image);
}

export function eyeStudy(
  work: Active,
  source: HTMLCanvasElement,
  eyes: ClosedEyeMarks,
  image: HTMLCanvasElement,
): EyeStudy {
  if (image.width !== image.height) throw new Error('补画改变了脸部画幅，未采用。');
  const frame = portraitFrame(work, source);
  const { x, y, side } = frame;
  const sx = work.page.w / source.width,
    sy = work.page.h / source.height;
  const grid = eyeGrid({ x: x * sx, y: y * sy, w: side * sx, h: side * sy }, image);
  const original = square(source, frame, image.width);
  const approved = square(eyeOpeningMask(work, source, eyes), frame, studySide, true);
  const mask = pixels(
    image.width === approved.width
      ? approved
      : square(approved, { x: 0, y: 0, side: approved.width }, image.width, true),
  );
  const painted = pixels(image);
  const before = pixels(original);
  const ink = new Uint32Array(painted.data.buffer, painted.data.byteOffset, painted.data.length / 4);
  let changes = 0;
  for (let k = 0; k < before.data.length; k += 4) {
    if (mask.data[k] !== 255) {
      ink[k / 4] = 0;
      continue;
    }
    if (painted.data[k + 3] !== 255) throw new Error('补画未覆盖完整的眼部选区。');
    for (let c = k; c < k + 3; c++) {
      if (before.data[c] !== painted.data[c]) changes++;
      before.data[c] = painted.data[c];
    }
  }
  if (!changes) throw new Error('补画没有改变眼部。');
  const paint = canvas(image.width, image.height);
  const composite = canvas(image.width, image.height);
  paint.getContext('2d')!.putImageData(painted, 0, 0);
  composite.getContext('2d')!.putImageData(before, 0, 0);
  return { original, grid, paint, composite };
}

export async function readOpening(job: Production, work: Active, source: HTMLCanvasElement) {
  const { opening, candidate } = job.current;
  if (!opening || opening.target !== candidate?.digest) throw new Error('睁眼补画与当前分层不符。');
  const bytes = await savedDrawing(job.scope, 'patch', opening.request, opening.digest);
  return openView(work, source, opening.eyes, bytes);
}

export async function portraitPreview(
  job: Production,
  work: Active,
  source: HTMLCanvasElement,
  marks?: Partial<Marks>,
) {
  if (!job.current.opening) {
    const view = await faceDetail(work, source, marks);
    if (job.current.originalEyes === 'obscured' && job.current.needsFace)
      view.text.focus =
        'ORIGINAL face. Identify why only one eye is visible. Give both viewerLeft and viewerRight boxes [top,left,bottom,right] in 0–1000. If the far eye is hidden by the angle of a profile, give covered={side:the hidden image side,profile:true}. Box the outside edge of the nose bridge at eye level on that side. For an independent foreground object instead use covered={side:the hidden image side,layer:its ID} and box the socket behind it. Never mark a hidden iris. Use mark_features for a visible iris, paint_open_eyes only for a clearly closed visible lid. If the far eye itself is partly visible or you cannot tell, finish for review. Possible foreground layers: ' +
        JSON.stringify(job.eyeCovers ?? []) +
        '. Face base: ' +
        faceOf(work).id +
        '. Only for missing skin behind an actual object use complete_underlap on the face and its cover before marking features.';
    return view;
  }
  const { eyes } = job.current.opening;
  const opened = await readOpening(job, work, source);
  const view = await faceDetail(work, opened.composite, marks ?? eyes, source, opened.grid);
  const check = checkOpening(work, source, opened, marks, eyes);
  const choices =
    check?.irisLimit && marks?.mouth && marks.viewerLeft && marks.viewerRight
      ? await irisChoices(
          work,
          source,
          { ...marks, viewerLeft: marks.viewerLeft, viewerRight: marks.viewerRight, mouth: marks.mouth },
          check.irisLimit,
          { opened, eyes },
        )
      : undefined;
  view.text.lidCheck = check;
  view.text.focus =
    'Open-eye proposal. If it preserves this face, use mark_features on the visible lids, irises and original lips. ' +
    (eyes.covered ? 'Copy covered and the hidden box unchanged. Do not mark a hidden iris. ' : '') +
    'Keep each visible eye inside its original selection [top,left,bottom,right] in 0–1000: ' +
    JSON.stringify(eyes) +
    '. Otherwise finish for review.';
  if (!choices || !check) return view;
  const message = check.message + '已按原来的眼口范围试分出可供核对的虹膜。';
  const lidCheck = { ...check, message, irisChoices: choices.advice };
  const text = { ...view.text, lidCheck };
  if (!choices.board) return { ...view, text };
  const guide = view.display[2],
    board = choices.board;
  const sheet = canvas(guide.width + board.width, Math.max(guide.height, board.height));
  const g = sheet.getContext('2d')!;
  g.drawImage(guide, 0, 0);
  g.drawImage(board, guide.width, 0);
  text.focus += ' The eye comparison is on the right. Coordinates refer to the left face only.';
  view.sample = new Uint8Array(await (await encodePNG(sheet)).arrayBuffer());
  view.display[2] = sheet;
  view.display[3] = '虹膜与眼神对照';
  return { ...view, text };
}
