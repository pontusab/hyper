struct Uniforms {
  width: f32,
  height: f32,
  silver: f32,
  press: f32,
  lightX: f32,
  lightY: f32,
  proximity: f32,
  pulse: f32,
}

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var studio: texture_2d<f32>;
@group(0) @binding(2) var studioSampler: sampler;

fn hash(p: vec2f) -> f32 {
  var q = fract(p.xyx * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

// Each cut follows a row, but varies in depth along its length. Keep these
// coordinates in material space: the light moves, the scratches don't.
fn cut(p: vec2f) -> f32 {
  let i = floor(p);
  return mix(hash(i), hash(i + vec2f(1, 0)), smoothstep(0.0, 1.0, fract(p.x))) - 0.5;
}

// Equirectangular studio radiance. Horizontal brushing spreads reflected
// light vertically. Integrate in linear HDR before compressing highlights.
fn reflection(r: vec3f, roughness: f32) -> f32 {
  let uv = vec2f(
    0.555 + atan2(r.x, r.z) * 0.159155,
    0.5 - asin(clamp(r.y, -1.0, 1.0)) * 0.31831,
  );
  let dy = vec2f(0, roughness / 64.0);
  var light = textureSampleLevel(studio, studioSampler, uv, 0.0).r * 0.4;
  light += textureSampleLevel(studio, studioSampler, uv + dy, 0.0).r * 0.24;
  light += textureSampleLevel(studio, studioSampler, uv - dy, 0.0).r * 0.24;
  light += textureSampleLevel(studio, studioSampler, uv + 2.0 * dy, 0.0).r * 0.06;
  light += textureSampleLevel(studio, studioSampler, uv - 2.0 * dy, 0.0).r * 0.06;
  return light;
}

fn filament(x: f32, seed: f32) -> f32 {
  let p = vec2f(floor(x), seed);
  return mix(hash(p), hash(p + vec2f(1, 0)), fract(x)) - 0.5;
}

// A short discharge travels to the contact point, then extinguishes.
fn spark(p: vec2f, size: vec2f, grain: f32) -> f32 {
  let t = u.pulse;
  let y = select(p.y, size.y - p.y, u.lightY > 0.5);
  if (t >= 1.0 || y > 9.0) { return 0.0; }
  let contact = clamp(u.lightX, 0.16, 0.84) * size.x;
  let x = p.x - mix(size.x - contact, contact, smoothstep(0.0, 0.8, t));
  let seed = floor(t * 8.0);
  let kink = 3.2 * filament(x / 7.0, seed) + 1.6 * filament(x / 2.4, seed + 11.0);
  let d = abs(y - 1.8 - kink);
  let power = sin(3.14159 * t) * exp(-x * x / 570.0);
  return power * (0.82 * exp(-d * d * 2.4) + (0.14 + grain * 0.1) * exp(-d * 0.5));
}

@fragment
fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
  let size = vec2f(u.width, u.height);
  let p = uv * size;
  let offset = (uv - 0.5) * vec2f(1, -1);
  let edge = min(p, size - p);
  // Measure the bevel, seam and edge highlight in half-pixel units.
  let depth = min(edge.x, edge.y) * 2.0;
  let miter = smoothstep(-0.42, 0.42, edge.y - edge.x);
  let outward = normalize(vec2f(miter, 1.0 - miter) * sign(offset) + 0.00001);
  let bevel = 1.0 - smoothstep(1.35, 2.35, depth);

  let fine = cut(p * vec2f(0.073, 2.0));
  let grain = cut(p * vec2f(0.029, 1.01)) * 0.55 + fine * 0.45;
  let tooth = hash(floor(p * 2.0)) - 0.5;
  let slope = vec2f(tooth * 0.008, grain * 0.057 + tooth * 0.012);
  let crown = offset * vec2f(0.36, 0.13);
  let n = normalize(vec3f(mix(crown + slope, outward * 0.83, bevel), 1.0));

  // Rotate the entire reflected scene together, including the cut edges.
  let pointer = (vec2f(u.lightX, u.lightY) - 0.5) * vec2f(1, -1);
  let view = normalize(vec3f(-offset * vec2f(0.31, 0.14) - pointer * u.proximity * 0.46, 1.0));
  let r = reflect(-view, n);
  let pitch = 0.29 - 0.085 * u.press;
  let tilted = vec3f(r.x, r.y * cos(pitch) + r.z * sin(pitch), r.z * cos(pitch) - r.y * sin(pitch));
  let ray = vec3f(tilted.x * 0.97 + tilted.y * 0.243, tilted.y * 0.97 - tilted.x * 0.243, tilted.z);
  let radiance = reflection(ray, mix(2.65 + grain, 0.2, bevel));
  let highlight = radiance / (radiance + 3.4);

  // Satin face, polished rim. Keep the dark finish's highlights below the
  // white lettering and confine the highest contrast to the polished edges.
  let sheen = highlight * (0.94 + grain * 0.18);
  let fill = 0.5 + offset.y * 0.66 - offset.x * 0.25;
  let silver = 0.63 + fill * 0.13 + sheen * 0.28;
  let graphite = 0.073 + fill * 0.088 + sheen * 0.175;
  var face = mix(graphite, silver, u.silver) + grain * 0.06 + tooth * 0.019;
  face *= 1.0 - 0.065 * u.press;

  let towardsLight = dot(outward, normalize(vec2f(-0.34, 1.0) + pointer * u.proximity));
  let cutLight = 0.5 + towardsLight * 0.38 + 0.12 * sin(uv.x * 9.0 + pointer.x * 3.0);
  let rim = mix(0.09, 0.21, u.silver) + cutLight * mix(0.37, 0.63, u.silver) + highlight * 0.54;
  var lum = mix(face, rim, bevel);
  let seam = depth - 2.15;
  lum -= 0.095 * exp(-seam * seam * 6.0);
  lum += (0.25 + highlight * 0.5) * exp(-depth * depth * 1.6);
  lum += spark(p, size, grain);
  return vec4f(vec3f(clamp(lum, 0.0, 1.0)), 1.0);
}
