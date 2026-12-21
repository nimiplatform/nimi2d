export const SAMPLE_CHARACTER_NAME = '示例角色.svg';

// Built-in layered SVG character authored directly for Studio's SVG rig pipeline.
// Every layer uses canonical naming so guests can play, edit, rebind, and export
// GLB / NRIG / SVG locally without signing in or calling any model.
export const SAMPLE_CHARACTER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 640" width="512" height="640">
  <defs>
    <linearGradient id="hairGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2c3950" />
      <stop offset="100%" stop-color="#1c2536" />
    </linearGradient>
    <linearGradient id="hairFrontGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#364662" />
      <stop offset="100%" stop-color="#233046" />
    </linearGradient>
    <linearGradient id="skinGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fde8d8" />
      <stop offset="100%" stop-color="#f6d4be" />
    </linearGradient>
    <linearGradient id="coatGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#3b5e59" />
      <stop offset="100%" stop-color="#263f3c" />
    </linearGradient>
    <linearGradient id="shirtGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f3f5f7" />
      <stop offset="100%" stop-color="#d7dee5" />
    </linearGradient>
    <linearGradient id="irisGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#284c59" />
      <stop offset="65%" stop-color="#4e948c" />
      <stop offset="100%" stop-color="#9adbc7" />
    </linearGradient>
  </defs>

  <g id="hair_back">
    <path d="M132 232 C122 124 184 62 256 62 C328 62 390 124 380 232 C388 338 378 442 356 508 C322 522 190 522 156 508 C134 442 124 338 132 232 Z" fill="url(#hairGrad)" stroke="#151b28" stroke-width="4" stroke-linejoin="round" />
  </g>

  <g id="sleeve_R">
    <path d="M168 386 C132 398 106 444 96 520 C92 554 96 588 108 612 L176 612 C180 554 186 488 192 426 Z" fill="url(#coatGrad)" stroke="#1a2c29" stroke-width="4" stroke-linejoin="round" />
    <path d="M104 584 L175 588 L173 612 L108 612 Z" fill="#a1e2c7" stroke="#1a2c29" stroke-width="3" stroke-linejoin="round" />
  </g>

  <g id="sleeve_L">
    <path d="M344 386 C380 398 406 444 416 520 C420 554 416 588 404 612 L336 612 C332 554 326 488 320 426 Z" fill="url(#coatGrad)" stroke="#1a2c29" stroke-width="4" stroke-linejoin="round" />
    <path d="M408 584 L337 588 L339 612 L404 612 Z" fill="#a1e2c7" stroke="#1a2c29" stroke-width="3" stroke-linejoin="round" />
  </g>

  <g id="arm_R">
    <path d="M116 604 C112 622 120 634 138 634 C156 634 166 622 164 604 Z" fill="url(#skinGrad)" stroke="#9a725e" stroke-width="3" stroke-linejoin="round" />
  </g>

  <g id="arm_L">
    <path d="M348 604 C346 622 356 634 374 634 C392 634 400 622 396 604 Z" fill="url(#skinGrad)" stroke="#9a725e" stroke-width="3" stroke-linejoin="round" />
  </g>

  <g id="body_torso">
    <path d="M168 386 C200 374 226 368 256 368 C286 368 312 374 344 386 L354 624 L158 624 Z" fill="url(#coatGrad)" stroke="#1a2c29" stroke-width="4" stroke-linejoin="round" />
    <path d="M216 376 L296 376 L284 624 L228 624 Z" fill="url(#shirtGrad)" />
    <path d="M216 376 L256 474 L296 376" fill="none" stroke="#1a2c29" stroke-width="3.5" stroke-linejoin="round" />
    <circle cx="256" cy="508" r="5" fill="#a1e2c7" stroke="#1a2c29" stroke-width="2" />
    <circle cx="256" cy="548" r="5" fill="#a1e2c7" stroke="#1a2c29" stroke-width="2" />
  </g>

  <g id="neck">
    <path d="M230 314 L282 314 L286 392 C272 406 240 406 226 392 Z" fill="#efc7b0" stroke="#9a725e" stroke-width="3" stroke-linejoin="round" />
    <path d="M232 326 C246 340 266 340 280 326 L282 346 C266 356 246 356 230 346 Z" fill="#dfa98f" fill-opacity="0.65" />
  </g>

  <g id="collar">
    <path d="M222 368 L194 404 L244 434 L256 402 Z" fill="#f5f7f9" stroke="#1a2c29" stroke-width="3.5" stroke-linejoin="round" />
    <path d="M290 368 L318 404 L268 434 L256 402 Z" fill="#f5f7f9" stroke="#1a2c29" stroke-width="3.5" stroke-linejoin="round" />
    <path d="M244 408 L256 456 L268 408 Z" fill="#a1e2c7" stroke="#1a2c29" stroke-width="3" stroke-linejoin="round" />
  </g>

  <g id="ear_R">
    <ellipse cx="160" cy="248" rx="14" ry="22" fill="url(#skinGrad)" stroke="#9a725e" stroke-width="3" />
  </g>

  <g id="ear_L">
    <ellipse cx="352" cy="248" rx="14" ry="22" fill="url(#skinGrad)" stroke="#9a725e" stroke-width="3" />
  </g>

  <g id="face_base">
    <path d="M166 196 C166 132 204 102 256 102 C308 102 346 132 346 196 C346 266 322 308 286 328 C268 338 244 338 226 328 C190 308 166 266 166 196 Z" fill="url(#skinGrad)" stroke="#9a725e" stroke-width="3.5" stroke-linejoin="round" />
  </g>

  <g id="blush">
    <ellipse cx="196" cy="272" rx="16" ry="8" fill="#f29b9b" fill-opacity="0.38" />
    <ellipse cx="316" cy="272" rx="16" ry="8" fill="#f29b9b" fill-opacity="0.38" />
  </g>

  <g id="nose">
    <path d="M256 254 L252 268 L260 270" fill="none" stroke="#b68771" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
  </g>

  <g id="eye_R_sclera">
    <ellipse cx="209" cy="238" rx="25" ry="14" fill="#ffffff" stroke="#c8ced6" stroke-width="1.5" />
  </g>

  <g id="eye_R_iris">
    <ellipse cx="210" cy="238" rx="12" ry="12" fill="url(#irisGrad)" stroke="#1b303a" stroke-width="2" />
    <circle cx="210" cy="239" r="5" fill="#182530" />
  </g>

  <g id="eye_R_highlight">
    <circle cx="205" cy="233" r="3.5" fill="#ffffff" />
    <circle cx="215" cy="243" r="1.8" fill="#e6fff6" />
  </g>

  <g id="eye_R_lash">
    <path d="M182 236 C190 220 226 220 235 234" fill="none" stroke="#1d2432" stroke-width="4.5" stroke-linecap="round" />
    <path d="M188 250 C200 253 218 253 230 249" fill="none" stroke="#6f5852" stroke-width="2" stroke-linecap="round" />
  </g>

  <g id="eye_R_closed" opacity="0">
    <path d="M184 240 C196 248 222 248 234 240" fill="none" stroke="#1d2432" stroke-width="4" stroke-linecap="round" />
  </g>

  <g id="eye_L_sclera">
    <ellipse cx="303" cy="238" rx="25" ry="14" fill="#ffffff" stroke="#c8ced6" stroke-width="1.5" />
  </g>

  <g id="eye_L_iris">
    <ellipse cx="302" cy="238" rx="12" ry="12" fill="url(#irisGrad)" stroke="#1b303a" stroke-width="2" />
    <circle cx="302" cy="239" r="5" fill="#182530" />
  </g>

  <g id="eye_L_highlight">
    <circle cx="297" cy="233" r="3.5" fill="#ffffff" />
    <circle cx="307" cy="243" r="1.8" fill="#e6fff6" />
  </g>

  <g id="eye_L_lash">
    <path d="M277 234 C286 220 322 220 330 236" fill="none" stroke="#1d2432" stroke-width="4.5" stroke-linecap="round" />
    <path d="M282 249 C294 253 312 253 324 250" fill="none" stroke="#6f5852" stroke-width="2" stroke-linecap="round" />
  </g>

  <g id="eye_L_closed" opacity="0">
    <path d="M278 240 C290 248 316 248 328 240" fill="none" stroke="#1d2432" stroke-width="4" stroke-linecap="round" />
  </g>

  <g id="brow_R">
    <path d="M186 212 C198 205 218 206 232 212" fill="none" stroke="#2c3950" stroke-width="3.5" stroke-linecap="round" />
  </g>

  <g id="brow_L">
    <path d="M280 212 C294 206 314 205 326 212" fill="none" stroke="#2c3950" stroke-width="3.5" stroke-linecap="round" />
  </g>

  <g id="mouth_closed">
    <path d="M238 292 C248 299 264 299 274 292" fill="none" stroke="#995b58" stroke-width="3.2" stroke-linecap="round" />
  </g>

  <g id="mouth_open" opacity="0">
    <path d="M239 288 C249 284 263 284 273 288 C272 303 265 310 256 310 C247 310 240 303 239 288 Z" fill="#9a444d" stroke="#78343c" stroke-width="2.5" stroke-linejoin="round" />
    <path d="M243 289 C251 287 261 287 269 289 L267 294 L245 294 Z" fill="#fff7f5" />
    <ellipse cx="256" cy="304" rx="9" ry="4.5" fill="#d9757e" />
  </g>

  <g id="hair_side_R">
    <path d="M168 176 C144 214 140 286 154 358 C164 342 174 304 176 254 C178 220 176 194 168 176 Z" fill="url(#hairFrontGrad)" stroke="#151b28" stroke-width="3.5" stroke-linejoin="round" />
  </g>

  <g id="hair_side_L">
    <path d="M344 176 C368 214 372 286 358 358 C348 342 338 304 336 254 C334 220 336 194 344 176 Z" fill="url(#hairFrontGrad)" stroke="#151b28" stroke-width="3.5" stroke-linejoin="round" />
  </g>

  <g id="hair_front">
    <path d="M150 200 C150 118 198 76 256 76 C314 76 362 118 362 200 C346 172 334 162 320 198 C312 164 294 156 276 204 C264 168 250 162 238 206 C224 166 206 164 192 198 C180 166 166 174 150 200 Z" fill="url(#hairFrontGrad)" stroke="#151b28" stroke-width="3.5" stroke-linejoin="round" />
  </g>
</svg>
`;

export function sampleArtworkBytes(): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(SAMPLE_CHARACTER_SVG);
  const buffer = new ArrayBuffer(encoded.byteLength);
  const bytes = new Uint8Array(buffer);
  bytes.set(encoded);
  return bytes;
}
