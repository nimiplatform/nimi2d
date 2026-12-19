import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { initializeCanvas, readPsd, writePsd } from 'ag-psd';
import { sha256 } from '../../src/glb';
import { pixels } from '../../src/rig/artwork';
import { pack, unpack } from '../../src/rig/document';
import { prepare, revise } from '../../src/rig/project';
import { partition, readMap } from '../../src/rig/agent/partition';
import { cutRecipe, previewCut } from '../../src/rig/agent/repair-cut';

// Node has no canvas. Keep the actual pixel buffers, PSD codec and project
// archive, and supply the decoded colour map at the Image boundary.
const w = 220,
  h = 195;
const bitmap = (width: number, height: number) =>
  ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData;
class Sheet {
  width = 0;
  height = 0;
  image?: ImageData;
  tiles: ImageData[] = [];
  getContext() {
    const put = (value: ImageData) => {
      this.image = value;
    };
    return {
      createImageData: bitmap,
      getImageData: () => this.image!,
      putImageData: put,
      drawImage: (src: Sheet) => {
        if (src.image) {
          this.tiles.push(src.image);
          put(src.image);
        }
      },
      fillRect() {},
      fillText() {},
    };
  }
}
function canvas(width = 0, height = 0) {
  return Object.assign(new Sheet(), { width, height }) as unknown as HTMLCanvasElement;
}
test.before(() => {
  initializeCanvas(canvas, bitmap);
  Object.assign(globalThis, {
    document: { createElement: () => canvas() },
    ImageData: class {
      constructor(
        public data: Uint8ClampedArray,
        public width: number,
        public height: number,
      ) {}
    },
    Image: class extends Sheet {
      naturalWidth = w;
      naturalHeight = h;
      src = '';
      async decode() {
        this.image = new ImageData(
          new Uint8ClampedArray(await resolveObjectURL(this.src)!.arrayBuffer()),
          w,
          h,
        );
      }
    },
  });
});
test.after(() => {
  for (const key of ['Image', 'ImageData', 'document']) Reflect.deleteProperty(globalThis, key);
});

async function picture(extra = false, splitFace = false) {
  const source = canvas(w, h),
    raw = bitmap(w, h),
    map = bitmap(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = 4 * (y * w + x);
      const face = x >= 50 && x < 170 && y >= 40 && y < 130;
      const body = x >= 35 && x < 180 && y >= 130 && y < 183;
      const hair = x >= 48 && x < 173 && y >= 20 && y < 40;
      const eye = (x - 76) ** 2 + (y - 57) ** 2 <= 36;
      const gap = (x >= 74 && x < 79 && y >= 55 && y < 60) || (x >= 130 && x < 135 && y >= 80 && y < 85);
      const paper = y < 49 ? [64, 96, 76] : x < 110 ? [69, 177, 147] : [233, 216, 188];
      const colour = face
        ? eye
          ? [25, 46, 66]
          : [166, 132, 184]
        : hair
          ? [101, 61, 17]
          : body
            ? [79, 37, 159]
            : paper;
      raw.data.set([...colour, 255], p);
      map.data.set([face && !gap ? 255 : 0, hair ? 255 : 0, body ? 255 : 0, 255], p);
      if (splitFace && face && !gap && x < 91) map.data[p + 1] = 255;
    }
  source.getContext('2d')!.putImageData(raw, 0, 0);
  if (extra) {
    // One unassigned fleck inside the first selection and a previously
    // approved restoration on a separate layer.
    map.data[4 * (75 + 56 * w)] = 255;
    for (let y = 28; y < 34; y++) for (let x = 67; x < 73; x++) map.data[4 * (y * w + x) + 1] = 0;
  }
  const bytes = new Uint8Array(map.data);
  const plate = await readMap(source, bytes);
  const id = (x: number, y: number) => plate.labels[y * w + x];
  const parts = [
    { label: 'coat', role: 'body', region: id(100, 150), overlap: 0 },
    {
      label: 'portrait',
      role: 'face',
      region: id(104, 94),
      ...(splitFace && { additionalRegions: [id(72, 57)] }),
      overlap: 0,
    },
    { label: 'hair', role: 'hair', region: id(110, 32), overlap: 0 },
  ] as const;
  const recipe = cutRecipe.parse({
    request: crypto.randomUUID(),
    digest: await sha256(bytes),
    parts,
    acceptCrop: plate.crop,
    ...(extra && { sceneIds: [1], restore: [parts[2].region] }),
  });
  const { acceptCrop, sceneIds, restore } = recipe;
  const work = await partition(source, bytes, recipe.parts, 'Portrait', { acceptCrop, sceneIds, restore });
  const iris = { region: parts[1].region, polygon: [73, 54, 80, 54, 80, 61, 73, 61] };
  const cheek = { region: parts[1].region, polygon: [129, 79, 136, 79, 136, 86, 129, 86] };
  return { source, bytes, recipe, work, iris, cheek, raw };
}

test('a repair inside a second face swatch uses the saved primary after reopening', async () => {
  const { source, bytes, recipe, work, iris, cheek, raw } = await picture(true, true);
  const face = recipe.parts[1];
  assert.ok(face.region && face.additionalRegions);
  const [other] = face.additionalRegions;
  assert.notEqual(other, face.region);
  const first = await previewCut(work, source, bytes, recipe, iris);
  const reopened = await prepare(await unpack(pack(first.work)));
  const saved = cutRecipe.parse(JSON.parse(JSON.stringify(first.recipe)));
  const second = await previewCut(reopened, source, bytes, saved, cheek);
  assert.deepEqual(second.recipe.parts, recipe.parts);
  assert.deepEqual(second.recipe.patches, [iris, cheek]);
  assert.equal(second.work.page.layers.length, 3);
  for (const [x, y] of [[76, 57], [132, 82]]) {
    const layer = second.work.page.layers[1];
    const i = 4 * ((y - layer.y) * layer.w + x - layer.x);
    const p = 4 * (w * y + x);
    assert.deepEqual(pixels(layer.texture).data.slice(i, i + 4), raw.data.slice(p, p + 4));
  }
  const swapped = { ...iris, region: other };
  await assert.rejects(previewCut(work, source, bytes, recipe, swapped), /脸部/);
  for (const bad of [[], [face.region], [16], [other, other]]) {
    const copy = structuredClone(recipe);
    copy.parts[1].additionalRegions = bad;
    assert.equal(cutRecipe.safeParse(copy).success, false);
  }
});

test('replay keeps a numbered background exclusion and another layer’s approved repair', async () => {
  const { source, bytes, recipe, work, iris, cheek } = await picture(true);
  const first = await previewCut(work, source, bytes, recipe, iris);
  const second = await previewCut(first.work, source, bytes, first.recipe, cheek);
  const [, face, hair] = second.work.page.layers;
  const alpha = (l: typeof face, x: number, y: number) =>
    pixels(l.texture).data[4 * ((y - l.y) * l.w + x - l.x) + 3];
  assert.ok(first.pixels > 0 && second.pixels > 0);
  assert.equal(alpha(face, 75, 56), 0);
  assert.equal(alpha(hair, 69, 31), 255);
  assert.deepEqual(second.recipe.sceneIds, [1]);
  await assert.rejects(previewCut(work, source, bytes, { ...recipe, restore: [] }, iris));
});

test('a detached stroke assigned to the face stays visible in both previews', async () => {
  const { source, bytes, recipe, iris } = await picture(true);
  recipe.sceneIds = undefined;
  recipe.parts[1].detachedIds = [1];
  const work = await partition(source, bytes, recipe.parts, 'Portrait', { restore: recipe.restore });
  const next = await previewCut(work, source, bytes, recipe, iris);
  const tiles = (next.board as unknown as Sheet).tiles;
  const face = work.page.layers[1];
  const alpha = pixels(face.texture).data[4 * ((56 - face.y) * face.w + 75 - face.x) + 3];
  assert.ok(alpha > 0);
  assert.equal(tiles.length, 4);
  for (const tile of tiles.slice(1)) assert.equal(tile.data[4 * (75 + 56 * w) + 3], alpha);
});

test('a face patch creates a separate PSD and keeps the earlier choice when replayed after reopening', async () => {
  const { source, bytes, recipe, work, iris, cheek, raw } = await picture();
  const snapshot = pack(work);
  const candidate = await previewCut(work, source, bytes, recipe, iris);
  assert.ok(candidate.pixels > 0);
  assert.notEqual(candidate.work.doc.id, work.doc.id);
  assert.notEqual(candidate.work.doc.original, work.doc.original);
  assert.deepEqual(pack(work), snapshot);
  assert.equal(recipe.patches, undefined);
  const actual = await prepare(await unpack(pack(candidate.work)));
  const saved = cutRecipe.parse(JSON.parse(JSON.stringify(candidate.recipe)));
  const second = await previewCut(actual, source, bytes, saved, cheek);
  assert.deepEqual(second.recipe.patches, [iris, cheek]);
  for (const [index, part] of work.page.layers.entries()) {
    const a = pixels(part.texture).data,
      b = pixels(actual.page.layers[index].texture).data;
    const c = pixels(second.work.page.layers[index].texture).data;
    let first = 0,
      next = 0;
    for (let i = 0; i < a.length; i += 4) {
      const x = part.x + ((i / 4) % part.w),
        y = part.y + Math.floor(i / 4 / part.w);
      const changed = (u: Uint8ClampedArray, v: Uint8ClampedArray) =>
        u[i] !== v[i] || u[i + 1] !== v[i + 1] || u[i + 2] !== v[i + 2] || u[i + 3] !== v[i + 3];
      if (changed(a, b)) {
        first++;
        assert.ok(index === 1 && x >= 73 && x < 80 && y >= 54 && y < 61);
      }
      if (changed(b, c)) {
        next++;
        assert.ok(index === 1 && x >= 129 && x < 136 && y >= 79 && y < 86);
      }
      if (changed(a, c))
        assert.deepEqual(c.slice(i, i + 4), raw.data.slice(4 * (x + w * y), 4 * (x + w * y) + 4));
    }
    assert.equal(first, index === 1 ? candidate.pixels : 0);
    assert.equal(next, index === 1 ? second.pixels : 0);
  }
});

test('a different map, another part, a stale choice or an edited candidate cannot replace the base', async () => {
  const { source, bytes, recipe, work, iris, cheek } = await picture();
  const copy = bytes.slice();
  copy[0] ^= 1;
  await assert.rejects(previewCut(work, source, copy, recipe, iris));
  await assert.rejects(previewCut(work, source, bytes, recipe, { ...iris, region: recipe.parts[0].region! }));
  await assert.rejects(previewCut(work, source, bytes, { ...recipe, acceptCrop: !recipe.acceptCrop }, iris));
  await assert.rejects(previewCut(work, source, bytes, { ...recipe, patches: [cheek] }, iris));
  const edited = await revise(work, [
    { kind: 'motion', motion: { ...work.figure.structure.motion, turn: 0 } },
  ]);
  await assert.rejects(previewCut(edited, source, bytes, recipe, iris));
});

test('revisit a local exclusion only on the shown face, then reopen it for an independent repair', async () => {
  const { source, bytes, recipe, work, iris, cheek, raw } = await picture(true);
  const snapshot = pack(work);
  const proposed = await previewCut(work, source, bytes, recipe, { ...iris, surface: true });
  assert.deepEqual(proposed.reclaimed, { 1: 1 });
  const p = 4 * (w * 56 + 75);
  const tiles = (proposed.board as unknown as Sheet).tiles;
  assert.equal(tiles[1].data[p + 3], 0);
  assert.deepEqual(tiles[2].data.slice(p, p + 4), raw.data.slice(p, p + 4));
  assert.deepEqual([...tiles[3].data.slice(p, p + 4)], [0, 250, 225, 255]);
  assert.deepEqual(pack(work), snapshot);
  const again = await prepare(await unpack(pack(proposed.work)));
  const saved = cutRecipe.parse(JSON.parse(JSON.stringify(proposed.recipe)));
  const further = await previewCut(again, source, bytes, saved, cheek);
  const face = further.work.page.layers[1];
  const q = 4 * ((56 - face.y) * face.w + 75 - face.x);
  assert.deepEqual(pixels(face.texture).data.slice(q, q + 4), raw.data.slice(p, p + 4));
  assert.deepEqual(further.reclaimed, {});
  assert.deepEqual(further.recipe.sceneIds, [1]);
  await assert.rejects(previewCut(again, source, bytes, { ...saved, patches: [iris] }, cheek));
});

test('repairing the visible face does not grow a hidden layer into its new coverage', async () => {
  const { source, bytes, recipe, iris, cheek, raw } = await picture();
  const [body, face, hair] = recipe.parts;
  const behind = { ...recipe, parts: [{ ...hair, overlap: 100 }, body, face] };
  const first = await partition(source, bytes, behind.parts, 'Portrait', { acceptCrop: recipe.acceptCrop });
  const layer = (work: typeof first, i: number) => pixels(work.page.layers[i].texture).data;
  const before = pack(first);
  const repaired = await previewCut(first, source, bytes, behind, { ...iris, surface: true });
  const opened = await prepare(await unpack(pack(repaired.work)));
  const second = await previewCut(opened, source, bytes, cutRecipe.parse(repaired.recipe), cheek);
  for (const i of [0, 1]) {
    assert.deepEqual(layer(opened, i), layer(first, i));
    assert.deepEqual(layer(second.work, i), layer(first, i));
  }
  const target = opened.page.layers[2];
  const j = 4 * ((56 - target.y) * target.w + 75 - target.x);
  const k = 4 * (w * 56 + 75);
  assert.equal(layer(first, 2)[j + 3], 0);
  assert.deepEqual(layer(opened, 2).slice(j, j + 4), raw.data.slice(k, k + 4));
  assert.deepEqual(pack(first), before);
});

test('a surface selection never takes a detached stroke already assigned to a different layer', async () => {
  const { source, bytes, recipe, iris } = await picture(true);
  recipe.sceneIds = undefined;
  recipe.parts[2].detachedIds = [1];
  const work = await partition(source, bytes, recipe.parts, 'Portrait', { restore: recipe.restore });
  const before = pack(work);
  const result = await previewCut(work, source, bytes, recipe, { ...iris, surface: true });
  assert.deepEqual(result.reclaimed, {});
  const hair = (w: typeof work) => pixels(w.page.layers[2].texture).data;
  assert.deepEqual(hair(result.work), hair(work));
  assert.deepEqual(pack(work), before);
});

test('a local repair keeps saved material under an opaque cover across two revisions', async () => {
  const { source, bytes, recipe, iris, cheek } = await picture();
  const [body, face, hair] = recipe.parts;
  const cut = { ...recipe, parts: [{ ...hair, overlap: 100 }, body, face] };
  const first = await partition(source, bytes, cut.parts, 'Portrait', { acceptCrop: cut.acceptCrop });
  const saved = async (y: number, alpha = 255) => {
    const psd = readPsd(first.bytes);
    const behind = psd.children![0];
    const ink = pixels(behind.canvas!);
    const offset = 4 * ((y - behind.top!) * ink.width + 122 - behind.left!);
    assert.equal(ink.data[offset + 3], 255);
    ink.data.set([55, 53, 202, alpha], offset);
    behind.canvas!.getContext('2d')!.putImageData(ink, 0, 0);
    const stored = new Uint8Array(writePsd(psd));
    const doc = { ...first.doc, original: await sha256(stored) };
    return prepare(await unpack(pack({ ...first, bytes: stored, doc })));
  };

  const work = await saved(46);
  const snapshot = pack(work);
  const expected = pixels(work.page.layers[0].texture).data.slice();
  const one = await previewCut(work, source, bytes, cut, iris);
  const reopened = await prepare(await unpack(pack(one.work)));
  const two = await previewCut(reopened, source, bytes, one.recipe, cheek);
  for (const next of [one.work, reopened, two.work]) {
    assert.deepEqual(pixels(next.page.layers[0].texture).data, expected);
    assert.deepEqual(next.doc.past, first.doc.past);
  }
  assert.deepEqual(pack(work), snapshot);

  // The face starts at y=40. The visible row and both sampling guards
  // still have to match the supplied artwork and the original cut.
  for (const y of [39, 40, 41]) {
    const conflict = await saved(y);
    await assert.rejects(previewCut(conflict, source, bytes, cut, iris), /改变|不符/);
  }
  const partial = await saved(46, 254);
  await assert.rejects(previewCut(partial, source, bytes, cut, iris), /改变|不符/);
  await assert.rejects(previewCut({ ...work, bytes: first.bytes }, source, bytes, cut, iris), /改变|不符/);
  const sourceLink = { original: first.doc.original, digest: 'sha256:' + 'a'.repeat(64) };
  await assert.rejects(previewCut({ ...work, sourceLink }, source, bytes, cut, iris), /改变/);
  const swapped = { ...cut, parts: [body, cut.parts[0], face] };
  await assert.rejects(previewCut(work, source, bytes, swapped, iris), /改变|不符/);

  const layer = work.page.layers[0];
  const changed = pixels(layer.texture);
  changed.data[4 * ((46 - layer.y) * layer.w + 122 - layer.x)]++;
  layer.texture.getContext('2d')!.putImageData(changed, 0, 0);
  await assert.rejects(previewCut(work, source, bytes, cut, iris), /改变|不符/);
});
