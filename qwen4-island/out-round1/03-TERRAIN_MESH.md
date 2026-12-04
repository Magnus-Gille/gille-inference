```js
// ---------------------------------------------------------------------------
// MODULE: TERRAIN_MESH  (uses rng, islandMask, islandHeight, ZONES)
// ---------------------------------------------------------------------------

// --- private colour-noise helpers -----------------------------------------
function mHash(x, y) {
  let h = Math.imul(Math.floor(x) | 0, 374761393) + Math.imul(Math.floor(y) | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function mNoise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
  const a = mHash(ix, iy), b = mHash(ix + 1, iy), c = mHash(ix, iy + 1), d = mHash(ix + 1, iy + 1);
  return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
}
function mFbm(x, y, o) {
  let s = 0, a = 0.5, n = 0, f = 1;
  for (let i = 0; i < o; i++) { s += a * mNoise(x * f, y * f); n += a; a *= 0.5; f *= 2.07; }
  return s / n;
}
function ss(a, b, x) { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); }

// --- palette ---------------------------------------------------------------
const C_SAND = new THREE.Color('#e8d9b0');
const C_GA = new THREE.Color('#6fae3c');
const C_GB = new THREE.Color('#4f8f2e');
const C_FOR = new THREE.Color('#2f5d34');
const C_SOIL = new THREE.Color('#8a6a42');
const C_STONE = new THREE.Color('#a8a294');
const C_RKA = new THREE.Color('#c9c4b8');
const C_RKB = new THREE.Color('#e9e6df');
const C_UPA = new THREE.Color('#b08a5c');
const C_UPB = new THREE.Color('#6f6a61');
const _tmp = new THREE.Color();

// --- 1. TOP SURFACE --------------------------------------------------------
const plane = new THREE.PlaneGeometry(170, 130, 260, 200);
plane.rotateX(-Math.PI / 2);
{
  const p = plane.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i);
    if (islandMask(x, z) > 0) {
      p.setY(i, islandHeight(x, z));
    } else {                                   // collapse to the rim
      const q = Math.hypot(x / 65, z / 47);
      const s = q > 1e-4 ? 1.004 / q : 0;
      p.setX(i, x * s); p.setZ(i, z * s); p.setY(i, 0.45);
    }
  }
}
const flat = plane.toNonIndexed();
plane.dispose();
{
  const src = flat.attributes.position.array;
  const tri = src.length / 9;
  const keep = [];
  for (let t = 0; t < tri; t++) {
    const o = t * 9;
    if (islandMask(src[o], src[o + 2]) <= 0 &&
        islandMask(src[o + 3], src[o + 5]) <= 0 &&
        islandMask(src[o + 6], src[o + 8]) <= 0) continue;
    keep.push(t);
  }
  const n = keep.length;
  const pos = new Float32Array(n * 9);
  const col = new Float32Array(n * 9);
  const T = ZONES.TERRACES, V = ZONES.VILLAGE;
  for (let k = 0; k < n; k++) {
    const o = keep[k] * 9, d = k * 9;
    for (let i = 0; i < 9; i++) pos[d + i] = src[o + i];
    const cx = (pos[d] + pos[d + 3] + pos[d + 6]) / 3;
    const cy = (pos[d + 1] + pos[d + 4] + pos[d + 7]) / 3;
    const cz = (pos[d + 2] + pos[d + 5] + pos[d + 8]) / 3;
    // face normal -> slope (free)
    const ax = pos[d + 3] - pos[d], ay = pos[d + 4] - pos[d + 1], az = pos[d + 5] - pos[d + 2];
    const bx = pos[d + 6] - pos[d], by = pos[d + 7] - pos[d + 1], bz = pos[d + 8] - pos[d + 2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const L = Math.hypot(nx, ny, nz) || 1;
    const slope = 1 - Math.max(0, Math.min(1, Math.abs(ny) / L));

    const m = islandMask(cx, cz);
    const n1 = mFbm(cx * 0.06 + 3.1, cz * 0.06 - 2.4, 3);
    const n2 = mFbm(cx * 0.19 - 5.0, cz * 0.19 + 7.7, 2);
    let c;
    if (m < ZONES.BEACH_MASK) {
      c = _tmp.copy(C_SAND).offsetHSL(0, 0, (n2 - 0.5) * 0.07);
    } else {
      c = _tmp.copy(C_GA).lerp(C_GB, n1);
      const fx = Math.abs(cx);
      if (fx > 28) c.lerp(C_FOR, Math.min(1, (fx - 28) / 11) * 0.85);
      c.offsetHSL(0, 0, (n2 - 0.5) * 0.05);
      const ex = Math.max(Math.abs(cx - V.x) - V.w * 0.5, 0);
      const ez = Math.max(Math.abs(cz - V.z) - V.d * 0.5, 0);
      const ed = Math.hypot(ex, ez);
      if (ed < 3.0) c.lerp(C_STONE, 1 - ed / 3.0);
      if (cx > T.x - T.w * 0.5 - 1 && cx < T.x + T.w * 0.5 + 1 &&
          cz > T.z - 0.4 && cz < T.z + T.steps * T.stepD + 1) {
        const f = (cz - T.z) % T.stepD;
        if (f < 0.7) c.lerp(C_STONE, 0.55); else c.lerp(C_SOIL, 0.72);
      }
      const rock = Math.max(ss(0.30, 0.62, slope), ss(16, 27, cy));
      if (rock > 0) c.lerp(_tmp.clone().copy(C_RKA).lerp(C_RKB, n2), rock);
    }
    for (let i = 0; i < 3; i++) {
      col[d + i * 3] = c.r; col[d + i * 3 + 1] = c.g; col[d + i * 3 + 2] = c.b;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({
    vertexColors: true, flatShading: true, roughness: 0.95, metalness: 0.0
  }));
  mesh.castShadow = true; mesh.receiveShadow = true;
  scene.add(mesh);
}

// --- 2. UNDERSIDE CONE + SPIKES -------------------------------------------
function rimRadius(th) {
  let lo = 0, hi = 1.4;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) * 0.5;
    if (islandMask(Math.cos(th) * 65 * mid, Math.sin(th) * 47 * mid) > 0.02) lo = mid; else hi = mid;
  }
  return (lo + hi) * 0.5;
}
{
  const A = 72, R = 15;
  const grid = [];
  for (let i = 0; i < R; i++) {
    const t = i / R, row = [];
    for (let j = 0; j < A; j++) {
      const th = (j / A) * Math.PI * 2;
      const wob = mFbm(Math.cos(th) * 2.3 + 5.0, Math.sin(th) * 2.3 + t * 3.2, 3) - 0.5;
      const rad = rimRadius(th) * Math.pow(1 - t, 0.78) * (1 + wob * 0.36);
      row.push([Math.cos(th) * rad, 0.5 - 46 * Math.pow(t, 1.12) + wob * 5.0 * t, Math.sin(th) * rad]);
    }
    grid.push(row);
  }
  const tip = [0, -45.5, 0];
  const P = [], C = [];
  const push = (a, b, c, t) => {
    P.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    const my = (a[1] + b[1] + c[1]) / 3;
    const k = Math.min(1, Math.max(0, (0.5 - my) / 46));
    const col = _tmp.copy(C_UPA).lerp(C_UPB, Math.pow(k, 0.7));
    col.offsetHSL(0, 0, (mNoise(a[0] * 0.09, a[2] * 0.09) - 0.5) * 0.09);
    for (let i = 0; i < 3; i++) C.push(col.r, col.g, col.b);
  };
  for (let i = 0; i < R - 1; i++) {
    for (let j = 0; j < A; j++) {
      const j2 = (j + 1) % A;
      const a = grid[i][j], b = grid[i + 1][j], c = grid[i + 1][j2], d = grid[i][j2];
      push(a, b, c, 0); push(a, c, d, 0);
    }
  }
  const last = grid[R - 1];
  for (let j = 0; j < A; j++) push(last[j], tip, last[(j + 1) % A], 1);

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.computeVertexNormals();
  const under = new THREE.Mesh(g, new THREE.MeshStandardMaterial({
    vertexColors: true, flatShading: true, roughness: 1.0, metalness: 0.0
  }));
  under.castShadow = true; under.receiveShadow = true;
  scene.add(under);

  // 10 hanging rock spikes
  const spikeGeo = new THREE.ConeGeometry(1, 1, 6, 1);
  const spikeMat = new THREE.MeshStandardMaterial({ color: 0x8a8377, flatShading: true, roughness: 1.0 });
  const spikes = new THREE.InstancedMesh(spikeGeo, spikeMat, 10);
  const d = new THREE.Object3D();
  for (let i = 0; i < 10; i++) {
    const th = rng() * Math.PI * 2;
    const rr = rimRadius(th) * (0.15 + rng() * 0.7);
    const depth = 6 + rng() * 26;
    d.position.set(Math.cos(th) * rr, 0.5 - depth, Math.sin(th) * rr);
    d.rotation.set(Math.PI + (rng() - 0.5) * 0.35, rng() * Math.PI, (rng() - 0.5) * 0.35);
    const s = 3 + rng() * 5;
    d.scale.set(s, s * (2.2 + rng() * 2.4), s);
    d.updateMatrix();
    spikes.setMatrixAt(i, d.matrix);
  }
  spikes.instanceMatrix.needsUpdate = true;
  spikes.castShadow = true; spikes.receiveShadow = true;
  scene.add(spikes);
}
```