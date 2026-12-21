// Pass 1: Architectural obsidian backdrop with subtle volumetric studio light
// and micro-dithering behind the particle HYPER wordmark; it flares with each power surge.

struct Uniforms {
  time: f32,
  aspect: f32,
  pointerX: f32,
  pointerY: f32,
  pointerActive: f32,
  centerY: f32,
  flash: f32,
  _pad2: f32,
}

@group(0) @binding(0) var<uniform> u: Uniforms;

fn hash12(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

@fragment
fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  // Soft backlight centered on the wordmark.
  let center = vec2f(0.5 + (u.pointerX - 0.5) * 0.06, u.centerY + (u.pointerY - 0.5) * 0.04);
  let d = (uv - center) * vec2f(u.aspect, 1.0);

  // Wide horizontal aura behind the wordmark.
  let ellip = d * vec2f(0.52, 1.35);
  let r2 = dot(ellip, ellip);
  let breath = 0.94 + 0.06 * sin(u.time * 0.7);
  let studioGlow = exp(-r2 * 7.5) * 0.032 * breath;

  // Tighter inner core along the wordmark.
  let coreEllip = d * vec2f(0.65, 3.2);
  let coreGlow = exp(-dot(coreEllip, coreEllip) * 6.5) * 0.056;

  // Subtle interactive magnetic halo under the cursor.
  let md = (uv - vec2f(u.pointerX, u.pointerY)) * vec2f(u.aspect, 1.0);
  let cursorHalo = exp(-dot(md, md) * 14.0) * 0.032 * u.pointerActive;

  // Clean fade to pure #000000 over the bottom hero copy and top edge.
  let bottomClear = smoothstep(0.92, 0.56, uv.y);
  let topClear = smoothstep(0.0, 0.12, uv.y);

  var lum = ((studioGlow + coreGlow) * (1.0 + u.flash * 1.4) + cursorHalo) * bottomClear * topClear;

  // Triangular-PDF micro-dither to eliminate 8-bit dark gradient banding.
  let n = (hash12(uv * 1600.0 + u.time * 0.37) + hash12(uv * 1600.0 - u.time * 0.29) - 1.0) * (0.65 / 255.0);
  lum = max(0.0, lum + n);

  // Cool silver-white monochrome tint on pure obsidian black.
  let col = vec3f(lum * 0.82, lum * 0.91, lum * 1.15);
  return vec4f(col, 1.0);
}
