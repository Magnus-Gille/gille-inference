```js
// ---------------------------------------------------------------------------
// MODULE: RENDER  (owns `scene`, `animated`)
// ---------------------------------------------------------------------------
const scene = new THREE.Scene();
const animated = [];

// --- local, private PRNG (must NOT use TERRAIN's `rng` at top level) --------
function mulberry32Local(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const cloudRand = mulberry32Local(90210);

// --- Renderer --------------------------------------------------------------
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// --- Sky dome (inverted sphere, vertical gradient) --------------------------
const HORIZON = new THREE.Color('#f2e3c6');
const ZENITH = new THREE.Color('#6fa8dc');
const NADIR = new THREE.Color('#dfeaf2');

const skyMat = new THREE.ShaderMaterial({
  side: THREE.BackSide,
  depthWrite: false,
  fog: false,
  uniforms: {
    cHorizon: { value: HORIZON },
    cZenith: { value: ZENITH },
    cNadir: { value: NADIR }
  },
  vertexShader: `
    varying vec3 vWorldDir;
    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vWorldDir = wp.xyz - cameraPosition;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: `
    uniform vec3 cHorizon;
    uniform vec3 cZenith;
    uniform vec3 cNadir;
    varying vec3 vWorldDir;
    void main() {
      float h = normalize(vWorldDir).y;
      vec3 col = mix(cHorizon, cZenith, smoothstep(0.0, 0.55, h));
      col = mix(col, cNadir, smoothstep(0.0, -0.45, h));
      gl_FragColor = vec4(col, 1.0);
    }`
});
const skyDome = new THREE.Mesh(new THREE.SphereGeometry(900, 32, 20), skyMat);
skyDome.frustumCulled = false;
scene.add(skyDome);

scene.fog = new THREE.FogExp2(HORIZON.getHex(), 0.0016);

// --- Lighting --------------------------------------------------------------
const hemi = new THREE.HemisphereLight(0xcfe6ff, 0xc8b48a, 0.9);
scene.add(hemi);

const sun = new THREE.DirectionalLight(0xfff2d0, 2.6);
sun.position.set(118, 158, 86);            // high, south-east
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.camera.left = -75;
sun.shadow.camera.right = 75;
sun.shadow.camera.top = 75;
sun.shadow.camera.bottom = -75;
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 420;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.6;
sun.target.position.set(0, 0, 0);
scene.add(sun);
scene.add(sun.target);

// --- Clouds: 12 clusters of 6-10 low-poly icosahedrons (single InstancedMesh)
const CLOUD_CLUSTERS = 12;
const clusters = [];
let cloudCount = 0;
for (let c = 0; c < CLOUD_CLUSTERS; c++) {
  const n = 6 + Math.floor(cloudRand() * 5);       // 6..10
  const ang = cloudRand() * Math.PI * 2;
  const rad = 260 + cloudRand() * 420;
  const below = cloudRand() < 0.7;
  clusters.push({
    n,
    pos: new THREE.Vector3(Math.cos(ang) * rad, below ? -70 - cloudRand() * 110 : 20 + cloudRand() * 60, Math.sin(ang) * rad),
    vel: new THREE.Vector3((cloudRand() - 0.5) * 1.6, 0, (cloudRand() - 0.5) * 1.6),
    puffs: []
  });
  for (let i = 0; i < n; i++) {
    const s = 12 + cloudRand() * 22;
    clusters[c].puffs.push({
      off: new THREE.Vector3((i / n - 0.5) * 2.2 * s + (cloudRand() - 0.5) * s, (cloudRand() - 0.5) * s * 0.28, (cloudRand() - 0.5) * s * 0.9),
      scl: new THREE.Vector3(s * (0.9 + cloudRand() * 0.6), s * (0.42 + cloudRand() * 0.2), s * (0.9 + cloudRand() * 0.6)),
      rotY: cloudRand() * Math.PI * 2
    });
    cloudCount++;
  }
}

const cloudGeo = new THREE.IcosahedronGeometry(1, 0);
const cloudMat = new THREE.MeshStandardMaterial({
  color: 0xffffff, flatShading: true, roughness: 1.0, metalness: 0.0,
  transparent: true, opacity: 0.72, depthWrite: false, fog: false
});
const cloudMesh = new THREE.InstancedMesh(cloudGeo, cloudMat, cloudCount);
cloudMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
cloudMesh.frustumCulled = false;
cloudMesh.castShadow = false;
cloudMesh.receiveShadow = false;
scene.add(cloudMesh);

const _dummy = new THREE.Object3D();
let _ci = 0;
animated.push((t, dt) => {
  for (let c = 0; c < clusters.length; c++) {
    const cl = clusters[c];
    cl.pos.addScaledVector(cl.vel, dt);
    if (cl.pos.x > 720) cl.pos.x = -720;
    if (cl.pos.x < -720) cl.pos.x = 720;
    if (cl.pos.z > 720) cl.pos.z = -720;
    if (cl.pos.z < -720) cl.pos.z = 720;
    cl.pos.y += Math.sin(t * 0.21 + c) * 0.35 * dt;
    for (let i = 0; i < cl.puffs.length; i++) {
      const p = cl.puffs[i];
      _dummy.position.set(cl.pos.x + p.off.x, cl.pos.y + p.off.y, cl.pos.z + p.off.z);
      _dummy.rotation.set(0, p.rotY, 0);
      _dummy.scale.copy(p.scl);
      _dummy.updateMatrix();
      cloudMesh.setMatrixAt(_ci++, _dummy.matrix);
    }
  }
  cloudMesh.instanceMatrix.needsUpdate = true;
});

// --- Camera ----------------------------------------------------------------
const camera = new THREE.PerspectiveCamera(35, window.innerWidth / window.innerHeight, 0.5, 3000);
const camTarget = new THREE.Vector3(0, 6, 0);
const START_ANGLE = Math.PI * 0.25;   // first frame: south-east, three-quarter overhead

animated.push((t) => {
  const a = START_ANGLE + (t * Math.PI * 2) / 40;                 // 40 s per orbit
  const radius = 132.5 + 17.5 * Math.sin(t * 0.13);               // 115 .. 150
  const height = 57.5 + 12.5 * Math.sin(t * 0.09 + 1.0);          // 45 .. 70
  camera.position.set(Math.cos(a) * radius, height, Math.sin(a) * radius);
  camTarget.set(
    1.8 * Math.sin(t * 0.11),
    6 + 1.3 * Math.sin(t * 0.07),
    1.8 * Math.cos(t * 0.09)
  );
  camera.lookAt(camTarget);
});

// --- Main loop -------------------------------------------------------------
const startTime = performance.now();
let lastTime = startTime;

function frame() {
  requestAnimationFrame(frame);
  const now = performance.now();
  const t = (now - startTime) / 1000;
  const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
  lastTime = now;

  for (let i = 0; i < animated.length; i++) animated[i](t, dt);

  renderer.render(scene, camera);
}
requestAnimationFrame(frame);
```