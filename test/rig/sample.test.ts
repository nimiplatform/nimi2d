import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classify,
  defaultMotion,
  duration,
  poseMesh,
  sample,
  skeleton,
  structure,
  triangulate,
  type Box,
  type Layer,
  type Page,
} from '../../src/rig/rig';
import { SAMPLE_CHARACTER_NAME, SAMPLE_CHARACTER_SVG, sampleArtworkBytes } from '../../src/rig/sample';

const ALLOWED_TAGS = new Set(
  'svg defs linearGradient radialGradient stop clipPath g path rect circle ellipse line polygon polyline title desc'.split(
    ' ',
  ),
);
const ALLOWED_ATTRS = new Set(
  'id xmlns x y x1 x2 y1 y2 r rx ry cx cy fx fy width height viewBox d points offset transform opacity clip-path clip-rule fill-rule stroke-linejoin stroke-linecap stroke-miterlimit stroke-dasharray stroke-dashoffset stroke-width fill fill-opacity stroke stroke-opacity stop-color stop-opacity gradientUnits gradientTransform spreadMethod'.split(
    ' ',
  ),
);

test('built-in sample layered SVG passes static SVG constraints and binds with zero export blockers', () => {
  assert.match(SAMPLE_CHARACTER_NAME, /\.svg$/i);
  const bytes = sampleArtworkBytes();
  assert.equal(new TextDecoder().decode(bytes), SAMPLE_CHARACTER_SVG);
  assert.doesNotMatch(SAMPLE_CHARACTER_SVG, /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i);

  const ids = new Set<string>();
  const refs = new Set<string>();
  const groups: { id: string; hidden: boolean }[] = [];

  for (const match of SAMPLE_CHARACTER_SVG.matchAll(/<([a-zA-Z][\w:-]*)([^>]*?)\/?\s*>/g)) {
    const [, tag, rawAttrs] = match;
    assert.ok(ALLOWED_TAGS.has(tag), `unsupported SVG tag: ${tag}`);
    let id = '';
    let hidden = false;
    for (const attr of rawAttrs.matchAll(/([a-zA-Z][\w:-]*)\s*=\s*"([^"]*)"/g)) {
      const [, name, value] = attr;
      assert.ok(ALLOWED_ATTRS.has(name), `unsupported SVG attribute: ${name}`);
      if (name === 'id') {
        assert.equal(ids.has(value), false, `duplicate SVG id: ${value}`);
        ids.add(value);
        id = value;
      }
      if (name === 'opacity' && Number(value) === 0) hidden = true;
      if (['fill', 'stroke', 'clip-path', 'stop-color'].includes(name)) {
        const local = /^url\(#([\w.-]+)\)$/.exec(value);
        if (local) refs.add(local[1]);
        else assert.match(value, /^(#[\da-f]{3,8}|[a-z]+|rgba?\([\d\s.,%]+\))$/i);
      }
    }
    if (tag === 'g') {
      assert.ok(id, 'every top-level sample <g> must have a layer id');
      groups.push({ id, hidden });
    }
  }

  for (const ref of refs) assert.ok(ids.has(ref), `missing SVG def #${ref}`);
  assert.ok(groups.length >= 2 && groups.length <= 128);

  // Alternate layers (blink lids and open mouth) stay hidden in the static SVG so
  // Studio extracts them cleanly with zero visibleAlternate review warnings.
  for (const g of groups) {
    const role = classify(g.id);
    assert.notEqual(role, 'fixed', `sample layer ${g.id} must not be unbound`);
    if (role === 'blink' || role === 'mouth') {
      assert.equal(g.hidden, true, `alternate layer ${g.id} must have opacity="0"`);
    }
  }

  // Approximate the sample layer bounds and verify Studio's real skeleton & pose pipeline
  // reports zero export blockers and drives real gaze/blink/mouth motion.
  const bounds: Record<string, Box> = {
    hair_back: { x: 124, y: 62, w: 264, h: 460 },
    sleeve_R: { x: 92, y: 386, w: 100, h: 226 },
    sleeve_L: { x: 320, y: 386, w: 100, h: 226 },
    arm_R: { x: 112, y: 604, w: 54, h: 30 },
    arm_L: { x: 346, y: 604, w: 54, h: 30 },
    body_torso: { x: 158, y: 368, w: 196, h: 256 },
    neck: { x: 226, y: 314, w: 60, h: 92 },
    collar: { x: 194, y: 368, w: 124, h: 88 },
    ear_R: { x: 146, y: 226, w: 28, h: 44 },
    ear_L: { x: 338, y: 226, w: 28, h: 44 },
    face_base: { x: 166, y: 102, w: 180, h: 236 },
    blush: { x: 180, y: 264, w: 152, h: 16 },
    nose: { x: 252, y: 254, w: 8, h: 16 },
    eye_R_sclera: { x: 184, y: 224, w: 50, h: 28 },
    eye_R_iris: { x: 198, y: 226, w: 24, h: 24 },
    eye_R_highlight: { x: 201, y: 229, w: 16, h: 16 },
    eye_R_lash: { x: 182, y: 220, w: 53, h: 33 },
    eye_R_closed: { x: 184, y: 240, w: 50, h: 8 },
    eye_L_sclera: { x: 278, y: 224, w: 50, h: 28 },
    eye_L_iris: { x: 290, y: 226, w: 24, h: 24 },
    eye_L_highlight: { x: 293, y: 229, w: 16, h: 16 },
    eye_L_lash: { x: 277, y: 220, w: 53, h: 33 },
    eye_L_closed: { x: 278, y: 240, w: 50, h: 8 },
    brow_R: { x: 186, y: 205, w: 46, h: 7 },
    brow_L: { x: 280, y: 205, w: 46, h: 7 },
    mouth_closed: { x: 238, y: 292, w: 36, h: 7 },
    mouth_open: { x: 239, y: 284, w: 34, h: 26 },
    hair_side_R: { x: 140, y: 176, w: 38, h: 182 },
    hair_side_L: { x: 334, y: 176, w: 38, h: 182 },
    hair_front: { x: 150, y: 76, w: 212, h: 130 },
  };

  const layers: Layer[] = groups.map((g, i) => {
    const b = bounds[g.id];
    assert.ok(b, `missing expected bounds for ${g.id}`);
    return { id: 'p' + i, name: g.id, ...b, texture: {} as HTMLCanvasElement };
  });
  const page: Page = { w: 512, h: 640, warnings: [], layers };
  const built = structure(page, []);
  const rig = skeleton(page, built);

  assert.deepEqual(rig.issues, []);

  // Verify real mesh posing moves head/eye layers at mid-motion and returns to rest at end.
  const leftIris = layers.find((l) => l.name === 'eye_L_iris')!;
  const rgba = new Uint8ClampedArray(leftIris.w * leftIris.h * 4).fill(255);
  const mesh = triangulate(leftIris, rgba, leftIris.w, leftIris.h, 1);
  const mid = poseMesh(mesh, leftIris, rig.bind(leftIris), sample(defaultMotion, 600), 0);
  const end = poseMesh(mesh, leftIris, rig.bind(leftIris), sample(defaultMotion, duration), 0);
  assert.notDeepEqual(mid, new Float32Array(mesh.rest));
  assert.deepEqual(end, new Float32Array(mesh.rest));
});
