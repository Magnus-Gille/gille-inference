```js
// ---------------------------------------------------------------------------
// MODULE: VILLAGE  (Inca / Machu-Picchu-like ruined stone village)
// ---------------------------------------------------------------------------
(function () {
  const V = ZONES.VILLAGE;
  const GY = V.y;                       // plateau ground height
  const X0 = V.x - V.w * 0.5, X1 = V.x + V.w * 0.5;   // -10 .. 30
  const Z0 = V.z - V.d * 0.5, Z1 = V.z + V.d * 0.5;   // -14 .. 10

  // tiny private hash (does not consume rng)
  function h3(a, b, c) {
    let h = Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263) + Math.imul(c | 0, 2246822519);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  const GREYS = [0x8d8b85, 0x9a978f, 0xa5a19a, 0xac a8a0, 0xb7b3aa].map(function (c) { return new THREE.Color(c); });
  GREYS[3] = new THREE.Color(0xaaa69e);
  const pick = (t) => GREYS[Math.min(GREYS.length - 1, Math.max(0, Math.floor(t * GREYS.length)))];

  const blocks = [];   // {x,y,z,sx,sy,sz,ry,c}
  const roofs = [];    // {x,y,z,sx,sy,sz,ry,c}
  const rocks = [];    // {x,y,z,s,c}

  function block(x, y, z, sx, sy, sz, ry, c) {
    blocks.push({ x: x, y: y, z: z, sx: sx, sy: sy, sz: sz, ry: ry, c: c });
  }

  // ---- stacked-block wall, ruined at the top ------------------------------
  function buildWall(x1, z1, x2, z2, height, thickness, ruin) {
    const dx = x2 - x1, dz = z2 - z1;
    const len = Math.hypot(dx, dz);
    if (len < 0.05) return;
    const ry = Math.atan2(dx, dz);
    const rows = Math.max(1, Math.round(height / 0.6));
    const n = Math.max(1, Math.round(len / 1.1));
    const bw = len / n;
    for (let r = 0; r < rows; r++) {
      const top = r / rows;                       // 0..1 up the wall
      const miss = ruin * Math.pow(top, 2.0);     // more missing near the top
      for (let i = 0; i < n; i++) {
        const t = (i + 0.5) / n;
        if (h3(i * 7 + r * 31, Math.round(x1 * 3), Math.round(z1 * 3)) < miss) continue;
        const j = h3(i, r * 13, 91);
        const sy = 0.52 + j * 0.14;
        block(
          x1 + dx * t + (j - 0.5) * 0.06,
          GY + r * 0.6 + sy * 0.5,
          z1 + dz * t + (h3(r, i * 5, 17) - 0.5) * 0.06,
          thickness * (0.9 + j * 0.2),
          sy,
          bw * (0.86 + j * 0.12),
          ry + (j - 0.5) * 0.05,
          pick(h3(i * 3, r * 7, 5))
        );
      }
    }
  }

  // ---- house: 4 stone walls with a doorway gap, optional gable roof -------
  function house(cx, cz, ry, gable, roofCol) {
    const w = 5, d = 4, h = 2.6, t = 0.45;
    const cs = Math.cos(ry), sn = Math.sin(ry);
    const P = (lx, lz) => [cx + lx * cs + lz * sn, cz - lx * sn + lz * cs];
    const seg = (ax, az, bx, bz, hh) => {
      const a = P(ax, az), b = P(bx, bz);
      buildWall(a[0], a[1], b[0], b[1], hh, t, 0.18);
    };
    seg(-w / 2, -d / 2, w / 2, -d / 2, h);          // back
    seg(-w / 2, -d / 2, -w / 2, d / 2, h);          // left
    seg(w / 2, -d / 2, w / 2, d / 2, h);            // right
    seg(-w / 2, d / 2, -0.75, d / 2, h);            // front, doorway gap
    seg(0.75, d / 2, w / 2, d / 2, h);
    if (gable) {
      roofs.push({
        x: cx, y: GY + h - 0.05, z: cz,
        sx: d + 1.0, sy: 1.7, sz: w + 1.0,
        ry: ry + Math.PI / 2,
        c: new THREE.Color(roofCol)
      });
    }
  }

  // =========================== 1-2. WALLS ==================================
  const IN = 0.6;
  // perimeter, north wall with a gap at x 6..14
  buildWall(X0 + IN, Z0 + IN, 6, Z0 + IN, 1.5, 0.5, 0.55);
  buildWall(14, Z0 + IN, X1 - IN, Z0 + IN, 1.5, 0.5, 0.55);
  // perimeter, east wall with a gap at z -4..2
  buildWall(X1 - IN, Z0 + IN, X1 - IN, -4, 1.5, 0.5, 0.55);
  buildWall(X1 - IN, 2, X1 - IN, Z1 - IN, 1.5, 0.5, 0.55);
  // perimeter, south + west
  buildWall(X0 + IN, Z1 - IN, X1 - IN, Z1 - IN, 1.3, 0.5, 0.6);
  buildWall(X0 + IN, Z0 + IN, X0 + IN, Z1 - IN, 1.3, 0.5, 0.6);

  // three inner street rows
  buildWall(6, -6.5, 10, -6.5, 1.4, 0.45, 0.5);
  buildWall(13, -6.5, 18, -6.5, 1.4, 0.45, 0.5);
  buildWall(21, -6.5, 28, -6.5, 1.4, 0.45, 0.5);
  buildWall(6, 1.5, 11, 1.5, 1.4, 0.45, 0.5);
  buildWall(14, 1.5, 20, 1.5, 1.4, 0.45, 0.5);
  buildWall(23, 1.5, 28, 1.5, 1.4, 0.45, 0.5);
  buildWall(6, 8.6, 28, 8.6, 1.2, 0.45, 0.6);

  // =========================== 3. HOUSES ===================================
  const GOLD = 0xd9a632, BROWN = 0x7a4a26;
  const northX = [8, 14, 20, 26];
  for (let i = 0; i < 4; i++) house(northX[i], -10.2, 0, i !== 2, i % 2 ? GOLD : BROWN);
  const southX = [8, 14, 20, 26];
  for (let i = 0; i < 4; i++) house(southX[i], 6.9, Math.PI, i !== 0, i % 2 ? BROWN : GOLD);
  house(26.5, -1.5, Math.PI * 0.5, true, GOLD);   // 9th house, roofless neighbour is #1

  // =========================== 4. TEMPLE ===================================
  const TX = -1, TZ = -3;
  const templeBase = new THREE.Mesh(
    new THREE.CylinderGeometry(7, 7.4, 1.3, 22, 1),
    new THREE.MeshStandardMaterial({ color: 0xa9a59c, flatShading: true, roughness: 0.95 })
  );
  templeBase.position.set(TX, GY + 0.55, TZ);
  templeBase.castShadow = true; templeBase.receiveShadow = true;
  scene.add(templeBase);

  const colGeo = new THREE.CylinderGeometry(0.42, 0.5, 1, 7, 1);
  const colMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 0.9 });
  const cols = new THREE.InstancedMesh(colGeo, colMat, 14);
  cols.castShadow = true; cols.receiveShadow = true;
  const dmy = new THREE.Object3D();
  const BROKEN = { 3: 1.5, 8: 1.1, 11: 2.2 };
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2;
    const broken = BROKEN[i];
    const hh = broken || 5.0;
    dmy.position.set(TX + Math.cos(a) * 6.2, GY + 1.2 + hh * 0.5, TZ + Math.sin(a) * 6.2);
    dmy.rotation.set(broken ? (h3(i, 2, 5) - 0.5) * 0.12 : 0, a, broken ? (h3(i, 7, 3) - 0.5) * 0.12 : 0);
    dmy.scale.set(1, hh, 1);
    dmy.updateMatrix();
    cols.setMatrixAt(i, dmy.matrix);
    cols.setColorAt(i, pick(h3(i, 11, 4)));
  }
  cols.instanceMatrix.needsUpdate = true;
  if (cols.instanceColor) cols.instanceColor.needsUpdate = true;
  scene.add(cols);

  // =========================== 5. STAIRS ===================================
  function stairs(cx) {
    for (let s = 0; s < 8; s++) {
      const y = GY - s * 0.95;
      block(cx, y - 0.45, 9.2 + s * 0.85, 3.2, 0.95, 0.85, 0, pick(h3(s, cx, 3)));
      if (s % 2 === 0) {
        block(cx - 1.85, y - 0.35, 9.2 + s * 0.85, 0.5, 0.8, 0.85, 0, pick(h3(s, 1, 9)));
        block(cx + 1.85, y - 0.35, 9.2 + s * 0.85, 0.5, 0.8, 0.85, 0, pick(h3(s, 2, 9)));
      }
    }
  }
  stairs(2); stairs(18);

  // =========================== 6. COURTYARD ================================
  const TRX = 12, TRZ = -2.5;
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.42, 0.62, 4.2, 6, 1),
    new THREE.MeshStandardMaterial({ color: 0x6b4a2f, flatShading: true, roughness: 1 })
  );
  trunk.position.set(TRX, GY + 2.1, TRZ);
  trunk.castShadow = true; trunk.receiveShadow = true;
  scene.add(trunk);

  const leafMat = new THREE.MeshStandardMaterial({ color: 0x4f8f2e, flatShading: true, roughness: 1 });
  const ico = new THREE.IcosahedronGeometry(1, 0);
  const canopy = [[0, 5.0, 0, 2.9], [1.5, 4.2, 0.9, 2.1], [-1.4, 4.4, -1.0, 2.2]];
  for (const c of canopy) {
    const m = new THREE.Mesh(ico, leafMat);
    m.position.set(TRX + c[0], GY + c[1], TRZ + c[2]);
    m.scale.setScalar(c[3]);
    m.rotation.set(h3(c[0] * 10 | 0, 3, 7) * 3, h3(c[2] * 10 | 0, 5, 2) * 3, 0);
    m.castShadow = true; m.receiveShadow = true;
    scene.add(m);
  }
  for (let i = 0; i < 9; i++) {
    const a = h3(i, 1, 1) * Math.PI * 2, r = 3.5 + h3(i, 2, 2) * 12;
    rocks.push({ x: TRX + Math.cos(a) * r, y: GY + 0.15, z: TRZ + Math.sin(a) * r * 0.7, s: 0.4 + h3(i, 3, 3) * 0.7 });
  }

  // =========================== MESHES ======================================
  function instanced(geo, mat, list, apply) {
    const im = new THREE.InstancedMesh(geo, mat, list.length);
    im.castShadow = true; im.receiveShadow = true;
    for (let i = 0; i < list.length; i++) {
      apply(list[i], dmy);
      dmy.updateMatrix();
      im.setMatrixAt(i, dmy.matrix);
      im.setColorAt(i, list[i].c);
    }
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    scene.add(im);
    return im;
  }

  instanced(new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 0.95 }),
    blocks, (b, o) => { o.position.set(b.x, b.y, b.z); o.rotation.set(0, b.ry, 0); o.scale.set(b.sx, b.sy, b.sz); });

  // gable-roof prism (ridge along local +z)
  const A = [-0.5, 0, -0.5], B = [0.5, 0, -0.5], C = [0.5, 0, 0.5], D = [-0.5, 0, 0.5], E = [0, 1, -0.5], F = [0, 1, 0.5];
  const tri = [A, D, F, A, F, E, B, E, F, B, F, C, A, B, E, D, C, F];
  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.Float32BufferAttribute(tri.flat(), 3));
  rg.computeVertexNormals();
  instanced(rg, new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 0.9 }),
    roofs, (r, o) => { o.position.set(r.x, r.y, r.z); o.rotation.set(0, r.ry, 0); o.scale.set(r.sx, r.sy, r.sz); });

  instanced(new THREE.IcosahedronGeometry(1, 0),
    new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 1 }),
    rocks, (r, o) => {
      o.position.set(r.x, r.y, r.z);
      o.rotation.set(h3(r.x | 0, 1, 2) * 3, h3(r.z | 0, 4, 6) * 3, 0);
      o.scale.set(r.s * 1.3, r.s * 0.8, r.s);
      o.position.y = GY + r.s * 0.35;
    });
})();
```