```js
// ---------------------------------------------------------------------------
// MODULE: TERRACES  (uses ZONES.TERRACES, islandHeight, rng, scene)
// Six stepped farming terraces: retaining walls, crop rows, stairway, props.
// ---------------------------------------------------------------------------

const TER = ZONES.TERRACES;
const terStepY = (i) => ZONES.VILLAGE.y - (i + 1) * TER.stepH;
const terZ0 = TER.z;
const terZ1 = TER.z + TER.steps * TER.stepD;
const terX0 = TER.x - TER.w * 0.5;
const terX1 = TER.x + TER.w * 0.5;
const terSouthZ = (i) => TER.z + (i + 1) * TER.stepD;   // south edge of step i

// ---- private colours ------------------------------------------------------
const terGreyA = new THREE.Color(0x8d8b85);
const terGreyB = new THREE.Color(0xb7b3aa);
const terCabbageA = new THREE.Color(0x4f9a34);
const terCabbageB = new THREE.Color(0x6db745);
const terWheatA = new THREE.Color(0xd8b44a);
const terWheatB = new THREE.Color(0xe6c766);
const terMaizeA = new THREE.Color(0x2f6b2c);
const terMaizeB = new THREE.Color(0x3f8a37);
const _tc = new THREE.Color();

// ---- 1. retaining walls (single InstancedMesh) ----------------------------
const terBlocks = [];
function terPushBlock(x, y, z, sx, sy, sz, ry, col) {
  terBlocks.push({ x, y, z, sx, sy, sz, ry, col });
}

const TER_STAIR_X0 = 25.0, TER_STAIR_X1 = 27.6;   // gap left in every wall

for (let i = 0; i < TER.steps; i++) {
  const zWall = terSouthZ(i);
  const topY = terStepY(i);
  const BL = 1.05, BH = 0.55, GAP = 0.06;
  const n = Math.ceil(TER.w / (BL + GAP));

  for (let k = 0; k < n; k++) {
    const cx = terX0 + k * (BL + GAP) + BL * 0.5 + (i % 2) * (BL * 0.5 + GAP * 0.5) - BL * 0.5;
    if (cx + BL * 0.5 < terX0 - 0.2 || cx - BL * 0.5 > terX1 + 0.2) continue;
    // leave the stairway opening clear
    if (cx > TER_STAIR_X0 - 0.6 && cx < TER_STAIR_X1 + 0.6) continue;

    let bottomY;
    if (i < TER.steps - 1) {
      bottomY = terStepY(i + 1) - 0.35;
    } else {
      bottomY = Math.min(islandHeight(cx, zWall + 1.4) - 0.25, topY - 0.6);
    }
    const wallH = topY - bottomY;
    const courses = Math.max(1, Math.round(wallH / BH));
    const ch = wallH / courses;

    for (let c = 0; c < courses; c++) {
      const yBase = bottomY + c * ch;
      const topF = (c + 1) / courses;
      if (c < courses - 1 && rng() < 0.06 * (1 - topF)) continue;   // occasional ruin gap
      const sx = BL * (0.86 + rng() * 0.2);
      const sy = ch * (0.9 + rng() * 0.18);
      const sz = 0.72 * (0.88 + rng() * 0.26);
      _tc.copy(terGreyA).lerp(terGreyB, 0.15 + rng() * 0.8);
      if (c === 0) { _tc.r *= 0.93; _tc.g *= 0.97; _tc.b *= 0.9; }
      terPushBlock(cx, yBase + sy * 0.5, zWall + (rng() - 0.5) * 0.06, sx, sy, sz, (rng() - 0.5) * 0.05, _tc);
    }
  }
}

// stairway flanking kerbs (each step)
for (let i = 0; i < TER.steps; i++) {
  const zWall = terSouthZ(i);
  const topY = terStepY(i);
  for (const kx of [TER_STAIR_X0 - 0.35, TER_STAIR_X1 + 0.35]) {
    _tc.copy(terGreyA).lerp(terGreyB, 0.3 + rng() * 0.4);
    terPushBlock(kx, topY - 0.55, zWall, 0.5, 1.5, 0.8, 0, _tc);
  }
}

const terBlockGeo = new THREE.BoxGeometry(1, 1, 1);
const terBlockMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 0.95, metalness: 0.0 });
const terWallMesh = new THREE.InstancedMesh(terBlockGeo, terBlockMat, terBlocks.length);
terWallMesh.castShadow = true;
terWallMesh.receiveShadow = true;
{
  const d = new THREE.Object3D();
  for (let i = 0; i < terBlocks.length; i++) {
    const b = terBlocks[i];
    d.position.set(b.x, b.y, b.z);
    d.rotation.set(0, b.ry, 0);
    d.scale.set(b.sx, b.sy, b.sz);
    d.updateMatrix();
    terWallMesh.setMatrixAt(i, d.matrix);
    terWallMesh.setColorAt(i, b.col);
  }
  terWallMesh.instanceMatrix.needsUpdate = true;
  if (terWallMesh.instanceColor) terWallMesh.instanceColor.needsUpdate = true;
}
scene.add(terWallMesh);

// ---- 2. crop rows ---------------------------------------------------------
const terCrops = [];   // { kind, x, y, z, s, ry, rx, rz, col }

const terRowZ0 = 0.45;                 // offset from step's north edge
const terPlantGap = 0.55;              // metres between rows (rows run along x)
const terPathX = terX0 + 1.0;          // 1 m path kept free at the west end
const terCropX1 = TER_STAIR_X0 - 0.6;  // stop before the east stairway

for (let i = 0; i < TER.steps; i++) {
  const yTop = terStepY(i);
  const kind = i % 3;                                   // 0 cabbage, 1 wheat, 2 maize
  const zStart = TER.z + i * TER.stepD;
  const rows = Math.floor((TER.stepD - 0.35 - terRowZ0) / terPlantGap) + 1;

  for (let r = 0; r < rows; r++) {
    const z = zStart + terRowZ0 + r * terPlantGap;
    const spacing = 0.8;
    const n = Math.floor((terCropX1 - terPathX) / spacing);
    for (let k = 0; k < n; k++) {
      const x = terPathX + k * spacing + (rng() - 0.5) * 0.18;
      const zz = z + (rng() - 0.5) * 0.12;
      let col;
      if (kind === 0) {
        col = _tc.copy(terCabbageA).lerp(terCabbageB, rng());
      } else if (kind === 1) {
        col = _tc.copy(terWheatA).lerp(terWheatB, rng());
      } else {
        col = _tc.copy(terMaizeA).lerp(terMaizeB, rng());
      }
      terCrops.push({
        kind, x, y: yTop, z: zz,
        s: 0.85 + rng() * 0.35,
        ry: rng() * Math.PI * 2,
        rx: (rng() - 0.5) * 0.16,
        rz: (rng() - 0.5) * 0.16,
        col: col.clone()
      });
    }
  }
}

const terCropGeo = [
  new THREE.IcosahedronGeometry(0.27, 0),      // cabbage (flattened below)
  new THREE.ConeGeometry(0.13, 0.8, 5),        // wheat
  new THREE.ConeGeometry(0.2, 1.55, 6)         // maize
];
const terCropMat = new THREE.MeshStandardMaterial({ color: 0xffffff, flatShading: true, roughness: 1.0, metalness:0.0 });

{
  const d = new THREE.Object3D();
  for (let kind = 0; kind < 3; kind++) {
    const list = terCrops.filter((c) => c.kind === kind);
    if (!list.length) continue;
    const mesh = new THREE.InstancedMesh(terCropGeo[kind], terCropMat, list.length);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const baseY = kind === 0 ? c.y + 0.18 * c.s : c.y + (kind === 1 ? 0.4 * c.s : 0.78 * c.s);
      d.position.set(c.x, baseY, c.z);
      d.rotation.set(c.rx, c.ry, c.rz);
      if (kind === 0) d.scale.set(c.s, c.s * 0.72, c.s);
      else d.scale.set(c.s * (0.9 + (i % 3) * 0.06), c.s, c.s * (0.9 + ((i + 1) % 3) * 0.06));
      d.updateMatrix();
      mesh.setMatrixAt(i, d.matrix);
      mesh.setColorAt(i, c.col);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    scene.add(mesh);
  }
}

// ---- 3. narrow stone stairway down the east end ---------------------------
{
  const stairX = (TER_STAIR_X0 + TER_STAIR_X1) * 0.5;
  const stairW = TER_STAIR_X1 - TER_STAIR_X0 - 0.4;
  const d = new THREE.Object3D();
  const treads = [];
  for (let i = 0; i < TER.steps; i++) {
    const zWall = terSouthZ(i);
    const topY = terStepY(i);
    const nextY = (i < TER.steps - 1) ? terStepY(i + 1) : Math.min(islandHeight(stairX, zWall + 1.6) - 0.2, topY - 0.6);
    const drop = topY - nextY;
    const nT = 3;
    for (let k = 0; k < nT; k++) {
      const ty = topY - ((k + 1) * drop) / nT;
      const tz = zWall - 1.05 + k * 0.36;
      treads.push({ x: stairX, y: ty - 0.3, z: tz, sy: 0.62 });
    }
    // landing on the step below
    treads.push({ x: stairX, y: nextY - 0.2, z: zWall + 0.9, sy: 0.5 });
  }
  const stairMesh = new THREE.InstancedMesh(terBlockGeo, terBlockMat, treads.length);
  stairMesh.castShadow = true;
  stairMesh.receiveShadow = true;
  for (let i = 0; i < treads.length; i++) {
    const t = treads[i];
    d.position.set(t.x, t.y, t.z);
    d.rotation.set(0, 0, 0);
    d.scale.set(stairW, t.sy, 0.95);
    d.updateMatrix();
    stairMesh.setMatrixAt(i, d.matrix);
    _tc.copy(terGreyA).lerp(terGreyB, 0.25 + rng() * 0.55);
    stairMesh.setColorAt(i, _tc);
  }
  stairMesh.instanceMatrix.needsUpdate = true;
  if (stairMesh.instanceColor) stairMesh.instanceColor.needsUpdate = true;
  scene.add(stairMesh);
}

// ---- 4. scarecrows and hay stacks ----------------------------------------
{
  const woodMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2c, flatShading: true, roughness: 1.0 });
  const clothMat = new THREE.MeshStandardMaterial({ color: 0xb8563a, flatShading: true, roughness: 1.0 });
  const headMat = new THREE.MeshStandardMaterial({ color: 0xd9c07a, flatShading: true, roughness: 1.0 });
  const postGeo = new THREE.CylinderGeometry(0.07, 0.09, 2.0, 5);
  const armGeo = new THREE.CylinderGeometry(0.055, 0.055, 1.35, 5);
  const clothGeo = new THREE.BoxGeometry(0.55, 0.7, 0.38);
  const headGeo = new THREE.IcosahedronGeometry(0.2, 0);

  const scarecrows = [
    { x: -2.0, i: 1 }, { x: 12.0, i: 3 }, { x: 20.0, i: 5 }
  ];
  for (const s of scarecrows) {
    const z = TER.z + s.i * TER.stepD + TER.stepD * 0.5;
    const y = terStepY(s.i);
    const g = new THREE.Group();

    const post = new THREE.Mesh(postGeo, woodMat);
    post.position.y = 1.0;
    g.add(post);

    const arm = new THREE.Mesh(armGeo, woodMat);
    arm.position.y = 1.55;
    arm.rotation.z = Math.PI * 0.5;
    g.add(arm);

    const cloth = new THREE.Mesh(clothGeo, clothMat);
    cloth.position.y = 1.35;
    g.add(cloth);

    const head = new THREE.Mesh(headGeo, headMat);
    head.position.y = 1.9;
    g.add(head);

    g.position.set(s.x, y, z);
    g.rotation.y = rng() * Math.PI * 2;
    g.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    scene.add(g);
  }

  const hayMat = new THREE.MeshStandardMaterial({ color: 0xc9a94f, flatShading: true, roughness: 1.0 });
  const hayGeo = new THREE.ConeGeometry(0.95, 1.45, 8);
  const haySpots = [
    { x: terX0 + 0.55, i: 0 }, { x: terX0 + 0.55, i: 2 },
    { x: terX0 + 0.55, i: 4 }, { x: terX0 + 1.9, i: 5 }
  ];
  for (const h of haySpots) {
    const m = new THREE.Mesh(hayGeo, hayMat);
    m.position.set(h.x, terStepY(h.i) + 0.72, TER.z + h.i * TER.stepD + TER.stepD * 0.5);
    m.rotation.y = rng() * Math.PI;
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
  }
}
```