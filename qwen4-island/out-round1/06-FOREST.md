```js
// ---------------------------------------------------------------------------
// MODULE: FOREST  (uses rng, islandMask, islandHeight, ZONES, scene)
// Dense low-poly vegetation + rocks: broadleaf trees, conifers, boulders,
// beach rocks, grass tufts, shrubs. All instanced.
// ---------------------------------------------------------------------------

// ---- private deterministic noise (does NOT consume rng) -------------------
function foHashInt(n) {
  n = Math.imul(n ^ (n >>> 15), 2246822519);
  n = Math.imul(n ^ (n >>> 13), 3266489917);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}
function foHash2(ix, iy) {
  return foHashInt(Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + 5551);
}
function foNoise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = foHash2(ix, iy), b = foHash2(ix + 1, iy);
  const c = foHash2(ix, iy + 1), d = foHash2(ix + 1, iy + 1);
  return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
}
function foFbm(x, y, oct) {
  let amp = 0.5, f = 1, sum = 0, norm = 0;
  for (let i = 0; i < (oct || 3); i++) { sum += amp * foNoise(x * f, y * f); norm += amp; amp *= 0.5; f *= 2.03; }
  return sum / norm;
}
const foSstep = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

// ---- 1. placement helper --------------------------------------------------
const VZ_ = ZONES.VILLAGE, TZ_ = ZONES.TERRACES, MZ_ = ZONES.MOUNTAIN;
const terrZEnd = TZ_.z + TZ_.steps * TZ_.stepD;

function isFree(x, z) {
  if (islandMask(x, z) <= ZONES.BEACH_MASK + 0.05) return false;
  // village rectangle + 3 m margin
  if (Math.abs(x - VZ_.x) < VZ_.w * 0.5 + 3 && Math.abs(z - VZ_.z) < VZ_.d * 0.5 + 3) return false;
  // terrace rectangle + 3 m margin
  if (Math.abs(x - TZ_.x) < TZ_.w * 0.5 + 3 && z > TZ_.z - 3 && z < terrZEnd + 3) return false;
  // never on the high mountain
  const dm = Math.hypot(x - MZ_.x, z - MZ_.z);
  if (dm < MZ_.r * 1.05 && islandHeight(x, z) > 20) return false;
  return true;
}
function isFreeLoose(x, z) { // grass tufts may also sit on the sand rim
  if (islandMask(x, z) <= 0.05) return false;
  if (Math.abs(x - VZ_.x) < VZ_.w * 0.5 + 1 && Math.abs(z - VZ_.z) < VZ_.d * 0.5 + 1) return false;
  if (Math.abs(x - TZ_.x) < TZ_.w * 0.5 + 1 && z > TZ_.z - 1 && z < terrZEnd + 1) return false;
  return true;
}

// clumping density field: strong east flank + west/south-west flank, with clearings
function foTreeWeight(x, z) {
  const east = foSstep(16, 42, x);
  const west = foSstep(16, 42, -x) * (0.45 + 0.55 * foSstep(-8, -38, z));
  const flank = Math.max(east, west * 0.95);
  const clump = foFbm(x * 0.028 + 4.1, z * 0.028 - 2.3, 3);
  const clumpW = 0.12 + 1.0 * foSstep(0.34, 0.72, clump);
  const scatter = 0.055;                       // occasional trees elsewhere
  return Math.min(1, Math.max(scatter, flank * clumpW * 1.15));
}

function foSample(maxTries, weightFn, freeFn) {
  const ok = freeFn || isFree;
  for (let i = 0; i < maxTries; i++) {
    const x = (rng() * 2 - 1) * 66;
    const z = (rng() * 2 - 1) * 48;
    if (!ok(x, z)) continue;
    if (!weightFn || rng() < weightFn(x, z)) return { x, z };
  }
  return null;
}

// ---- colours --------------------------------------------------------------
const CAN_A = new THREE.Color(0x2f5a1e), CAN_B = new THREE.Color(0x4c7d2a);
const CON_A = new THREE.Color(0x24492b), CON_B = new THREE.Color(0x2f5d34);
const TRUNK_A = new THREE.Color(0x5a3f26), TRUNK_B = new THREE.Color(0x74522f);
const BLADE_A = new THREE.Color(0x9dbb45), BLADE_B = new THREE.Color(0xc7cf5c);
const SHRUB_A = new THREE.Color(0x27501f), SHRUB_B = new THREE.Color(0x3c6b28);
const ROCK_A = new THREE.Color(0x8f8a80), ROCK_B = new THREE.Color(0xc3bfb4);
const _fc = new THREE.Color();

const _fo = new THREE.Object3D();

// ===========================================================================
// 2a. BROADLEAF TREES  (~1800) — one trunk mesh + one canopy-blob mesh
// ===========================================================================
const foTrees = [];
for (let i = 0; i < 1800; i++) {
  const p = foSample(45, foTreeWeight);
  if (!p) continue;
  const s = 1.2 + rng() * 2.3;
  const nB = rng() < 0.45 ? 3 : 2;
  const blobs = [];
  for (let b = 0; b < nB; b++) {
    const a = rng() * Math.PI * 2;
    const r = b === 0 ? 0 : s * (0.16 + rng() * 0.2);
    blobs.push({
      ox: Math.cos(a) * r,
      oz: Math.sin(a) * r,
      oy: (b === 0 ? 0.62 + rng() * 0.12 : 0.34 + rng() * 0.34) * s,
      rad: s * (b === 0 ? 0.62 + rng() * 0.16 : 0.42 + rng() * 0.16),
      sq: 0.72 + rng() * 0.2,
      rot: rng() * Math.PI * 2
    });
  }
  foTrees.push({
    x: p.x, z: p.z, s,
    trunkH: s * (0.62 + rng() * 0.2),
    trunkR: s * (0.115 + rng() * 0.05),
    ry: rng() * Math.PI * 2,
    tint: rng(),
    blobs
  });
}

const trunkGeo = new THREE.CylinderGeometry(0.72, 1.0, 1, 5, 1);
trunkGeo.translate(0, 0.5, 0);
const trunkMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 1.0 });
const trunkMesh = new THREE.InstancedMesh(trunkGeo, trunkMat, foTrees.length);
trunkMesh.castShadow = true; trunkMesh.receiveShadow = true;
for (let i = 0; i < foTrees.length; i++) {
  const t = foTrees[i];
  _fo.position.set(t.x, islandHeight(t.x, t.z) - 0.15, t.z);
  _fo.rotation.set(0, t.ry, 0);
  _fo.scale.set(t.trunkR, t.trunkH, t.trunkR);
  _fo.updateMatrix();
  trunkMesh.setMatrixAt(i, _fo.matrix);
  _fc.copy(TRUNK_A).lerp(TRUNK_B, t.tint);
  trunkMesh.setColorAt(i, _fc);
}
trunkMesh.instanceMatrix.needsUpdate = true;
if (trunkMesh.instanceColor) trunkMesh.instanceColor.needsUpdate = true;
scene.add(trunkMesh);

let canopyCount = 0;
for (let i = 0; i < foTrees.length; i++) canopyCount += foTrees[i].blobs.length;
const canopyGeo = new THREE.IcosahedronGeometry(1, 0);
const canopyMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 1.0 });
const canopyMesh = new THREE.InstancedMesh(canopyGeo, canopyMat, canopyCount);
canopyMesh.castShadow = true; canopyMesh.receiveShadow = true;
{
  let k = 0;
  for (let i = 0; i < foTrees.length; i++) {
    const t = foTrees[i];
    const gy = islandHeight(t.x, t.z) - 0.15;
    for (let b = 0; b < t.blobs.length; b++) {
      const bl = t.blobs[b];
      _fo.position.set(t.x + bl.ox, gy + t.trunkH + bl.oy, t.z + bl.oz);
      _fo.rotation.set(bl.rot * 0.25, bl.rot, bl.rot * 0.17);
      _fo.scale.set(bl.rad, bl.rad * bl.sq, bl.rad);
      _fo.updateMatrix();
      canopyMesh.setMatrixAt(k, _fo.matrix);
      _fc.copy(CAN_A).lerp(CAN_B, Math.min(1, t.tint * 0.75 + b * 0.14));
      canopyMesh.setColorAt(k, _fc);
      k++;
    }
  }
  canopyMesh.instanceMatrix.needsUpdate = true;
  if (canopyMesh.instanceColor) canopyMesh.instanceColor.needsUpdate = true;
}
scene.add(canopyMesh);

// ===========================================================================
// 2b. CONIFERS (~300) — stacked cones on the mountain's lower slopes
// ===========================================================================
const foConifers = [];
for (let i = 0; i < 300; i++) {
  for (let a = 0; a < 40; a++) {
    const ang = rng() * Math.PI * 2;
    const rr = MZ_.r * (0.55 + rng() * 0.85);
    const x = MZ_.x + Math.cos(ang) * rr;
    const z = MZ_.z + Math.sin(ang) * rr;
    if (!isFree(x, z)) continue;
    const h = islandHeight(x, z);
    if (h < 6 || h > 27) continue;
    if (rng() > foSstep(27, 9, h) * 0.9 + 0.1) continue;
    foConifers.push({ x, z, s: 1.6 + rng() * 1.7, ry: rng() * Math.PI * 2, tint: rng() });
    break;
  }
}
const coneGeo = new THREE.ConeGeometry(1, 1, 6);
coneGeo.translate(0, 0.5, 0);
const coneMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 1.0 });
const coneMesh = new THREE.InstancedMesh(coneGeo, coneMat, foConifers.length * 3);
coneMesh.castShadow = true; coneMesh.receiveShadow = true;
{
  let k = 0;
  const levels = [
    { r: 0.58, h: 0.95, y: 0.00 },
    { r: 0.45, h: 0.85, y: 0.62 },
    { r: 0.31, h: 0.75, y: 1.20 }
  ];
  for (let i = 0; i < foConifers.length; i++) {
    const c = foConifers[i];
    const gy = islandHeight(c.x, c.z) - 0.1;
    for (let l = 0; l < 3; l++) {
      const L = levels[l];
      _fo.position.set(c.x, gy + L.y * c.s, c.z);
      _fo.rotation.set(0, c.ry + l * 0.4, 0);
      _fo.scale.set(L.r * c.s, L.h * c.s, L.r * c.s);
      _fo.updateMatrix();
      coneMesh.setMatrixAt(k, _fo.matrix);
      _fc.copy(CON_A).lerp(CON_B, c.tint * 0.8 + l * 0.1);
      coneMesh.setColorAt(k, _fc);
      k++;
    }
  }
  coneMesh.instanceMatrix.needsUpdate = true;
  if (coneMesh.instanceColor) coneMesh.instanceColor.needsUpdate = true;
}
scene.add(coneMesh);

// ===========================================================================
// 3. BOULDERS (260 mountain/foothills) + BEACH ROCKS (80)
// ===========================================================================
const boulderGeo = new THREE.DodecahedronGeometry(1, 0);
{
  // jitter vertices ONCE, keyed by position so duplicated verts stay welded
  const p = boulderGeo.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const key = Math.imul(Math.round(x * 100), 73856093) ^ Math.imul(Math.round(y * 100), 19349663) ^ Math.imul(Math.round(z * 100), 83492791);
    const f = 0.74 + foHashInt(key) * 0.52;
    p.setXYZ(i, x * f, y * f * 0.86, z * f);
  }
  boulderGeo.computeVertexNormals();
}
const rockMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 0.95 });

const foBoulders = [];
for (let i = 0; i < 260; i++) {
  for (let a = 0; a < 40; a++) {
    const ang = rng() * Math.PI * 2;
    const rr = MZ_.r * (0.15 + rng() * 1.25);
    const x = MZ_.x + Math.cos(ang) * rr;
    const z = MZ_.z + Math.sin(ang) * rr;
    if (!isFree(x, z)) continue;
    const h = islandHeight(x, z);
    if (h < 4) continue;
    foBoulders.push({ x, z, h, s: 0.55 + rng() * 0.5, tint: rng(), ry: rng() * 3.14, rx: (rng() - 0.5) * 0.5 });
    break;
  }
}
const boulderMesh = new THREE.InstancedMesh(boulderGeo, rockMat, foBoulders.length);
boulderMesh.castShadow = true; boulderMesh.receiveShadow = true;
for (let i = 0; i < foBoulders.length; i++) {
  const b = foBoulders[i];
  // larger near the base of the mountain, smaller up high
  const lowFactor = 1 + (1 - foSstep(6, 30, b.h)) * 1.5;
  const s = b.s * lowFactor * (0.8 + rng() * 0.6);
  _fo.position.set(b.x, b.h - s * 0.35, b.z);
  _fo.rotation.set(b.rx, b.ry, b.rx * 0.5);
  _fo.scale.set(s * (0.85 + rng() * 0.4), s * (0.65 + rng() * 0.4), s * (0.85 + rng() * 0.4));
  _fo.updateMatrix();
  boulderMesh.setMatrixAt(i, _fo.matrix);
  _fc.copy(ROCK_A).lerp(ROCK_B, b.tint);
  boulderMesh.setColorAt(i, _fc);
}
boulderMesh.instanceMatrix.needsUpdate = true;
if (boulderMesh.instanceColor) boulderMesh.instanceColor.needsUpdate = true;
scene.add(boulderMesh);

const foBeachRocks = [];
for (let i = 0; i < 80; i++) {
  for (let a = 0; a < 40; a++) {
    const x = (rng() * 2 - 1) * 66, z = (rng() * 2 - 1) * 48;
    const m = islandMask(x, z);
    if (m <= 0.02 || m > ZONES.BEACH_MASK + 0.04) continue;
    if (!isFreeLoose(x, z)) continue;
    foBeachRocks.push({ x, z, s: 0.28 + rng() * 0.45, tint: rng(), ry: rng() * 3.14 });
    break;
  }
}
const beachRockMesh = new THREE.InstancedMesh(boulderGeo, rockMat, foBeachRocks.length);
beachRockMesh.castShadow = true; beachRockMesh.receiveShadow = true;
for (let i = 0; i < foBeachRocks.length; i++) {
  const b = foBeachRocks[i];
  _fo.position.set(b.x, islandHeight(b.x, b.z) - b.s * 0.3, b.z);
  _fo.rotation.set(0, b.ry, 0);
  _fo.scale.set(b.s * (0.9 + rng() * 0.4), b.s * (0.6 + rng() * 0.35), b.s * (0.9 + rng() * 0.4));
  _fo.updateMatrix();
  beachRockMesh.setMatrixAt(i, _fo.matrix);
  _fc.copy(ROCK_A).lerp(ROCK_B, 0.45 + b.tint * 0.55);
  beachRockMesh.setColorAt(i, _fc);
}
beachRockMesh.instanceMatrix.needsUpdate = true;
if (beachRockMesh.instanceColor) beachRockMesh.instanceColor.needsUpdate = true;
scene.add(beachRockMesh);

// ===========================================================================
// 4. GRASS TUFTS (1500 blades, in clumps) — no shadow casting
// ===========================================================================
const bladeGeo = new THREE.ConeGeometry(0.075, 0.55, 4);
bladeGeo.translate(0, 0.275, 0);
const bladeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 1.0 });
const foBlades = [];
let guard = 0;
while (foBlades.length < 1500 && guard++ < 12000) {
  const p = foSample(6, null, isFreeLoose);
  if (!p) continue;
  const cx = p.x, cz = p.z;
  const n = 4 + Math.floor(rng() * 4);
  for (let i = 0; i < n && foBlades.length < 1500; i++) {
    const a = rng() * Math.PI * 2, r = rng() * 1.15;
    const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
    if (!isFreeLoose(x, z)) continue;
    foBlades.push({ x, z, s: 0.7 + rng() * 0.8, ry: rng() * 3.14, tilt: (rng() - 0.5) * 0.4, tint: rng() });
  }
}
const bladeMesh = new THREE.InstancedMesh(bladeGeo, bladeMat, foBlades.length);
bladeMesh.castShadow = false; bladeMesh.receiveShadow = true;
for (let i = 0; i < foBlades.length; i++) {
  const b = foBlades[i];
  _fo.position.set(b.x, islandHeight(b.x, b.z) - 0.05, b.z);
  _fo.rotation.set(b.tilt, b.ry, b.tilt * 0.7);
  _fo.scale.set(b.s, b.s * (0.8 + b.tint * 0.7), b.s);
  _fo.updateMatrix();
  bladeMesh.setMatrixAt(i, _fo.matrix);
  _fc.copy(BLADE_A).lerp(BLADE_B, b.tint);
  bladeMesh.setColorAt(i, _fc);
}
bladeMesh.instanceMatrix.needsUpdate = true;
if (bladeMesh.instanceColor) bladeMesh.instanceColor.needsUpdate = true;
scene.add(bladeMesh);

// ===========================================================================
// 5. SHRUBS (400) on the mountain slopes
// ===========================================================================
const shrubGeo = new THREE.IcosahedronGeometry(1, 0);
const shrubMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 1.0 });
const foShrubs = [];
for (let i = 0; i < 400; i++) {
  for (let a = 0; a < 30; a++) {
    const ang = rng() * Math.PI * 2;
    const rr = MZ_.r * (0.25 + rng() * 1.1);
    const x = MZ_.x + Math.cos(ang) * rr;
    const z = MZ_.z + Math.sin(ang) * rr;
    if (!isFree(x, z)) continue;
    const h = islandHeight(x, z);
    if (h < 5 || h > 32) continue;
    foShrubs.push({ x, z, h, s: 0.35 + rng() * 0.5, tint: rng(), ry: rng() * 3.14 });
    break;
  }
}
const shrubMesh = new THREE.InstancedMesh(shrubGeo, shrubMat, foShrubs.length);
shrubMesh.castShadow = true; shrubMesh.receiveShadow = true;
for (let i = 0; i < foShrubs.length; i++) {
  const b = foShrubs[i];
  _fo.position.set(b.x, b.h - b.s * 0.25, b.z);
  _fo.rotation.set(0, b.ry, 0);
  _fo.scale.set(b.s * (0.9 + rng() * 0.35), b.s * 0.72, b.s * (0.9 + rng() * 0.35));
  _fo.updateMatrix();
  shrubMesh.setMatrixAt(i, _fo.matrix);
  _fc.copy(SHRUB_A).lerp(SHRUB_B, b.tint);
  shrubMesh.setColorAt(i, _fc);
}
shrubMesh.instanceMatrix.needsUpdate = true;
if (shrubMesh.instanceColor) shrubMesh.instanceColor.needsUpdate = true;
scene.add(shrubMesh);
```