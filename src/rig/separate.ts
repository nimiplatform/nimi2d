import { writePsd } from 'ag-psd';
import { canvas, pixels } from './artwork';
import { mappedSubject } from './scene';
import { classify, skeleton, structure, type Page, type Role } from './rig';

const surfaces: Role[] = ['hair', 'body', 'arm', 'sleeve', 'collar', 'leg', 'face', 'skirt'];
const around = (w: number) => [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
// A one-pixel move costs about ten levels of colour difference.
const distanceCost = 96;

function separate(
  source: Uint8ClampedArray,
  guide: Uint8ClampedArray,
  owners: Uint8Array,
  width: number,
  height: number,
  radius: number,
) {
  const labels = new Uint8Array(owners.length);
  let count = 0,
    missed = 0;
  for (let i = 0; i < labels.length; i++) {
    const p = 4 * i;
    if (!source[p + 3]) continue;
    count++;
    const red = source[p],
      green = source[p + 1],
      blue = source[p + 2];
    const x = i % width,
      y = Math.floor(i / width);
    const match = (red - guide[p]) ** 2 + (green - guide[p + 1]) ** 2 + (blue - guide[p + 2]) ** 2;
    let best = owners[i] ? match : Infinity;
    labels[i] = owners[i];
    const reach = Math.min(radius, Math.floor(Math.sqrt(best / distanceCost)));
    // Match ink locally. A stroke that the illustrator placed a few pixels
    // away still belongs to its sleeve, hand, iris, etc.
    for (let v = Math.max(y - reach, 0); v <= Math.min(y + reach, height - 1); v++) {
      const row = v * width,
        dy = (v - y) ** 2;
      if (dy * distanceCost >= best) continue;
      for (let u = Math.max(x - reach, 0); u <= Math.min(width - 1, x + reach); u++) {
        const j = row + u;
        if (!owners[j]) continue;
        const d = ((u - x) ** 2 + dy) * distanceCost;
        if (d >= best) continue;
        const q = j * 4;
        const cost = d + (red - guide[q]) ** 2 + (green - guide[q + 1]) ** 2 + (blue - guide[q + 2]) ** 2;
        if (cost < best) {
          labels[i] = owners[j];
          best = cost;
        }
      }
    }
    if (!labels[i]) missed++;
  }
  return { labels, count, missed };
}

// Colour can be ambiguous in specular highlights. Repair detached fragments of
// the large surfaces without erasing intentionally small facial features.
function joinIslands(page: Page, labels: Uint8Array, guide: Uint8Array, solid: boolean[], radius: number) {
  const { w, h } = page;
  const visited = new Uint8Array(labels.length);
  const queue = new Uint32Array(labels.length);
  for (let origin = 0; origin < labels.length; origin++) {
    const id = labels[origin];
    if (!solid[id] || visited[origin]) continue;
    let n = 1,
      strong = 0,
      best = 0;
    const neighbors = new Uint32Array(page.layers.length + 1);
    queue[0] = origin;
    visited[origin] = 1;
    const visit = (i: number) => {
      const label = labels[i];
      if (label !== id) {
        if (label && ++neighbors[label] > neighbors[best]) best = label;
      } else if (!visited[i]) {
        visited[i] = 1;
        queue[n++] = i;
      }
    };
    for (let j = 0; j < n; j++) {
      const i = queue[j];
      if (guide[i] === id) strong++;
      if (i % w) visit(i - 1);
      if (i % w !== w - 1) visit(i + 1);
      if (i >= w) visit(i - w);
      if (i < w * (h - 1)) visit(i + w);
    }
    if (best && n < radius * radius && strong < n / 2) for (let j = 0; j < n; j++) labels[queue[j]] = best;
  }
}

// Hair crossing an eye can look like a loose eyelash. Follow the connected
// foreground strand on either side of the upper lash line. Keep the guide's
// own strokes and only change ownership where a strand crossed a false lash.
function followFringe(
  page: Page,
  roles: Role[],
  labels: Uint8Array,
  owners: Uint8Array,
  source: Uint8ClampedArray,
  guide: Uint8ClampedArray,
  radius: number,
) {
  const { w, h } = page,
    offsets = around(w);
  let fringe: Uint8Array | undefined;
  const close = (a: number, b: number, rgba: Uint8ClampedArray, tolerance: number) => {
    const i = 4 * a,
      j = 4 * b;
    return (
      (source[i] - rgba[j]) ** 2 + (source[i + 1] - rgba[j + 1]) ** 2 + (source[i + 2] - rgba[j + 2]) ** 2 <=
      tolerance ** 2
    );
  };
  for (const [index, eye] of page.layers.entries()) {
    if (roles[index + 1] !== 'white' && roles[index + 1] !== 'eye') continue;
    const left = Math.max(0, Math.floor(eye.x - eye.w / 2)),
      right = Math.min(w, eye.x + 1.5 * eye.w);
    const top = Math.max(0, Math.floor(eye.y - 0.75 * eye.h)),
      bottom = Math.min(h, eye.y + 1.6 * eye.h);
    const changed: [number, number][] = [];
    let edge: number[] = [],
      crossed = false;
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++) if (roles[labels[y * w + x]] === 'hair') edge.push(y * w + x);
    for (let step = 0; step < radius / 2 && edge.length; step++) {
      const next: number[] = [];
      for (const i of edge)
        for (const d of offsets) {
          const j = i + d,
            id = labels[j],
            role = roles[id];
          if (id >= labels[i] || (role !== 'face' && role !== 'features' && role !== 'lash')) continue;
          const x = j % w,
            y = Math.floor(j / w);
          if (x < left || x >= right || y < top || y >= bottom || Math.abs(x - (i % w)) > 1) continue;
          if (y >= eye.y && y <= eye.y + (eye.h * 2) / 3) continue;
          if (!close(i, j, source, 60)) continue;
          if (id === owners[j] && (role === 'lash' || close(j, j, guide, 30))) continue;
          if (role === 'lash') crossed = true;
          changed.push([j, id]);
          labels[j] = labels[i];
          next.push(j);
        }
      edge = next;
    }
    if (crossed) {
      // A strand can be just one pixel wide. Exempt only this eye's
      // foreground hair from the subsequent surface cleanup.
      fringe ??= new Uint8Array(labels.length);
      for (let y = top; y < bottom; y++)
        for (let x = left; x < right; x++) {
          const i = y * w + x;
          if (roles[labels[i]] === 'hair') fringe[i] = 1;
        }
    } else for (const [i, id] of changed) labels[i] = id;
  }
  return fringe;
}

// Include the anti-aliased strokes and shadow of each feature. Floating a
// cutout without its edges leaves an open lash or lip contour on the skin.
function carryInk(
  page: Page,
  labels: Uint8Array,
  roles: Role[],
  solid: boolean[],
  pad: number,
  fringe?: Uint8Array,
) {
  const { w, h } = page;
  // Remove single-texel spikes at joints without smoothing away a thin
  // authored highlight. Count only neighbours on the foreground.
  const votes = new Uint8Array(page.layers.length + 1);
  const map = labels.slice();
  const offsets = around(w);
  for (let i = w + 1; i < map.length - w - 1; i++) {
    const own = map[i];
    if (!solid[own] || fringe?.[i] || i % w === 0 || i % w === w - 1) continue;
    for (const j of offsets) {
      const n = map[i + j];
      if (n !== 0 && n !== own && ++votes[n] >= 5) {
        labels[i] = n;
        break;
      }
    }
    votes.fill(0);
  }
  // The dark edge of a pale sleeve can resemble the jacket. Carry the
  // connected interior out to the contour, without crossing a clear gap.
  const inner = labels.slice();
  const shells: number[][] = [];
  for (let pass = 0; pass < Math.min(4, pad); pass++) {
    const boundary: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      if (!inner[i]) continue;
      if (i % w === 0 || i % w === w - 1 || !inner[i - 1] || !inner[i + 1] || !inner[i - w] || !inner[i + w])
        boundary.push(i);
    }
    for (const i of boundary) inner[i] = 0;
    shells.push(boundary);
  }
  for (const shell of shells.reverse()) {
    const prev = inner.slice();
    for (const i of shell) {
      const own = labels[i];
      if (!solid[own]) continue;
      let n = 0,
        win = own;
      votes.fill(0);
      for (const j of offsets) {
        const label = prev[i + j];
        if (!label || Math.abs(((i + j) % w) - (i % w)) > 1) continue;
        const weight = ++votes[label];
        if (weight > n || (weight === n && label === own)) {
          n = weight;
          win = label;
        }
      }
      if (n) inner[i] = labels[i] = win;
    }
  }
  const stable = labels.slice();
  const radius = Math.max(2, Math.round(pad * 0.35));
  for (let i = 0; i < labels.length; i++) {
    const lower = stable[i],
      role = roles[lower];
    if (role !== 'face' && role !== 'body' && role !== 'collar') continue;
    const x = i % w,
      y = Math.floor(i / w);
    let best = radius * radius + 1,
      part = 0;
    for (let v = Math.max(0, y - radius); v <= Math.min(h - 1, y + radius); v++)
      for (let u = Math.max(0, x - radius); u <= Math.min(w - 1, x + radius); u++) {
        const d = (v - y) ** 2 + (u - x) ** 2;
        if (d >= best) continue;
        const id = stable[v * w + u];
        if (id <= lower) continue;
        const ahead = roles[id];
        if (role === 'face') {
          if (
            ahead !== 'hair' &&
            ahead !== 'lash' &&
            ahead !== 'white' &&
            ahead !== 'lips' &&
            ahead !== 'features'
          )
            continue;
          if (ahead === 'hair' && d > 4) continue;
        } else if (ahead !== 'face' && ahead !== 'hair') continue;
        else if (d > 2) continue;
        best = d;
        part = id;
      }
    if (part) labels[i] = part;
  }
}

// Continue the painted neckline beneath the chin and the cheek under a
// corrected fringe. Keep the supplied skin under the eyelids and lips.
type Plane = { imageData: ImageData; top: number; left: number };
function underpaint(
  l: Plane,
  id: number,
  labels: Uint8Array,
  stride: number,
  pad: number,
  cover?: Uint8Array,
) {
  const { width: w, height: h, data } = l.imageData;
  const index = (p: number) => (Math.floor(p / w) + l.top) * stride + (p % w) + l.left;
  const dist = new Int16Array(w * h).fill(-1),
    queue = new Uint32Array(w * h);
  let count = 0;
  for (let i = 0; i < w * h; i++)
    if (labels[index(i)] === id && data[4 * i + 3] === 255) {
      queue[count++] = i;
      dist[i] = 0;
    }
  for (let j = 0; j < count; j++) {
    const i = queue[j],
      d = dist[i] + 1;
    if (d > pad) break;
    for (const v of [i - 1, i + 1, i - w, i + w]) {
      if (
        dist[v] !== -1 ||
        Math.abs((v % w) - (i % w)) > 1 ||
        labels[index(v)] <= id ||
        (cover && !cover[index(v)]) ||
        data[v * 4 + 3] < 180
      )
        continue;
      queue[count++] = v;
      dist[v] = d;
    }
  }
  const offsets = around(w);
  for (let j = 0; j < count; j++) {
    const i = queue[j],
      d = dist[i];
    if (d === 0) continue;
    let r = 0,
      g = 0,
      b = 0,
      n = 0;
    for (const offset of offsets) {
      const k = i + offset;
      if (!(dist[k] >= 0 && dist[k] < d) || Math.abs((k % w) - (i % w)) > 1) continue;
      r += data[k * 4];
      g += data[k * 4 + 1];
      b += data[k * 4 + 2];
      n++;
    }
    const f = Math.min(1, (d * d) / (pad * pad));
    data[i * 4] = (r / n) * (1 - f) + data[i * 4] * f;
    data[i * 4 + 1] = (g / n) * (1 - f) + data[i * 4 + 1] * f;
    data[i * 4 + 2] = (b / n) * (1 - f) + data[i * 4 + 2] * f;
  }
}

// A thin detail can lose every pixel to adjacent colours or joint cleanup.
// Reclaim only its visible footprint on the original. A neighbour that loses
// its last pixel in turn can reclaim its own, disjoint footprint.
function keepVisibleParts(source: Uint8ClampedArray, owners: Uint8Array, labels: Uint8Array, count: number) {
  const present = new Uint8Array(count + 1);
  const assigned = new Uint32Array(count + 1);
  for (let i = 0; i < owners.length; i++) {
    if (source[4 * i + 3] < 128) continue;
    present[owners[i]] = 1;
    assigned[labels[i]]++;
  }
  for (;;) {
    const missing = present.map((visible, id) => (id && visible && !assigned[id] ? 1 : 0));
    if (!missing.includes(1)) return;
    for (let i = 0; i < labels.length; i++) {
      const id = owners[i];
      if (!missing[id] || !source[4 * i + 3]) continue;
      if (source[4 * i + 3] >= 128) {
        assigned[labels[i]]--;
        assigned[id]++;
      }
      labels[i] = id;
    }
  }
}

// Assign each source pixel once. Keep the layer order from the guide so that
// the unobserved paint behind a moving arm, lip or eyelid survives.
export function separatePixels(
  page: Page,
  source: Uint8ClampedArray,
  guide: Uint8ClampedArray,
  owners: Uint8Array,
  radius: number,
) {
  const { labels, count, missed } = separate(source, guide, owners, page.w, page.h, radius);
  if (!count || missed > count / 100) return;
  // Labels start at one. Zero is transparent.
  const roles: Role[] = ['fixed', ...page.layers.map((l) => classify(l.name))];
  const solid = roles.map((role) => surfaces.includes(role));
  joinIslands(page, labels, owners, solid, radius);
  const fringe = followFringe(page, roles, labels, owners, source, guide, radius);
  carryInk(page, labels, roles, solid, radius, fringe);
  keepVisibleParts(source, owners, labels, page.layers.length);
  return { labels, roles, fringe };
}

// Bilinear filtering mixes transparent black into an unassociated texture.
export const cutFeatherAlpha = 24;
// Feather the internal cut by a texel with the colour of its real neighbour.
function feather(l: Plane, id: number, labels: Uint8Array, source: Uint8ClampedArray, stride: number) {
  const { width, height, data } = l.imageData;
  const offsets = around(width);
  for (let v = 1; v < height - 1; v++)
    for (let u = 1; u < width - 1; u++) {
      const i = (v + l.top) * stride + u + l.left,
        j = 4 * (v * width + u);
      if (data[j + 3] || !labels[i] || labels[i] >= id || source[4 * i + 3] !== 255) continue;
      if (!offsets.some((delta) => data[j + 4 * delta + 3] >= 128)) continue;
      data.set(source.subarray(i * 4, i * 4 + 3), j);
      data[j + 3] = cutFeatherAlpha;
    }
}

// A lens clips its children to the white. Extend that mask only under
// visible child ink connected to this eye. Continue the white's own colour
// underneath so removing the child never leaves a duplicate pupil.
export function supportLens(
  white: Plane,
  children: Set<number>,
  labels: Uint8Array,
  source: Uint8ClampedArray,
  stride: number,
) {
  const { width: w, height: h, data } = white.imageData;
  const queue = new Uint32Array(w * h);
  const offsets = around(w);
  let end = 0;
  for (let i = 0; i < w * h; i++) if (data[i * 4 + 3] === 255) queue[end++] = i;
  for (let j = 0; j < end; j++) {
    const p = queue[j];
    for (const offset of offsets) {
      const q = p + offset;
      if (q < 0 || q >= w * h || Math.abs((p % w) - (q % w)) > 1 || data[q * 4 + 3] === 255) continue;
      const i = (Math.floor(q / w) + white.top) * stride + (q % w) + white.left;
      if (!children.has(labels[i]) || source[i * 4 + 3] !== 255) continue;
      if (!data[q * 4 + 3]) data.set(data.subarray(p * 4, p * 4 + 3), q * 4);
      data[q * 4 + 3] = 255;
      queue[end++] = q;
    }
  }
}

export function separateArtwork(page: Page, reference: HTMLCanvasElement) {
  const { w, h } = page;
  if (!Number.isInteger(w) || !Number.isInteger(h)) throw new Error('请将分层稿画布的宽高设为整数像素');
  const plate = canvas(w, h),
    ctx = plate.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(reference, 0, 0, w, h);
  const original = pixels(plate);
  ctx.clearRect(0, 0, w, h);
  const owners = new Uint8Array(w * h);
  const radius = Math.max(1, Math.min(16, Math.ceil(Math.min(w, h) * 0.014)));
  const pad = radius * 2;
  const layers = page.layers.map((part, index) => {
    const hidden = ['blink', 'mouth'].includes(classify(part.name));
    const x = Math.max(Math.floor(part.x) - pad, 0),
      y = Math.max(Math.floor(part.y) - pad, 0);
    const width = Math.min(w, Math.ceil(part.x + part.w) + pad) - x;
    const height = Math.min(h, Math.ceil(part.y + part.h) + pad) - y;
    const surface = canvas(width, height),
      g = surface.getContext('2d')!;
    g.drawImage(part.texture, part.x - x, part.y - y, part.w, part.h);
    const image = pixels(surface);
    if (!hidden) {
      ctx.drawImage(surface, x, y);
      for (let v = 0; v < height; v++)
        for (let u = 0; u < width; u++) {
          if (image.data[4 * (v * width + u) + 3] >= 128) owners[(y + v) * w + x + u] = index + 1;
        }
    }
    surface.width = 0;
    return { name: part.name, left: x, top: y, imageData: image, hidden };
  });
  const guide = pixels(plate).data;
  const source = mappedSubject(original, guide)?.ink;
  if (!source) return;
  const result = separatePixels(page, source, guide, owners, radius);
  if (!result) return;
  const { labels, roles, fringe } = result;
  const { bind } = skeleton(page, structure(page, []));
  for (const [number, layer] of layers.entries()) {
    if (layer.hidden) continue;
    const { data, width, height } = layer.imageData;
    for (let v = 0; v < height; v++)
      for (let u = 0; u < width; u++) {
        const i = (v + layer.top) * w + u + layer.left,
          offset = (v * width + u) * 4;
        const owner = labels[i];
        if (owner === number + 1) {
          data.set(source.subarray(4 * i, 4 * i + 4), offset);
        } else if (owner <= number || source[4 * i + 3] < 255) {
          data[offset + 3] = 0;
        }
        // Behind another layer, keep the guide's hidden paint.
      }
    const role = roles[number + 1];
    if (role === 'white') {
      const children = new Set<number>();
      for (const [index, part] of page.layers.entries()) {
        const role = roles[index + 1];
        if ((role === 'iris' || role === 'light') && bind(part).white === page.layers[number])
          children.add(index + 1);
      }
      if (children.size) supportLens(layer, children, labels, source, w);
    }
    if (role === 'body') underpaint(layer, number + 1, labels, w, radius);
    if (role === 'face' && fringe) underpaint(layer, number + 1, labels, w, Math.ceil(radius / 2), fringe);
    feather(layer, number + 1, labels, source, w);
  }
  ctx.clearRect(0, 0, w, h);
  for (const l of layers) {
    if (l.hidden) continue;
    if (!l.imageData.data.some((v, i) => i % 4 === 3 && v >= 128)) return;
    const block = canvas(l.imageData.width, l.imageData.height);
    block.getContext('2d')!.putImageData(l.imageData, 0, 0);
    ctx.drawImage(block, l.left, l.top);
    block.width = 0;
  }
  const scale = Math.min(1, 384 / Math.max(w, h));
  const thumb = canvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
  const c = thumb.getContext('2d')!;
  c.fillStyle = '#ebedf0';
  c.fillRect(0, 0, thumb.width, thumb.height);
  c.drawImage(plate, 0, 0, thumb.width, thumb.height);
  return new Uint8Array(
    writePsd(
      { width: w, height: h, children: layers, canvas: plate, imageResources: { thumbnail: thumb } },
      { trimImageData: true },
    ),
  );
}
