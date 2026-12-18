// Label the broadest interior of each visible region. A centroid may be
// in a hole or behind another surface.
export function regionCenters(labels: Uint8Array, w: number, h: number, count: number) {
  const distance = new Uint16Array(w * h);
  for (let i = 0; i < labels.length; i++) {
    const id = labels[i];
    if (!id) continue;
    const x = i % w;
    distance[i] =
      !x || i < w || labels[i - 1] !== id || labels[i - w] !== id
        ? 1
        : Math.min(distance[i - 1], distance[i - w]) + 1;
  }
  const centers = new Uint32Array(count + 1);
  for (let i = labels.length - 1; i >= 0; i--) {
    const id = labels[i];
    if (!id) continue;
    const x = i % w;
    distance[i] =
      x === w - 1 || i >= w * (h - 1) || labels[i + 1] !== id || labels[i + w] !== id
        ? 1
        : Math.min(distance[i], distance[i + 1] + 1, distance[i + w] + 1);
    if (labels[centers[id]] !== id || distance[i] > distance[centers[id]]) centers[id] = i;
  }
  return { centers, distance };
}
