// Perspective particle renderer for the electric HYPER wordmark: dense letter
// sprites, velocity-stretched speed lines, and sharp lightning arcs with glow.
// Dark mode uses additive light on obsidian; light mode subtracts warm carbon
// & cobalt ink from archival paper.

struct RenderUniforms {
  time: f32,
  aspect: f32,
  camYaw: f32,
  camPitch: f32,
  viewportW: f32,
  viewportH: f32,
  camDist: f32,
  yOffset: f32,
  sizeScale: f32,
  markHalf: f32, // half height of the wordmark in NDC
  lightMode: f32,
  _pad2: f32,
}

struct Particle {
  pos: vec4f, // xyz = world position, w = luminance
  vel: vec4f, // xyz = world velocity, w = strand (integer part) + size seed (fraction)
}

@group(0) @binding(0) var<uniform> u: RenderUniforms;
@group(0) @binding(1) var<storage, read> particles: array<Particle>;

struct VsOut {
  @builtin(position) position: vec4f,
  @location(0) local: vec2f,
  @location(1) intensity: f32,
  @location(2) softness: f32,
  @location(3) coolTint: f32,
}

const FOCAL: f32 = 1.68;
const FRONT_Z: f32 = 0.07;

fn rotateCamera(p: vec3f, yaw: f32, pitch: f32) -> vec3f {
  let cy = cos(yaw);
  let sy = sin(yaw);
  let p1 = vec3f(p.x * cy + p.z * sy, p.y, -p.x * sy + p.z * cy);

  let cp = cos(pitch);
  let sp = sin(pitch);
  return vec3f(p1.x, p1.y * cp - p1.z * sp, p1.y * sp + p1.z * cp);
}

fn projectPoint(worldPos: vec3f) -> vec3f {
  let view = rotateCamera(worldPos, u.camYaw, u.camPitch);
  let zCam = u.camDist - view.z;
  let invZ = FOCAL / max(zCam, 0.25);
  return vec3f((view.x * invZ) / u.aspect, view.y * invZ + u.yOffset, zCam);
}

@vertex
fn vs_main(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> VsOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0),
    vec2f( 1.0, -1.0),
    vec2f(-1.0,  1.0),
    vec2f(-1.0,  1.0),
    vec2f( 1.0, -1.0),
    vec2f( 1.0,  1.0),
  );
  let corner = corners[vid];

  let p = particles[iid];
  let worldPos = p.pos.xyz;
  let lum = p.pos.w;
  let worldVel = p.vel.xyz;
  let strandSeed = p.vel.w;
  let strand = floor(strandSeed);
  let sizeSeed = fract(strandSeed);

  let proj = projectPoint(worldPos);
  let projNext = projectPoint(worldPos + worldVel * 0.028);
  let zCam = proj.z;

  // Depth of field focused on the front face of the letters.
  var blur = clamp(abs(zCam - (u.camDist - FRONT_Z)) * 0.55, 0.0, 1.0);

  var basePx = 1.0;
  var streakMax = 24.0;
  var streakGain = 1.35;
  var gain = 1.0;

  if (strand < 0.5) {
    // Letters: contour sprites are small and crisp, fill sprites overlap into a solid.
    let fill = step(0.5, sizeSeed);
    basePx = mix(1.05, 2.85, fill) * u.sizeScale;
    gain = mix(1.7, 0.75, fill);
  } else if (strand < 1.5) {
    // Speed trails.
    basePx = max(0.65, (0.8 + sizeSeed * 0.85) * u.sizeScale);
    streakMax = 34.0;
    streakGain = 1.3;
    gain = 1.12;
  } else if (strand < 2.5) {
    // Wind tunnel streaks.
    basePx = (0.7 + sizeSeed * 0.6) * u.sizeScale;
    streakMax = 120.0;
    streakGain = 2.0;
    gain = 0.28;
  } else if (strand < 3.5) {
    // Dust.
    basePx = 1.2 + sizeSeed * 1.4;
    streakMax = 6.0;
    gain = 0.35;
  } else if (sizeSeed > 0.8) {
    // Arc glow: every fifth arc particle is a wide soft halo.
    basePx = 2.4 * u.sizeScale;
    streakMax = 0.0;
    gain = 0.5;
    blur = 1.0;
  } else {
    // Arc core: always razor sharp.
    basePx = 0.95 * u.sizeScale;
    streakMax = 16.0;
    gain = 2.6;
    blur = 0.0;
  }
  basePx *= 1.0 + blur * 2.6;

  // Velocity-aligned stretch in screen space.
  let screenDelta = vec2f(
    (projNext.x - proj.x) * 0.5 * u.viewportW,
    (projNext.y - proj.y) * 0.5 * u.viewportH,
  );
  let speedPx = length(screenDelta);
  let dir = select(vec2f(1.0, 0.0), screenDelta / max(speedPx, 1e-4), speedPx > 0.2);
  let perp = vec2f(-dir.y, dir.x);

  let alongPx = basePx + min(speedPx * streakGain, streakMax);
  let acrossPx = basePx * mix(1.0, 0.7, clamp(speedPx * 0.12, 0.0, 1.0));

  let pxOffset = dir * (corner.x * alongPx) + perp * (corner.y * acrossPx);
  let ndcOffset = vec2f(
    (pxOffset.x * 2.0) / max(u.viewportW, 1.0),
    (pxOffset.y * 2.0) / max(u.viewportH, 1.0),
  );

  // Defocused and stretched particles spread their energy over a larger area.
  let areaNorm = 1.0 / (1.0 + blur * blur * 2.8);
  let stretchNorm = mix(1.0, basePx / alongPx, 0.5);
  let depthFade = clamp(1.0 - (zCam - u.camDist) * 0.45, 0.25, 1.25);

  // Keep the copy below the wordmark and the screen edges clean.
  let bottomFade = smoothstep(u.yOffset - u.markHalf * 2.6, u.yOffset - u.markHalf * 1.25, proj.y);
  let topFade = smoothstep(1.0, 0.8, proj.y);
  let sideFade = smoothstep(1.1, 0.9, abs(proj.x));

  var out: VsOut;
  out.position = vec4f(proj.xy + ndcOffset, 0.0, 1.0);
  out.local = corner;
  out.intensity = lum * gain * areaNorm * stretchNorm * depthFade * bottomFade * topFade * sideFade;
  out.softness = blur;
  out.coolTint = clamp((lum - 0.65) * 0.7, 0.0, 1.0);
  return out;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4f {
  let r2 = dot(in.local, in.local);
  if (r2 > 1.0) {
    discard;
  }

  let sharpCore = exp(-r2 * 5.8);
  let softBokeh = smoothstep(1.0, 0.15, r2) * 0.65 + exp(-r2 * 2.2) * 0.35;
  let profile = mix(sharpCore, softBokeh, in.softness);

  let alpha = in.intensity * profile;

  if (u.lightMode > 0.5) {
    // Subtractive ink absorption on warm paper (#f4f2ed): rich carbon ink for the
    // letter body, shifting subtly toward electric cobalt on the hottest sparks.
    let charcoalAbsorb = vec3f(0.95, 0.94, 0.92);
    let cobaltAbsorb = vec3f(0.94, 0.72, 0.24);
    let absorb = mix(charcoalAbsorb, cobaltAbsorb, in.coolTint * 0.7) * (alpha * 1.25);
    return vec4f(absorb, 0.0);
  }

  // Neutral silver with a slightly cold white on the brightest sparks.
  let col = mix(vec3f(0.92, 0.93, 0.95), vec3f(0.94, 0.97, 1.0), in.coolTint) * alpha;
  return vec4f(col, alpha);
}
