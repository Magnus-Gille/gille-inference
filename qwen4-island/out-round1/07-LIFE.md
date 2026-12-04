```js
// ---------------------------------------------------------------------------
// MODULE: LIFE  (uses rng, islandMask, islandHeight, ZONES, scene, animated)
// Goats, llamas, circling birds and a waterfall off the south-west rim.
// ---------------------------------------------------------------------------

// ---- tiny helpers ---------------------------------------------------------
function lfWrapAngle(a) {
  return ((a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
}
function lfTurn(cur, target, rate, dt) {
  const d = lfWrapAngle(target - cur);
  return cur + d * Math.min(1, rate * dt);
}

const lfBox = new THREE.BoxGeometry(1, 1, 1);

// ---- 1. quadruped factory -------------------------------------------------
function lfMakeQuadruped(kind) {
  const goat = kind === 'goat';
  const bodyMat = new THREE.MeshStandardMaterial({
    color: goat ? 0xf2efe6 : (rng() < 0.5 ? 0xc8a06a : 0x9b6b3f),
    flatShading: true, roughness: 0.95
  });
  const hornMat = new THREE.MeshStandardMaterial({ color: 0x9c9a92, flatShading: true, roughness: 0.9 });

  const L = goat ? 1.1 : 1.6;          // body length (along +z = forward)
  const W = goat ? 0.46 : 0.52;        // width
  const BH = goat ? 0.5 : 0.58;        // body height
  const LEG = goat ? 0.55 : 0.85;      // leg length
  const NECK = goat ? 0.34 : 0.95;     // neck length
  const HIPY = LEG;

  const root = new THREE.Group();
  const body = new THREE.Group();
  body.position.y = HIPY;
  root.add(body);

  const addMesh = (parent, mat, sx, sy, sz, px, py, pz) => {
    const m = new THREE.Mesh(lfBox, mat);
    m.scale.set(sx, sy, sz);
    m.position.set(px, py, pz);
    m.castShadow = true; m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  addMesh(body, bodyMat, W, BH, L, 0, BH * 0.5, 0);

  // neck (pivot at the front-top of the body, +x rotation tips forward/+z)
  const neck = new THREE.Group();
  neck.position.set(0, BH * 0.92, L * 0.44);
  body.add(neck);
  const neckMesh = addMesh(neck, bodyMat, W * 0.44, NECK, W * 0.44, 0, NECK * 0.5, 0);

  // head group at the top of the neck
  const head = new THREE.Group();
  head.position.set(0, NECK, 0);
  neck.add(head);
  addMesh(head, bodyMat, W * 0.5, W * 0.46, goat ? 0.36 : 0.42, 0, W * 0.16, W * 0.18);
  // ears
  addMesh(head, bodyMat, 0.07, 0.16, 0.07, -W * 0.24, W * 0.32, -0.02);
  addMesh(head, bodyMat, 0.07, 0.16, 0.07, W * 0.24, W * 0.32, -0.02);
  if (goat) {
    const h1 = addMesh(head, hornMat, 0.06, 0.3, 0.06, -W * 0.2, W * 0.42, -0.05);
    const h2 = addMesh(head, hornMat, 0.06, 0.3, 0.06, W * 0.2, W * 0.42, -0.05);
    h1.rotation.z = 0.35; h2.rotation.z = -0.35;
  } else {
    addMesh(head, bodyMat, 0.1, 0.26, 0.1, 0, W * 0.42, -0.04); // llama snout bump
  }

  // tail
  const tail = addMesh(body, bodyMat, 0.1, 0.26, 0.1, 0, BH * 0.78, -L * 0.52);
  tail.rotation.x = -0.4;

  // four legs, each on its own pivot
  const legs = [];
  const lx = W * 0.34, fz = L * 0.34, bz = -L * 0.34;
  const spots = [[-lx, fz], [lx, fz], [-lx, bz], [lx, bz]];
  for (let i = 0; i < 4; i++) {
    const pivot = new THREE.Group();
    pivot.position.set(spots[i][0], HIPY, spots[i][1]);
    root.add(pivot);
    addMesh(pivot, bodyMat, W * 0.19, LEG, W * 0.19, 0, -LEG * 0.5, 0);
    addMesh(pivot, hornMat, W * 0.21, 0.1, W * 0.21, 0, -LEG + 0.05, 0); // hoof
    legs.push(pivot);
  }

  root.userData = { kind, neck, head, body, legs, BH, LEG, L };
  return root;
}

// ---- 2. spawn + state machine --------------------------------------------
const VZ = ZONES.VILLAGE, TZ = ZONES.TERRACES;
const TEMPLE = { x: -2, z: -6, r: 8.4 };

function lfTerraceStepY(i) { return VZ.y - (i + 1) * TZ.stepH; }

function lfPickZone() {
  const r = rng();
  if (r < 0.5) return { type: 'village' };
  return { type: 'terrace', i: Math.floor(rng() * TZ.steps) };
}

function lfZoneBounds(zone) {
  if (zone.type === 'village') {
    return {
      x0: VZ.x - VZ.w * 0.5 + 2.5, x1: VZ.x + VZ.w * 0.5 - 2.5,
      z0: VZ.z - VZ.d * 0.5 + 2.5, z1: VZ.z + VZ.d * 0.5 - 2.5
    };
  }
  const zA = TZ.z + zone.i * TZ.stepD + 0.95;
  const zB = TZ.z + (zone.i + 1) * TZ.stepD - 0.95;
  return { x0: TZ.x - TZ.w * 0.5 + 2.5, x1: TZ.x + TZ.w * 0.5 - 2.5, z0: zA, z1: zB };
}

function lfNewTarget(zone, fromX, fromZ) {
  const b = lfZoneBounds(zone);
  for (let a = 0; a < 12; a++) {
    const x = b.x0 + rng() * (b.x1 - b.x0);
    const z = b.z0 + rng() * (b.z1 - b.z0);
    if (Math.hypot(x - fromX, z - fromZ) < 1.6) continue;
    if (zone.type === 'village' && Math.hypot(x - TEMPLE.x, z - TEMPLE.z) < TEMPLE.r) continue;
    return { x, z };
  }
  return { x: fromX, z: fromZ };
}

const lfAnimals = [];
function lfSpawn(kind, count) {
  for (let i = 0; i < count; i++) {
    const zone = lfPickZone();
    const b = lfZoneBounds(zone);
    const x = b.x0 + rng() * (b.x1 - b.x0);
    const z = b.z0 + rng() * (b.z1 - b.z0);
    const g = lfMakeQuadruped(kind);
    g.position.set(x, islandHeight(x, z), z);
    scene.add(g);
    lfAnimals.push({
      g, zone,
      heading: rng() * Math.PI * 2,
      speed: 0.6 + rng() * 0.4,
      target: { x, z },
      state: rng() < 0.5 ? 'graze' : 'walk',
      timer: 2 + rng() * 4,
      phase: rng() * Math.PI * 2,
      grazeAmt: rng() < 0.5 ? 1 : 0
    });
  }
}
lfSpawn('goat', 14);
lfSpawn('llama', 8);

animated.push((t, dt) => {
  for (let i = 0; i < lfAnimals.length; i++) {
    const a = lfAnimals[i];
    const g = a.g;
    const ud = g.userData;

    a.timer -= dt;

    if (a.state === 'walk') {
      const dx = a.target.x - g.position.x;
      const dz = a.target.z - g.position.z;
      const dist = Math.hypot(dx, dz);
      if (dist < 0.35 || a.timer <= 0) {
        a.state = 'graze';
        a.timer = 2 + rng() * 4;
      } else {
        a.heading = lfTurn(a.heading, Math.atan2(dx, dz), 3.2, dt);
        const step = Math.min(a.speed * dt, dist);
        g.position.x += Math.sin(a.heading) * step;
        g.position.z += Math.cos(a.heading) * step;
        g.rotation.y = a.heading;
      }
    } else if (a.timer <= 0) {
      a.target = lfNewTarget(a.zone, g.position.x, g.position.z);
      a.state = 'walk';
      a.timer = 6 + rng() * 6;
    }

    // ground follow
    g.position.y = islandHeight(g.position.x, g.position.z);

    // gait
    const walking = a.state === 'walk' ? 1 : 0;
    a.walkAmt = (a.walkAmt || 0) + (walking - (a.walkAmt || 0)) * Math.min(1, dt * 6);
    const swing = Math.sin(t * 8 + a.phase) * 0.55 * a.walkAmt;
    ud.legs[0].rotation.x = swing;    // front-left
    ud.legs[3].rotation.x = swing;    // back-right
    ud.legs[1].rotation.x = -swing;   // front-right
    ud.legs[2].rotation.x = -swing;   // back-left
    ud.body.position.y = ud.BH * 0 + ud.LEG + Math.abs(Math.sin(t * 8 + a.phase)) * 0.035 * a.walkAmt;

    // head: lowered while grazing, level while walking
    const wantGraze = a.state === 'graze' ? 1 : 0;
    a.grazeAmt += (wantGraze - a.grazeAmt) * Math.min(1, dt * 3.5);
    const nibble = a.grazeAmt * Math.sin(t * 3.1 + a.phase) * 0.06;
    ud.neck.rotation.x = 0.12 * (1 - a.grazeAmt) + a.grazeAmt * (1.05 + nibble);
    ud.head.rotation.x = a.grazeAmt * (0.25 + nibble * 0.5);
  }
});

// ---- 3. birds -------------------------------------------------------------
const lfWingGeo = new THREE.BufferGeometry();
lfWingGeo.setAttribute('position', new THREE.Float32BufferAttribute([
  0, 0, 0.16, 0, 0, -0.16, -1.0, 0, 0.02
], 3));
lfWingGeo.computeVertexNormals();
const lfBirdMat = new THREE.MeshStandardMaterial({
  color: 0x3a3a42, flatShading: true, roughness: 1.0, side: THREE.DoubleSide
});

const lfBirds = [];
for (let i = 0; i < 10; i++) {
  const grp = new THREE.Group();
  const bodyMesh = new THREE.Mesh(lfBox, lfBirdMat);
  bodyMesh.scale.set(0.14, 0.12, 0.5);
  bodyMesh.castShadow = false;
  grp.add(bodyMesh);

  const wL = new THREE.Mesh(lfWingGeo, lfBirdMat);
  const wR = new THREE.Mesh(lfWingGeo, lfBirdMat);
  wR.scale.x = -1;
  grp.add(wL); grp.add(wR);

  scene.add(grp);
  lfBirds.push({
    grp, wL, wR,
    r: 25 + rng() * 35,
    y: 45 + rng() * 25,
    speed: (0.16 + rng() * 0.16) * (rng() < 0.5 ? 1 : -1),
    phase: rng() * Math.PI * 2,
    flap: 5 + rng() * 3,
    bob: rng() * Math.PI * 2
  });
}

animated.push((t) => {
  for (let i = 0; i < lfBirds.length; i++) {
    const b = lfBirds[i];
    const a = b.phase + t * b.speed;
    const x = Math.cos(a) * b.r;
    const z = Math.sin(a) * b.r;
    const y = b.y + Math.sin(t * 0.6 + b.bob) * 2.2;
    b.grp.position.set(x, y, z);
    const vx = -Math.sin(a) * b.speed, vz = Math.cos(a) * b.speed;
    b.grp.rotation.y = Math.atan2(vx, vz);
    b.grp.rotation.z = -b.speed * 1.6;
    const f = Math.sin(t * b.flap + b.phase) * 0.75;
    b.wL.rotation.z = f;
    b.wR.rotation.z = -f;
  }
});

// ---- 4. waterfall off the south-west rim ---------------------------------
const lfFall = (function () {
  // find a rim point on the south-west bearing
  const dirX = -0.72, dirZ = 0.69;
  let lo = 0.0, hi = 1.4;
  for (let k = 0; k < 30; k++) {
    const mid = (lo + hi) * 0.5;
    if (islandMask(65 * dirX * mid, 47 * dirZ * mid) > 0.16) lo = mid; else hi = mid;
  }
  const s = (lo + hi) * 0.5;
  return { x: 65 * dirX * s, z: 47 * dirZ * s };
})();

const lfFallTop = islandHeight(lfFall.x, lfFall.z) - 0.2;
const lfFallDepth = 42;

// faint translucent ribbon
const lfRibbonMat = new THREE.MeshStandardMaterial({
  color: 0xa8d8ef, flatShading: true, roughness: 0.4,
  transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide
});
const lfRibbon = new THREE.Mesh(new THREE.PlaneGeometry(3.4, lfFallDepth, 1, 6), lfRibbonMat);
lfRibbon.position.set(lfFall.x, lfFallTop - lfFallDepth * 0.5, lfFall.z);
lfRibbon.rotation.y = Math.atan2(lfFall.x, lfFall.z) + Math.PI * 0.5;
scene.add(lfRibbon);

// falling droplets (120 instanced spheres, looping)
const lfDropMat = new THREE.MeshStandardMaterial({
  color: 0xffffff, flatShading: true, roughness: 0.3, transparent: true, opacity: 0.85
});
const lfDropGeo = new THREE.IcosahedronGeometry(0.13, 0);
const lfDrops = [];
for (let i = 0; i < 120; i++) {
  lfDrops.push({
    ox: (rng() - 0.5) * 2.6,
    oz: (rng() - 0.5) * 0.7,
    phase: rng(),
    speed: 0.22 + rng() * 0.2,
    s: 0.6 + rng() * 0.9
  });
}
const lfDropMesh = new THREE.InstancedMesh(lfDropGeo, lfDropMat, lfDrops.length);
lfDropMesh.castShadow = false;
lfDropMesh.receiveShadow = false;
lfDropMesh.frustumCulled = false;
lfDropMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
scene.add(lfDropMesh);

// little mist puff at the base
const lfMistMat = new THREE.MeshStandardMaterial({
  color: 0xffffff, flatShading: true, roughness: 1.0, transparent: true, opacity: 0.28, depthWrite: false
});
const lfMist = new THREE.Group();
for (let i = 0; i < 6; i++) {
  const m = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 0), lfMistMat);
  m.position.set((rng() - 0.5) * 4, lfFallTop - lfFallDepth + rng() * 3, (rng() - 0.5) * 3);
  m.scale.setScalar(1.4 + rng() * 2.2);
  lfMist.add(m);
}
scene.add(lfMist);

const _lfDummy = new THREE.Object3D();
animated.push((t) => {
  for (let i = 0; i < lfDrops.length; i++) {
    const d = lfDrops[i];
    const f = (d.phase + t * d.speed) % 1;
    const y = lfFallTop - f * lfFallDepth;
    const spread = 1 + f * 1.6;
    _lfDummy.position.set(
      lfFall.x + d.ox * spread + Math.sin(t * 2 + i) * 0.05,
      y,
      lfFall.z + d.oz * spread
    );
    _lfDummy.rotation.set(t * 2 + i, i, 0);
    _lfDummy.scale.set(d.s, d.s * (1 + f * 1.8), d.s);
    _lfDummy.updateMatrix();
    lfDropMesh.setMatrixAt(i, _lfDummy.matrix);
  }
  lfDropMesh.instanceMatrix.needsUpdate = true;

  for (let i = 0; i < lfMist.children.length; i++) {
    const m = lfMist.children[i];
    const p = 1 + Math.sin(t * 0.9 + i * 1.7) * 0.16;
    m.scale.setScalar((1.4 + (i % 3) * 0.7) * p);
    m.rotation.y = t * 0.15 + i;
  }
});
```