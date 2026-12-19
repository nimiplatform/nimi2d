// Four-connected transparency reaching the image border has depth zero.
// The first two rows of adjacent ink have depth one and two. All other
// pixels, including enclosed holes, keep depth three.
// At a feathered silhouette only fully opaque pixels bound the fringe.
export function exterior(ink: Uint8ClampedArray, w: number, solidAlpha: 1 | 255 = 1) {
  const n = ink.length / 4;
  const depth = new Uint8Array(n).fill(3),
    queue = new Uint32Array(n);
  let end = 0;
  function visit(p: number) {
    if (depth[p] !== 3) return;
    if (ink[4 * p + 3] >= solidAlpha) depth[p] = 1;
    else {
      depth[p] = 0;
      queue[end++] = p;
    }
  }
  const around = (i: number, fn: (p: number) => void) => {
    if (i % w) fn(i - 1);
    if ((i + 1) % w) fn(i + 1);
    if (i >= w) fn(i - w);
    if (i < n - w) fn(i + w);
  };
  for (let i = 0; i < n; i++)
    if ((i < w || i >= n - w || !(i % w) || !((i + 1) % w)) && ink[4 * i + 3] < solidAlpha) visit(i);
  for (let j = 0; j < end; j++) around(queue[j], visit);
  const second = (i: number) => {
    if (depth[i] === 3 && ink[4 * i + 3] >= solidAlpha) depth[i] = 2;
  };
  for (let i = 0; i < n; i++) if (depth[i] === 1) around(i, second);
  return depth;
}
