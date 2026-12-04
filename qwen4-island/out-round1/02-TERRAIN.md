```js
// ---------------------------------------------------------------------------
// MODULE: TERRAIN  (owns rng, islandMask, islandHeight, ZONES)
// Analytic height field only — no geometry here.
// ---------------------------------------------------------------------------

const ZONES = {
  MOUNTAIN: { x: -22, z: -20, r: 30, h: 46 },
  VILLAGE:  { x: 10, z: -2, w: 40, d: 24, y: 8 },
  TERRACES: { x: 10, z: 10, w: 36, steps: 6, stepD: 3.2, stepH: 1.1 },
  BEACH_MASK: 0.22
};

// --- deterministic PRNG (mulberry32, seed 1337) ----------------------------
const rng = (function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
})(1337);

// --- private 2D value noise + fbm (own seed, never touches rng) ------------
const NOISE_SEED = 20240123;

function hash2(ix, iy) {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + NOISE_SEED;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function smoothstep(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function valueNoise2(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
}

// returns 0..1
function fbm2(x, y, octaves) {
  let amp = 0.5, freq = 1.0, sum = 0, norm = 0;
  const n = octaves || 4;
  for (let i = 0; i < n; i++) {
    sum += amp * valueNoise2(x * freq, y * freq);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}

function ridged2(x, y) {
  const v = valueNoise2(x, y);
  return 1 - Math.abs(2 * v - 1);
}

// --- island outline --------------------------------------------------------
const SEMI_X = 65, SEMI_Z = 47;

function islandMask(x, z) {
  const q = Math.sqrt((x / SEMI_X) * (x / SEMI_X) + (z / SEMI_Z) * (z / SEMI_Z));
  if (q > 1.6) return 0;

  // large-scale lobes/bays + finer wobble, both deterministic
  const lobes = fbm2(x * 0.0125 + 11.3, z * 0.0125 - 7.1, 3);      // 0..1
  const wobble = fbm2(x * 0.041 - 4.7, z * 0.041 + 2.9, 2);        // 0..1
  const perturb = 1 + (lobes - 0.5) * 0.30 + (wobble - 0.5) * 0.10;

  const rp = q / perturb;
  return smoothstep(1.0, 0.66, rp);   // 0 outside, smooth rise to 1 inside
}

// --- top surface height ----------------------------------------------------
function islandHeight(x, z) {
  const m = islandMask(x, z);
  if (m <= 0) return 0;

  // base plateau + gentle fbm hills (amplitude ~3 m)
  const hills = fbm2(x * 0.021 + 3.7, z * 0.021 - 5.2, 4) - 0.5;   // -0.5..0.5
  let h = 2 + 5 * m + hills * 3 * m;

  // ---- MOUNTAIN: steep rocky cone, exact peak height at its centre -------
  {
    const M = ZONES.MOUNTAIN;
    const d = Math.sqrt((x - M.x) * (x - M.x) + (z - M.z) * (z - M.z)) / M.r;
    if (d < 1) {
      const t = 1 - d;
      const blend = Math.pow(t, 0.75);                 // steep, slightly domed
      const ridge = ridged2(x * 0.055, z * 0.055);     // 0..1
      const gullies = fbm2(x * 0.11 + 21.0, z * 0.11 - 13.0, 3);
      const detail = (ridge - 0.5) * 7.0 * (t * (1 - t) * 4) + (gullies - 0.5) * 2.4 * t;
      h = h + (M.h + detail - h) * blend;
    }
  }

  // ---- VILLAGE: exact flat plateau, 5 m blend margin ---------------------
  {
    const V = ZONES.VILLAGE;
    const ox = Math.max(Math.abs(x - V.x) - V.w * 0.5, 0);
    const oz = Math.max(Math.abs(z - V.z) - V.d * 0.5, 0);
    const dist = Math.sqrt(ox * ox + oz * oz);
    const w = 1 - smoothstep(0, 5, dist);
    if (w > 0) h = h + (V.y - h) * w;
  }

  // ---- TERRACES: exact flat steps with short steep risers ----------------
  {
    const T = ZONES.TERRACES;
    const V = ZONES.VILLAGE;
    const zEnd = T.z + T.steps * T.stepD;
    if (z >= T.z && z <= zEnd + 3.0) {
      const zi = z - T.z;
      let i = Math.floor(zi / T.stepD);
      if (i >= T.steps) i = T.steps - 1;
      if (i < 0) i = 0;
      const f = Math.min(Math.max(zi - i * T.stepD, 0), T.stepD);
      const riser = 0.6;                                  // ~1.8 m run per 1.1 m drop
      const s = smoothstep(0, riser, f);
      const stepY = V.y - (i + s) * T.stepH;

      const ox = Math.max(Math.abs(x - T.x) - T.w * 0.5, 0);
      const oz = Math.max(z - zEnd, 0);
      const wx = 1 - smoothstep(0, 2.5, ox);
      const wz = 1 - smoothstep(0, 3.0, oz);
      const w = wx * wz;
      if (w > 0) h = h + (stepY - h) * w;
    }
  }

  // ---- BEACH: gentle slope down to ~0.5 m at the rim ---------------------
  {
    const bf = smoothstep(ZONES.BEACH_MASK, 0.02, m);
    if (bf > 0) {
      const rim = 0.5 + (fbm2(x * 0.06 + 8.8, z * 0.06 - 3.3, 2) - 0.5) * 0.35;
      h = h + (rim - h) * bf;
    }
  }

  return h;
}
```