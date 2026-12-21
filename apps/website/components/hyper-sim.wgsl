// WebGPU compute simulation for the electric HYPER wordmark.
//
//   strand 0  letters  spring-bound to the letterform, present from frame one;
//                      flashed by a travelling power surge, parted by the cursor,
//                      a few shed into the slipstream
//   strand 1  trails   sparks streaming off the letter contours
//   strand 2  tunnel   speed lines radiating from the wordmark at mixed depths
//   strand 3  dust     slow ambient depth particles
//   strand 4  arcs     lightning bolts between letter edges, into the slipstream,
//                      and from the letters to the cursor

struct SimUniforms {
  time: f32,
  dt: f32,
  aspect: f32,
  count: u32,
  pointer: vec4f, // xy = world position on the wordmark plane, zw = world velocity
  state: vec4f,   // x = pointer activity (0..1), y = edge particle count, z = first arc index, w = surge age
}

struct Home {
  a: vec4f, // xyz = home position (tunnel/dust: x = phase), w = seed
  b: vec4f, // x = strand; letters: y = edge weight, z = fill gain, w = shed seed; trails: y = rate, z = length, w = phase; flow: y = speed
}

struct Particle {
  pos: vec4f, // xyz = world position, w = luminance
  vel: vec4f, // xyz = world velocity, w = strand (integer part) + size seed (fraction)
}

@group(0) @binding(0) var<uniform> sim: SimUniforms;
@group(0) @binding(1) var<storage, read> home: array<Home>;
@group(0) @binding(2) var<storage, read_write> particles: array<Particle>;

const TAU: f32 = 6.28318530718;
const TUNNEL_SPAN: f32 = 6.0;
const FRONT_Z: f32 = 0.07;
const BOLT_PARTICLES: u32 = 96u;
const CURSOR_BOLTS: u32 = 5u;

fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

fn rnd(v: u32) -> f32 {
  return f32(pcg(v) >> 8u) / 16777216.0;
}

// Piecewise-linear noise in [-1, 1]: sharp kinks, which is what lightning wants.
fn jag(x: f32, key: u32) -> f32 {
  let cell = bitcast<u32>(i32(floor(x)));
  let lo = rnd(cell * 2654435761u + key);
  let hi = rnd((cell + 1u) * 2654435761u + key);
  return mix(lo, hi, fract(x)) * 2.0 - 1.0;
}

fn boltPoint(src: vec3f, dst: vec3f, key: u32, s: f32, crawl: f32) -> vec3f {
  let axis = dst - src;
  let len = length(axis);
  let along = axis / max(len, 1e-4);
  let side = vec3f(-along.y, along.x, 0.0);

  var offset = 0.0;
  var offsetZ = 0.0;
  var amp = 1.0;
  var freq = 3.0;
  for (var o = 0u; o < 4u; o++) {
    offset += jag(s * freq + crawl * (1.0 + f32(o)), key + o * 101u) * amp;
    offsetZ += jag(s * freq + 17.0, key + o * 211u + 57u) * amp;
    amp *= 0.5;
    freq *= 2.1;
  }

  // Both ends stay pinned; the middle wanders.
  let pin = sin(s * 3.14159265);
  return src + axis * s + side * (offset * pin * len * 0.16) + vec3f(0.0, 0.0, offsetZ * pin * len * 0.08);
}

@compute @workgroup_size(64)
fn cs_main(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= sim.count) {
    return;
  }

  let h = home[idx];
  let strand = h.b.x;
  let seed = h.a.w;
  let t = sim.time;
  let dt = clamp(sim.dt, 0.001, 0.033);
  let pointerActive = sim.state.x;
  let cursor = vec3f(sim.pointer.xy, FRONT_Z + 0.05);

  // Power surge: a front that crosses the wordmark left to right every few seconds.
  let surgeFrontX = -2.6 + sim.state.w * 9.0;
  let surgeFlash = exp(-sim.state.w * 4.0);

  var p = particles[idx];

  // ── Arcs ───────────────────────────────────────────────────────────────────
  if (strand > 3.5) {
    let edgeCount = u32(sim.state.y);
    let arcIndex = idx - u32(sim.state.z);
    let boltId = arcIndex / BOLT_PARTICLES;
    let s = f32(arcIndex % BOLT_PARTICLES) / f32(BOLT_PARTICLES - 1u);

    // Each bolt re-strikes 9 to 18 times a second with a fresh shape.
    let slotTime = t * (9.0 + 9.0 * rnd(boltId * 31u + 5u)) + rnd(boltId * 17u + 3u) * 10.0;
    let slotFrac = fract(slotTime);
    let key = pcg(boltId * 7919u + u32(floor(slotTime)) * 104729u);

    var src = home[pcg(key) % edgeCount].a.xyz;
    var dst = src;
    var power = 0.0;
    var taper = 0.45;

    if (boltId < CURSOR_BOLTS && pointerActive > 0.25) {
      // Plasma-globe behaviour: the nearest letter edges reach for the cursor.
      var best = 1e9;
      for (var c = 0u; c < 14u; c++) {
        let cand = home[pcg(key + c * 97u + 1u) % edgeCount].a.xyz;
        let d = distance(cand.xy, cursor.xy);
        if (d < best) {
          best = d;
          src = cand;
        }
      }
      dst = cursor;
      power = pointerActive * smoothstep(1.5, 0.9, best) * smoothstep(0.03, 0.12, best) * (0.55 + 0.45 * (1.0 - slotFrac));
      taper = 1.0;
    } else {
      if (boltId % 4u == 0u) {
        // Discharge into the slipstream behind the letters.
        dst = src + vec3f(
          sign(src.x) * (0.25 + 0.6 * rnd(key + 12u)),
          (rnd(key + 13u) - 0.5) * 0.5,
          (rnd(key + 14u) - 0.5) * 0.3
        );
      } else {
        // Jump a gap to another edge roughly `wantLen` away.
        let wantLen = 0.18 + 0.55 * rnd(key + 11u);
        var bestScore = 1e9;
        for (var c = 0u; c < 8u; c++) {
          let cand = home[pcg(key + c * 131u + 2u) % edgeCount].a.xyz;
          let score = abs(distance(cand.xy, src.xy) - wantLen);
          if (score < bestScore) {
            bestScore = score;
            dst = cand;
          }
        }
      }
      // Bolts fire far more often while a surge is passing.
      let alive = step(rnd(key + 21u), 0.12 + 0.36 * surgeFlash);
      power = alive * pow(1.0 - slotFrac, 1.5);
    }
    src.z = FRONT_Z;

    let crawl = slotFrac * 0.6;
    let here = boltPoint(src, dst, key, s, crawl);
    let next = boltPoint(src, dst, key, s + 1.0 / f32(BOLT_PARTICLES - 1u), crawl);

    let flicker = 0.7 + 0.6 * rnd(key + arcIndex * 13u);
    p.pos = vec4f(here, power * flicker * mix(1.0, taper, s));
    // Velocity only orients and stretches the sprite along the bolt.
    p.vel = vec4f((next - here) * 28.0, p.vel.w);
    particles[idx] = p;
    return;
  }

  // ── Speed trails ───────────────────────────────────────────────────────────
  if (strand > 0.5 && strand < 1.5) {
    let rate = h.b.y;
    let len = h.b.z;
    let along = fract(h.b.w + t * rate);
    let angle = TAU * seed;
    let scatter = vec2f(cos(angle), sin(angle));
    let dir = normalize(h.a.xy * vec2f(0.8, 1.5) + scatter * (0.95 - 0.65 * len) + vec2f(0.001));
    let ray = vec3f(dir, 0.14) * len;
    let q = h.a.xyz + ray * along;
    let trailLum = pow(1.0 - along, 1.5) * smoothstep(0.0, 0.09, along)
      * (0.35 + 1.1 * rnd(idx)) * (1.0 + surgeFlash);
    p.pos = vec4f(q, trailLum);
    p.vel = vec4f(ray * rate, p.vel.w);
    particles[idx] = p;
    return;
  }

  // ── Wind tunnel streaks and dust ───────────────────────────────────────────
  if (strand > 1.5) {
    let speed = h.b.y;
    let travel = fract(h.a.x + t * speed / (2.0 * TUNNEL_SPAN));
    let side = select(-1.0, 1.0, idx % 2u == 0u);
    let slope = h.a.y * 0.22;
    var q = vec3f(side * TUNNEL_SPAN * travel, h.a.y * 0.55 + slope * TUNNEL_SPAN * travel, h.a.z);
    q.y += 0.035 * sin(t * 0.6 + seed * 40.0 + q.x * 0.8);

    // Streamlines bend around the cursor.
    let away = q - cursor;
    let bend = exp(-dot(away, away) / 0.3) * pointerActive;
    q += vec3f(normalize(away.xy + vec2f(1e-4, 1e-4)) * bend * 0.22, 0.0);

    let endFade = smoothstep(0.0, 0.08, travel) * smoothstep(1.0, 0.92, travel);
    var flowLum = (0.2 + 0.8 * seed * seed) * endFade * (1.0 + surgeFlash) + bend * 0.8;
    if (strand > 2.5) {
      flowLum = (0.16 + 0.12 * sin(t * (1.0 + seed * 2.0) + seed * 30.0)) * endFade;
    }

    p.pos = vec4f(q, flowLum);
    p.vel = vec4f(vec3f(side, slope, 0.0) * speed * 0.5, p.vel.w);
    particles[idx] = p;
    return;
  }

  // ── Letter particles ───────────────────────────────────────────────────────
  let homePos = h.a.xyz;
  let edge = h.b.y;
  let shed = h.b.w;

  var pos = p.pos.xyz;
  var vel = p.vel.xyz;
  var lum = p.pos.w;

  // Slanted coordinate so effects follow the italic lean.
  let slantX = homePos.x - homePos.y * 0.2;

  // Surge: a hard front with an afterglow behind it.
  let behind = surgeFrontX - slantX;
  let front = exp(-behind * behind * 60.0);
  let pulse = select(front, exp(-behind * 0.32), behind > 0.0);

  let wave = sin(slantX * 2.4 - t * 1.25);
  var goal = homePos + vec3f(0.0, 0.0, 0.03 * wave);
  goal += vec3f(0.0, 0.012 * sin(seed * 400.0 + t * 90.0), 0.1) * pulse;

  var acc = (goal - pos) * 30.0;

  // Sparks: some particles are thrown ahead of the surge front and snap back.
  acc += vec3f(9.0, 0.0, 4.0) * front * step(0.85, shed);

  // Cursor: the letterform parts and swirls around the pointer, then re-forms.
  var cursorEnergy = 0.0;
  if (pointerActive > 0.005) {
    let away = pos - cursor;
    let distSq = dot(away, away) + 0.012;
    let falloff = exp(-distSq / 0.2) * pointerActive;
    if (falloff > 0.002) {
      let dir = away * inverseSqrt(distSq);
      let pointerSpeed = length(sim.pointer.zw);
      let swirl = vec3f(-dir.y, dir.x, 0.4 * sin(t * 2.0 + seed * TAU));
      acc += (dir * (7.0 + pointerSpeed * 3.0) + swirl * 5.0 + vec3f(sim.pointer.zw, 0.0) * 2.2) * falloff;
      cursorEnergy = falloff * (0.8 + min(pointerSpeed * 1.2, 1.4));
    }
  }

  // Shedding: spare particles periodically let go and ride the slipstream.
  let shedPhase = fract(t / (4.5 + 5.0 * seed) + shed * 31.0);
  let isShedder = shed < 0.2 && t > 1.0;
  let flying = isShedder && shedPhase < 0.4;
  var damping = 7.0;

  if (flying) {
    let wind = vec3f(
      sign(homePos.x) * (1.8 + 2.4 * seed),
      0.35 * sin(pos.x * 2.1 + t * 0.9 + seed * 20.0),
      0.5 * cos(pos.x * 1.7 - t * 0.7 + seed * 10.0)
    );
    acc = (wind - vel) * 2.4;
    damping = 0.4;
  }

  vel = (vel + acc * dt) * exp(-damping * dt);
  pos += vel * dt;

  // Current: bright packets racing along the contours, a fast shimmer in the fill.
  let packet = smoothstep(0.3, 0.9, jag(slantX * 3.0 + homePos.y * 2.0 - t * 5.0, 977u)) * step(0.01, edge);
  let shimmer = 0.97 + 0.03 * sin(slantX * 6.0 - t * 2.4);
  let silver = 0.62 + homePos.y * 0.2 + 0.08 * smoothstep(0.26, 0.37, -homePos.y);
  let baseLum = mix(silver, 1.0, clamp(edge, 0.0, 1.0)) * h.b.z;

  var desiredLum = baseLum * shimmer + packet * 0.5 + pulse * 0.9 + cursorEnergy * 1.2 + min(length(vel) * 0.12, 0.8);
  if (flying) {
    desiredLum = (baseLum * 0.9 + 0.3) * pow(1.0 - shedPhase / 0.4, 1.4);
  }
  lum = mix(lum, desiredLum, clamp(dt * 10.0, 0.0, 1.0));

  // A shed particle that finished its flight rejoins the letter from behind.
  if (isShedder && !flying && abs(pos.x - homePos.x) > 0.9) {
    pos = homePos - vec3f(0.0, 0.0, 0.1);
    vel = vec3f(0.0);
    lum = 0.0;
  }

  p.pos = vec4f(pos, lum);
  p.vel = vec4f(vel, p.vel.w);
  particles[idx] = p;
}
