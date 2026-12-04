**Art Direction & Technical Plan — "The Floating Isle"**

**Palette (warm sunlit miniature)**
- Grass meadow `#7fae4b`, dry/high grass `#9bb55a`, deep forest `#2f5d34` / canopy shadow `#24492b`
- Rock: pale limestone `#b9b4a8`, shaded rock `#8d897d`, underside cone `#6f6a61`
- Sand `#e8d9a8`, retaining walls / ruins `#a8a294` with darker mortar `#8a8377`
- Thatch roofs `#d9a83f`, gable roofs `#8a5a34`, house plaster `#efe6d2`
- Crop rows: `#c9b451` wheat, `#5f8f3a` greens, `#a86f3c` tilled soil
- Animals: goat `#f6f2e8`, llama `#cfa87a`; birds `#3a3a42`
- Sky: gradient dome `#bfe0f5` → `#eaf4fb`, sun `#fff2d0`, hemisphere sky `#cfe6ff` / ground `#c8b48a`

**Scale**
Island 130 × 95, centred at origin. Mountain peak 46 m at (−22,−20), r 30. Village plateau 40 × 24 at y 8 — houses 3–4 m tall, temple columns 5 m, courtyard tree 9 m. Six terrace steps, each 1.1 m drop / 3.2 m depth, crops 0.5 m. Trees 5–9 m, boulders 0.8–3 m, goats 1.2 m, llamas 1.6 m, birds 0.6 m. Underside inverted cone ~60 m deep, jagged.

**Module fit**
- **TERRAIN** owns `rng`, `islandMask`, `islandHeight`, `ZONES`: analytic height field = base plateau + mountain cone + terrace staircase clamps + noise; mask gives the noisy blob edge and drives beach sand below `0.22`.
- **TERRAIN_MESH** builds the top surface (vertex-coloured by height/mask: sand → grass → rock), the jagged underside cone, and boulders — all InstancedMesh.
- **VILLAGE**, **TERRACES**, **FOREST** place merged/instanced geometry sampled from `islandHeight`, snapped to zone rectangles.
- **LIFE** animates goats/llamas along wandering paths and birds on circular orbits.
- **RENDER** owns `scene`, `animated`, camera fly-around (slow elliptical orbit, gentle vertical bob), fog, sun + fill, and starts with `requestAnimationFrame(frame)` only.

**Premium-diorama cues**
Flat-shaded low-poly with crisp silhouettes; warm key light with cool sky fill and soft contact shadows; slight saturation boost on grass/sand; dense forest reads as a dark mass against bright meadow; tidy crop rows and stone walls give "made by hand" charm; a few birds and grazing animals add life; vignette-like fog and a soft blue void below sell the floating miniature.