import type { Box } from '../rig';

// Eyelid and iris paint can be denser than the illustration. Convert
// geometry only. The texture and its original samples stay untouched.
export function eyeGrid(bounds: Box, texture: Pick<HTMLCanvasElement, 'width' | 'height'>) {
  const sx = texture.width / bounds.w;
  const sy = texture.height / bounds.h;
  function toPixels<T extends Box>(part: T): T {
    return {
      ...part,
      x: (part.x - bounds.x) * sx,
      y: (part.y - bounds.y) * sy,
      w: part.w * sx,
      h: part.h * sy,
    };
  }
  function toPage<T extends Box>(part: T): T {
    return {
      ...part,
      x: part.x / sx + bounds.x,
      y: part.y / sy + bounds.y,
      w: part.w / sx,
      h: part.h / sy,
    };
  }
  return { toPixels, toPage };
}

export type EyeGrid = ReturnType<typeof eyeGrid>;

export type EyeStudy = {
  grid: EyeGrid;
  original: HTMLCanvasElement;
  // The raw cut has zero alpha outside the authorized ink. The composite
  // is for inspection only and never supplies pigment to another layer.
  paint: HTMLCanvasElement;
  composite: HTMLCanvasElement;
};
