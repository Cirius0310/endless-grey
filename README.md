# Endless Grey

A first-person walk across an endless grey expanse, in three.js. One quad, one
draw call, no lights, no textures — fog does all the work of making the
horizon disappear. Built to be a blank canvas: add details later without
touching the movement or debug plumbing.

The blank canvas got filled in: real OSM footprints (step 2), a sun with a
cascaded shadow rig (step 3 — since deleted, see *Lighting & shadows*), chunk
streaming (step 4), detailed facades with **doors you can walk through** (step 5),
**buildings you can climb** — stacked floors, U-turn stairs and railings, the
player's feet riding the same plan the geometry is drawn from (step 6), interiors
that are **lit** by their own ceiling fixtures, with falloff and a density that
survives a real footprint (steps 7–9), **gravity, jumping and falling** (step 10),
sourced models in the scene (step 11), and a **WebGPU renderer** the sun can be
traced through (step 12). You can now walk into a building, climb it, and fall off
the edge of it. **Shadows have come back, ray-traced rather than as a map**: a
compute dispatch traces a screen-space mask (step 13a) that the ground and city
materials sample to shade the world (step 13b); props stay untraced. The sections
below are kept in build order, so each step's measurements stay readable against
the step that produced them — and a step whose rig has since been replaced says
so where it stands.

## Run

```sh
npm run launch       # easy launcher: server + opens your browser (Ctrl+C stops)
./launch.sh          # same thing, double-clickable
npm start            # server only, on http://localhost:8080
```

Open the URL, click to capture the mouse. three.js is vendored in `vendor/`,
so nothing else is needed at runtime. `LAUNCH_NO_OPEN=1` skips the browser
(CI/remote), `PORT=…` changes the port.

Query params: `?city=1` streams the Midtown tileset (see step 4 below),
`?block=1` loads the whole-block spike, `?ui=0` skips the menu (the headless
harness path), `?pos=x,z&yaw=…&pitch=…` places the player.

## Developer console

Backquote (`` ` ``) or the panel's **con** button opens an in-page console —
release the mouse, type commands, press Enter. Closing re-locks the pointer if
the console was opened from a locked state, and the pause menu stays out of the
way while the console owns the mouse.

| Command             | What it does                                   |
| ------------------- | ---------------------------------------------- |
| `help`              | list commands                                  |
| `box [x z w d h]`   | spawn a solid box (no args: 2×2×3, 3 m ahead)  |
| `block <path>`      | load a city block asset (no args: the spike block) |
| `clearblock`        | unload the block, keeping hand-placed boxes    |
| `city <path>`       | load a streamed city (no args: the Midtown tileset) |
| `chunk <sub>`       | `stats` / `list` / `load` / `unload` / `budget` / `grid` / `flush` — inspect and tune streaming |
| `clear`             | remove all boxes                               |
| `tp x z [yaw]`      | teleport                                       |
| `look yaw [pitch]`  | set camera angles                              |
| `pos` / `stats`     | print position / the whole stats object        |
| `walk [s] [run]`    | scripted walk, prints measured speed           |
| `speed [walk] [run]`| set movement speeds                            |
| `sens x`            | sensitivity multiplier                         |
| `grid on\|off`      | ground grid                                    |
| `hud on\|off`       | debug HUD                                      |
| `sound on\|off`     | footstep sound                                 |
| `grain x`           | ground grain multiplier                        |
| `bob on\|off`       | head bob                                       |
| `light …`           | sun + shadow controls (see below)              |
| `shot`              | save screenshot + debug log                    |
| `rec`               | start/stop perf recording                      |
| `js <code>`         | run JS with `__dev` and `DEBUG` in scope       |

Up/Down recall history, Tab completes command names, Esc closes. While the
input is focused the game hotkeys (WASD, G, M, F3…) are inert, so typing never
moves you. Console output also lands in the screenshot debug log.

## Menu

The world doesn't start on load: a title menu (DOM overlay over the live,
blurred world) offers **Start** and **Settings**.

- **Start** hides the menu and requests pointer lock (the click counts as the
  user gesture the lock needs).
- **Settings** swaps in a pane with mouse sensitivity, head bob, footstep
  sound, ground grain, shadows on/off and sun elevation — the same controls as
  the hotkeys/`DEBUG` API, so everything persists to localStorage the same way.
- **Pause**: pressing Esc (or losing pointer lock any other way) brings the
  menu back; held keys are released and velocity zeroed so you don't drift.
- `?ui=0` (the shot harness) skips the menu entirely and drops straight into
  the world, keeping screenshots deterministic.

## Lighting & shadows

`src/lighting.js` is the whole light rig, and it is two lights: **one
`DirectionalLight` sun at intensity 2.2** and **one `HemisphereLight` fill at
1.0** (sky `#bdbdbd`, ground `#8f8f8f`). Forward cost scales with lights ×
fragments, so two is the floor — the hemisphere is nearly free — and the `shadows`
test group pins that inventory exactly, because the pass below is written against
a scene where nothing else is a light.

**The renderer is `WebGPURenderer` (step 12), and that is why the rig is this
small.** The sun used to be a `SunLight`: three cascades fitted to slices of the
view frustum, packed in one 3×2048² atlas, snapped to the texel grid in light
space and refitted when the player crossed a 4 cm step (`src/sunlight.js`,
adapted from the r187 `SunLight` addon). Not one piece of that survives the
migration:

- `SunLight` never called `Light.registerNode()`, so `LightsNode` dropped it with
  `Light node not found` (`three.tsl.js:35221`) and its 2.2 intensity simply did
  not exist — the frame was lit by the hemisphere alone, at every sun elevation.
- The fit was driven by `WebGLShadowMap`, which is not in this build.
  `renderer.shadowMap` still exists, and it is a plain three-key config object
  (`{enabled, transmitted, type}`, `three.webgpu.js:23039`, `enabled: false` by
  default) the backend reads only for the lighting cache key: there is no pass to
  consult it, so its runtime value witnesses nothing.
- The material half was an `onBeforeCompile` rewrite of
  `#define SUN_LIGHT_CASCADES`. `WebGPURenderer` never calls that hook — the
  string occurs nowhere in `three.webgpu.js` — so the injection was dead code
  that silently drew nothing. The ground's GLSL grain and the city's emissive
  channel had the same problem, and both are TSL node graphs now
  (`MeshLambertNodeMaterial` `colorNode` / `emissiveNode` over named uniform
  nodes, in `src/world.js` and `src/massing.js`) — the same maths on the path the
  node backend actually compiles.

So `src/sunlight.js` is deleted rather than parked: keeping the classes would
have kept a sun that lights nothing. **What the migration left behind was a lit,
unshadowed scene** — no atlas, no cascade, no bias, no penumbra, both lights
reaching the shader with nothing darkening anything else. Step 13 put the
darkening back, by a route that has none of those four.

### Shadows come back as a traced mask (steps 13a and 13b)

Not a map, because a browser cannot reach the RT cores at all:

- WebGL 2 tracks GLES 3.0, which predates ray queries; the WebGPU ray-tracing
  proposal (gpuweb#535) is unshipped; Dawn ships no ray-query entry points. RT
  cores are reachable only from native Vulkan/DX12/Metal, so the only compute a
  page can get is **compute on the shader cores**.
- Measured on the RTX 4080 SUPER (~7.7 TFLOP/s): brute-force Möller–Trumbore over
  262144 rays costs **0.30 ms at T=256, 4.58 ms at T=4096 and 19.64 ms at
  T=16384** per dispatch. That is enough for a full-screen mask once a BVH cuts
  the ray×triangle pair count — and the pair count is exactly what the
  brute-force number is paying for, which is why the CPU-built BVH over resident
  geometry is the load-bearing half of the step and not an optimisation of it.
- The pass writes one screen-space mask, **R = sun visibility, G = AO**, and runs
  as raw WGSL on `renderer.backend.device`. TSL's `computeAsync` was ruled out
  for it: it threw `RangeError` on `createBuffer` with `mappedAtCreation`.
- The wiring the composite reads was already in the tree and inert until 13b —
  `castShadow` / `receiveShadow` / `shadowSide` on the sun, the ground, the
  massing and the hand-placed boxes (`src/lighting.js`, `src/world.js`,
  `src/massing.js`, `src/solids.js`), plus the on/off flag the settings pane
  persists. The `shadows` group still states the absence of the *other* kind out
  loud (no light holds a rendered map, `getViewportCount()` is still 1), and that
  stays true of the traced pass: a mask is a storage texture the compute pass
  owns, not an atlas.

**Step 13a is the pass** (`src/raytrace.js`): one compute dispatch per frame,
tracing against a BVH built on the CPU over the geometry that is resident right
now. Four things get a slot in **one shared node/triangle arena**: every resident
chunk, the merged mesh the spike block loader builds (`block.mesh` — 145
footprints, 421959 triangles, one draw call), the ground quad, and the
hand-placed casters. WGSL cannot ask a bind group which binding it came from, so
a buffer pair per chunk is not expressible — with free lists handing out evicted
spans and growth by a GPU-side `copyBufferToBuffer` at double size, so no live
offset ever moves and no CPU mirror of the subtrees exists. Each subtree's AABB is
a top-level root, walked one root at a time. Per texel the shader traces
**2×2 stratified samples inside the 0.533° sun disc** — a penumbra, not a
hard edge — and **8 cosine-weighted hemisphere rays** out to `AO_RADIUS = 1 m`. A
hit texel stores `vec4(lit/4, 1 - occ/8, 0, 1)` (the two divisors are the sample
counts, which is what turns them into 0..1 fractions in an `rgba8` texture), sky
stores `vec4(1, 1, 0, 0)`, and **alpha 0 is the "is there a surface here" flag**
that separates "traced a ground texel that happens to be lit" from "traced
nothing".

The mask is **capped, and at either end effectively half resolution** — both
numbers measured with the full Midtown set resident (51 chunks, 2,030,928
triangles) and the render loop stopped so the queue holds nothing but the pass:
1280×720 traced at full res costs **30.7–32.4 ms** per dispatch against the
16.7 ms a 60 fps frame has, so `MASK_CAP` is an area (640×360 = 230400 texels)
scaled by the viewport's aspect. That lands on **554×415 at the suite's 800×600**
(1.44 screen px per texel) and **640×360 at the 1280×720 cap** (2.0 px); at
554×415 the dispatch measures **9.425 ms**, inside the budget with the frame's own
0.5 ms of draws on top. The mask keeps its own `LinearFilter`, so bilinear
softens a silhouette by ~1.4–2 screen px at those ratios — wider than the
penumbra the texel carries (the 0.533° disc is already smaller than one texel at
that scale), and the reason the composite test averages a 3×3 patch instead of
trusting a single texel.

`stats().queueMs` — renamed from `ms`, because it never measured the dispatch —
read **119.2 ms** in that same session while the dispatch alone measured
9.425 ms. It brackets everything the queue holds (the tail of the previous frame's
render plus any backlog behind it) and is sampled on every 30th dispatch, so read
it as "the queue is behind", never as the price of one mask.

**Step 13b is the composite** (`src/tracedmask.js`): `TracedLambertNodeMaterial`
subclasses `MeshLambertNodeMaterial` and swaps its lighting model for a
`PhongLightingModel(false)` whose sun term multiplies by `mask.r` and whose
hemisphere fill multiplies by `mask.g`. A lighting model and not a `colorNode`,
because the two channels are two different lights and only `lightingModel.direct`
and `.indirect` tell them apart — a `colorNode` scales albedo, which would scale
both terms by one number and scale the interior fixtures with them. The sample is
at `screenUV` (`three.tsl.js`, y = 0 at the top, the orientation the mask is
written in) with the mask's own `LinearFilter`, and both factors are
`mix(1, channel, uTraced)`, so a frame with the composite off is **bit-identical**
to a world that never had a mask. The ground (`src/world.js`) and the city
massing (`src/massing.js`) build their materials as `TracedLambertNodeMaterial`;
**props and the hand-placed boxes stay unmodulated on purpose** — a prop is in
none of the four lists the BVH is built from, so modulating it against a mask
that never traced it would be wrong in both directions (a car in open sun
darkening because a facade behind it is shadowed, and the car's own shadow on the
street never appearing).

Interior emissive rides **above** the mask — it is added after the lighting model
(`three.tsl.js:28277`) — so fixtures stay lit under a traced shadow.

The block path needed its own sync, and missing it is the one way this pass fails
*silently*: `syncChunks` diffs `stream.group.children`, and the spike loader
merges its whole asset into one mesh under a group of its own, so for as long as
the fix was absent the spiked city was drawn, collided and occluded nothing —
buildings cast no shadow anywhere, and a hand-placed box indoors kept its sun
shadow because the box **was** in the caster list. `src/main.js` now calls
`raytrace.syncBlock(block.mesh)` right after `syncChunks`, every frame, with
null when nothing is loaded: one property read and one uuid compare in the steady
state, and one synchronous subtree build — 421959 triangles, not per frame, once
per load — when the mesh changes. The block's triangles ride in `stats().tris`
alongside the chunks' (`chunks` stays the stream count), so the arena identity
`triUsed === (tris + staticTris) * 9` the compaction test reads still holds with
a block resident.

The toggle follows the pass's **real enabled state**, not the master flag:
`src/main.js` writes `uTraced` every frame from `raytrace.enabled`
(`lighting.shadowsOn && initialised && !budgetExceeded`), because a halted pass
keeps its last mask and a frozen screen-space mask applied to a moving camera is
worse than no mask at all.

Visually: at the street canyon (-200, -200) looking -Z, the mask-on frame shows a
diagonal traced shadow edge across the distant facade that the mask-off frame
lacks. The `raytrace` group's ninth test is the same claim in numbers — a 320×240
target (screenUV normalises by the *current* render target's size, so the 800×600
page's mask stays aligned with a smaller one), composite armed then disarmed, the
shadowed point's 3×3-patch luminance dropping by more than 12/255 while a sunlit
control point stays put (|delta| ≤ 1, expected exactly 0).

Tune it live with the **`light`** console command or the settings pane:

```
light shadows on|off        master toggle — stored, and sun.castShadow follows it
light sun <az> <el>         sun direction (degrees); what the trace aims at
light int <sun> <hemi>      light intensities (2.2 / 1.0 by default)
light panels 0..4           interior ceiling fixtures (0 = off)
light map 256..4096         superseded: clamped and stored, nothing sizes
light filter basic|pcf|soft superseded: echoed back, nothing filters
light radius 0..8           superseded: clamped and stored, nothing blurs
```

Shadows on/off and sun elevation persist to localStorage with the rest. The three
superseded knobs still answer — `map` and `radius` with a clamped number, `filter`
with the name echoed back — and print "superseded" beside the answer, so a command
typed against the old rig gets an explanation instead of a silent no-op — and the
`shadows` group pins that the string is there.

## Controls & feel

| Input            | Action                          |
| --------------- | ------------------------------- |
| Menu → Start     | enter the world (pointer lock)  |
| Esc              | pause (menu returns)            |
| Click            | pointer-lock mouse look         |
| WASD / arrows    | walk (2.5 m/s)                  |
| Shift            | run (5.5 m/s)                   |
| Space            | jump (0.59 m rise)              |
| F3               | toggle debug HUD                |
| G                | toggle ground grid              |
| M                | mute / unmute footsteps         |
| `[` / `]`        | camera sensitivity −/+ 10%      |
| `` ` ``          | developer console               |
| `shot` button    | save screenshot + debug log     |
| `rec` button     | start/stop perf recording       |

A small center crosshair is always on (hidden together with the panel via
`?ui=0`, so harness screenshots stay clean).

- Eye height 1.7 m; movement is yaw-only, wish direction normalized
  (diagonals are not faster).
- Mouse look defaults to 0.0011 rad/px. Tune live with `[` / `]` (±10% steps,
  clamped 0.1–5x; the multiplier shows in the F3 HUD) or `DEBUG.setSens(x)`.
- **Footstep audio** is procedural (`src/audio.js`): a low-passed noise burst
  plus a short sine thud per stride, randomised per step so it never sounds
  looped. Tempo follows your stride, character shifts when running. `M` mutes;
  the AudioContext starts on the first click/keypress (autoplay policy).
- Sprinting eases the FOV from 75° to 79° and back (`fovRunKick`).
- **Gravity, jumping and falling** (step 10). `Space` gives a 0.59 m rise at
  18 m/s² — just over `SUPPORT_STEP_UP`, so a ledge you cannot walk onto you can
  jump onto. Walk off an edge and you fall; the landing is exact because the
  support query is asked from where the frame *started*, so a floor crossed
  mid-frame is still caught. A drop under 0.35 m is a step, not a fall, which is
  what lets you walk down a flight of 0.17 m risers instead of being pinned to
  the top of it. Head bob and footstep audio stop in the air; landings get their
  own thud, scaled by impact speed.
- Settings (sensitivity, head bob, mute) persist in localStorage.
- Velocity uses frame-rate-independent exponential smoothing: snappy start,
  firmer braking (2x accel), no ice-skating.
- Subtle head bob (vertical + lateral + roll), amplitude scaled by speed and
  faded in/out smoothly. Toggle with `DEBUG.setHeadBob(false)`.
- All constants live in `PLAYER_DEFAULTS` (`src/player.js`) and `WORLD`
  (`src/world.js`: colours, fog range, grid cell).

## Performance

- 1 draw call for the ground (2 with the sky-gradient background quad):
  a `MeshLambertNodeMaterial` whose `colorNode` carries the procedural grain and
  the optional grid in one pass; the linear fog is the material's `fog: true`
  plus `scene.fog`, not part of the graph. No post-processing, pixel ratio
  clamped to 2, delta-time clamped so tab switches never teleport you.
- There is no shadow caster pass today, so nothing is added while walking: the
  cost is the scene's own meshes and however many props are placed. What the
  traced pass adds is one compute dispatch per frame — **9.425 ms** at 554×415
  against 2,030,928 resident triangles, inside the 16.7 ms budget — and no
  fullscreen pass: the mask is folded into the existing lighting model of the
  two shaded materials, so draw-call and pass counts do not grow. The mask is
  half-res and capped (554×415 at 800×600, 640×360 at the 1280×720 cap) because
  full-res tracing measured 30.7–32.4 ms (*Lighting & shadows*).
- The sky is a 1×256 equirect gradient whose v=0.5 row is exactly the fog
  colour, so ground and sky meet seamlessly at any yaw.
- The ground shader adds world-locked value-noise mottling (±6%, two octaves,
  distance-faded) — a speed reference while walking. Scale it with
  `DEBUG.setGrain(x)` or `?grain=0`; the grid modulates the same pass.
- The ground quad rides along with the player, so the expanse is endless.

## Tests

The headless regression suite (`scripts/test.js` + `scripts/test/`) drives real
Chrome. It is split by area, and every group runs on its own:

```sh
npm test -- collision          # one group
npm test -- planDoor gravity   # anything matching any filter (OR'd)
npm run test:list              # what exists
npm test                       # everything — minutes, so: before committing
```

Filters are case-insensitive substrings of a group name or a test name. Each
group starts from a fresh `?ui=0` page with default settings, so a filtered run
sees exactly what a full run sees. `AGENTS.md` covers the conventions for
writing them.

110 tests in 15 groups: movement math (walk/run/diagonal speeds, axis
directions, yaw-only movement, braking), camera (look signs, pitch clamp,
sensitivity hotkeys + clamps, FOV kick), collision (head-on stop, wall slide,
non-penetration invariant, inside-box escape, corridor gap, empty-world
baseline), doors and interiors (`planDoor` edge choice, dimension clamps and
refusals, determinism and winding-safety; doorway collider passable-at-the-
opening and solid-at-the-wall; enterable lobbies standable and exempt from
`escape()`; facade geometry with vertex colors and winding-consistent
normals; and the end-to-end **walk-in** — a simulated 4-second walk from the
street through the Empire State Building's planned doorway ending up inside the
footprint), **interior verticality** (`planInterior` floor counts, stairwell
placement and refusals, determinism; the support registry answering lobby,
slab, tread and street heights; two simulated climbs — up the first flight to
the landing and around the U-turn onto the first slab; the doorway header and
the slab railings colliding only on the floors they belong to),
**interior lighting** (`planLights` spread and determinism, fixtures clear of
walls, courtyards and the stairwell, the stepped keep-out fallback, no
headroom means no lights; the `emis` attribute present on enterable and sealed
buildings alike with only fixtures and pools emitting; the merged chunk buffer
keeping the channel; and a render A/B proving the fixtures brighten a room and
`0` puts them out), **light falloff** (`buf.fan()` winding and area, every pool
found as a structural `(peak, 0, 0) × 8` run, one fan per fixture, and every rim
landing on the exact colour of the floor it sits on — read back out of the
geometry so the tint and the ramp cannot drift apart), **lighting density** (every
storey of the real asset lit, none sparser than 400 m² per fixture, and a rotated
slab lit along its length — the assertions the old bounding-box lattice fails),
**gravity** (a jump rising 0.589 m and landing on the exact height it left from,
a walk off a 3.4 m deck landing exactly on the apron below at over 9 m/s, a 30 m
drop reaching terminal velocity and *still* landing exactly, and ten 0.17 m
risers walked down without a single airborne frame),
lighting/shadows (the page really got the WebGPU backend and not the silent
WebGL2 fallback, the sun is a `DirectionalLight` at 2.2 with a `HemisphereLight`
beside it and nothing else in the scene, `setSun(az, el)`'s unit vector read back
by inverse trigonometry, the toggle moving `sun.castShadow` and `stats()`
together, the caster wiring surviving inert, map size and penumbra clamped and
*stored* rather than rendered, the `light` console group, and a last test that no
light holds a shadow map — the traced mask is a storage texture the compute pass
owns, not an atlas, and step 13b's composite adds no map of its own, so that stays
true with the mask on screen as well as before it),
the traced mask (a box shadows the ground while open ground stays lit and a
crease loses AO, a lower sun moves the shadow and flips the same pixel, the
toggle stops and resumes the dispatch, the resident set equals the traced set and
`clearCity` frees it, arena occupancy stays inside the device ceiling, and
witnesses that walk the arena to the layouts two blockers needed — a caster
subtree allocated away from the arena head, a freed static span cut into by a
later batch — and assert the picture moves with them, plus a fourth that loads
the city, evicts four fifths of it with the render loop stopped so the repack can
be observed, and requires the mask to come back the same to the precision the
sampler reports — lit and ao rounded to three decimals, alphaMin exact — not a
byte-for-byte claim about the texture), and a ninth that reads the FRAME instead
of the mask: the same scene drawn to a 320×240 target with the composite armed
and then disarmed, where the shadowed point's 3×3-patch luminance has to drop by
more than 12/255 and a sunlit control point has to come back unchanged
(|delta| ≤ 1, expected exactly 0, since `mix(x, y, 0)` is x), and a tenth that
reads the whole mask with the **block** loaded — the merged 421959-triangle mesh
has to put 0.35 of the frame's surface texels into shadow (bound: 0.20) and still
leave 0.65 of them lit (bound: 0.35), against a cleared baseline of none shadowed,
its triangles have to be the ones `stats().tris` counts, and `clearBlock` has to
hand the baseline back. Six texels of that picture are then re-derived in JS from
the mesh's own vertex data — the shader's primary ray and sun disc against a
brute-force nearest hit, no BVH and no code shared with the tracer — and the two
have to agree everywhere but on a texel sitting on a shadow edge, which is what
tells a wrong view apart from a wrong tracer. The view and both bounds come from
a replication of the shader's own arithmetic over the page's own merged geometry,
so the test fails on a wrong picture rather than on a margin; the sourced-asset
loader (a GLB decodes, its relative texture resolves, scale lands in metres, a
sinking model is seated, its collider stops the player at face + radius, clear
removes mesh and collider together, the parse cache holds, a failed load is not
cached), chunk streaming (grid consistency, one-chunk-per-
building, resident fraction, spike/stream geometry equality, collider residency
and eviction leaks, hysteresis, build budget, grid re-chunking, missing tiles),
menu (shows on load, Start hides it, settings pane
controls apply and persist — including shadows + sun — pause re-shows it,
`?ui=0` skips it), console (opens on backquote, typing is inert to the game,
box/clear/tp/pos/help/js commands, history, Start closes it), UI toggles,
localStorage persistence, query params, static-server routing and traversal
safety, the screenshot/perf-recorder endpoints, window resize, and zero
uncaught page errors across the run.

Exits non-zero on any failure. Uses its own server on port 8097
(`TEST_PORT=…` to change) so it never collides with a dev server.

It asks Chrome for the real GPU — headless Chrome will not pick one on its own —
and prints the WebGL renderer string it got, because the suite is frame-rate bound
in places: the streaming build queue drains one chunk per frame, and the same
Midtown load measures 1.1 s at 60 fps against 20.5 s at 3 fps on SwiftShader.
`TEST_GL=software` forces the rasteriser; it is the fallback a machine with no GPU
gets whether or not it asks. The flag pair matters for more than speed now that
the renderer is WebGPU: without it the page can silently drop to the WebGL2
backend, so the `shadows` group's first test asserts `backend.isWebGPUBackend`
before any other claim in the suite is believed.

What the suite deliberately does **not** measure is speed. There is no fps and
no heap-growth assertion: headless Chrome renders through SwiftShader, so the
number describes the machine rather than the code, and it went red on a green
tree (29 fps against a 30 fps line, and a 20-second soak whose only claim was
that the heap grew by less than 50 MB). Cost is pinned structurally instead —
triangles per merged mesh, one chunk per building, one draw call per merged
mesh — which is the part a regression can actually move.

The one ceiling that was removed rather than measured is the total draw-call
budget (step 11). It pinned the *empty* world at `<=2 / <=3 / <=6` draws, which
is a claim about a scene rather than about the pipeline: a sourced prop brings
its own texture and its own `MeshStandardMaterial`, so it can never merge into
the city's single Lambert buffer and is one draw call by construction. The first
prop would have failed it with nothing having regressed. What is worth pinning
still is, and lives where it is true — the block merges to one draw call, one
mesh per streamed chunk. Draw calls remain reported by `DEBUG.stats()`.

One instrument bug worth recording, because it cost an afternoon: the corridor
test walked for a fixed 2 s and asserted the player had cleared a line 0.1 m
ahead of where 2 s of walking lands. Since `dt` is clamped at 50 ms, a loaded
machine *loses* simulated time instead of catching up, so the test failed about
one run in three — on the tree before step 10 as often as after (`-1.27` and
`-1.40` against a `-1.5` line). It now waits for the crossing up to 6 s. The
2-second distance is still measured, by the empty-world baseline test next to
it, which is where it belongs.

## Solids (city groundwork, step 1)

`src/solids.js` gives the controller the concept of a wall while the world is
still empty, so collision bugs surface now instead of after 400 buildings:

- Colliders are static XZ AABBs (`addBox(cx, cz, w, d, h)`); the player is a
  0.35 m circle resolved against them position-only, two passes per frame.
  Velocity is untouched, so diagonal movement cancels only the wall-normal
  component each frame — that *is* wall sliding.
- Spawn a test box with `?box=1`, add more via `DEBUG.addBox(...)`,
  wipe them with `DEBUG.clearSolids()`; the count shows in `DEBUG.stats()`.
- With zero colliders the loop costs nothing and the empty world is
  untouched (regression-checked headlessly: walk distance unchanged).

Verified headlessly: head-on stop lands exactly on face + radius, diagonal
approach slides along the face plane, clear restores free movement.

Next city steps, in order: ~~instancing pipeline~~ → **real-block spike** (done,
below) → ~~shadow strategy for a city~~ (done as step 3, then deleted by step 12;
the strategy that returns is traced, step 13) → **chunk streaming** (done, step 4
below) → **detailed facades + walk-in doors** (done, step 5 below) → **interior
verticality** (done, step 6 below) → **interior lighting** (done, step 7 below) → **light falloff** (done, step 8
below) → **lighting density** (done, step 9 below) → **gravity, jumping and
falling** (done, step 10 below) → **the asset pipeline** (done, step 11 below) →
**the WebGPU renderer** (done, step 12 — *Lighting & shadows* above) → **ray-traced
shadows** (done, steps 13a/13b — *Lighting & shadows* above) → sourced-asset
dressing.

The asset pipeline came next because sourced-asset dressing is not actionable
without it. Three blockers were checked against the repo before starting; all
three are now cleared, and it is worth recording what each turned out to cost:

- **No loader is vendored.** `vendor/` held only `three.core.js` and
  `three.module.js`; `GLTFLoader` lives in three's `examples/jsm`, which was
  never vendored, so there was no code path in the project that could load a
  model file at all. Vendoring turned out to be three files, not one: `r187`'s
  `GLTFLoader` imports `toTrianglesDrawMode` from `utils/BufferGeometryUtils.js`
  and `clone` from `utils/SkeletonUtils.js`, and both of those import nothing but
  `three`. Nothing deeper, and no import-map change beyond the `three/addons/`
  prefix — the `../utils/` specifiers are relative, so preserving three's
  directory layout is what makes them resolve.
- **No licence policy exists.** Step 6's limitations cite "the project's
  no-AI-art rule", and that sentence was the only place the rule appeared. It is
  now CC0-only, recorded per pack in `assets/models/MANIFEST.json` alongside the
  source URL and a sha256 per file, so a licence question has an answer that
  survives the download.
- **No assets have been acquired.** 345 files / 31.6 MB now sit in
  `assets/models/`, re-downloadable from the URL list in
  `scripts/fetch-assets.js` — the same bargain `fetch-block.js` strikes with the
  Overpass cache, and why that directory is gitignored rather than committed.

Two findings from measuring the acquired files, both of which the loader has to
absorb and neither of which the packs disclose:

- **No pack is metric, and within a pack the outliers disagree.** A real traffic
  cone, dumpster and street lamp put the Kenney kits at ×5.0 — except the lamp,
  which wants ×12.6. Kit Cidade's hydrant, bench and bin cluster on ×2.2. So one
  global metres-per-unit is not imprecise, it is wrong by up to 2.5× for
  whatever it was not fitted to; the scale is per family, with a measured
  override per outlier.
- **52 of the 305 models are authored to sink.** Their bounding boxes start
  below y = 0 (mean depth 0.17 units) because they were made to be dropped into
  terrain rather than to sit on a plane. Placed raw they sink into the street,
  so every prop is lifted by its own measured `-min.y` after scaling.

## City groundwork, step 2: the real-block spike

Goal: "an open-world detailed city based on a real city." Before building any
streaming, LOD or instancing machinery, prove the *shape* of the data path on one
real block and measure what it costs. The machinery built against a guess gets
rebuilt; the machinery built against a measurement does not.

```sh
node scripts/fetch-block.js --out=assets/blocks/midtown.json   # OSM -> asset
npm start                                                      # then:
#   http://localhost:8080/?block=1                             # renders it
```

Fetches Midtown Manhattan from OpenStreetMap (145 buildings, 5 courtyards,
tallest 443.2 m — the Empire State Building, which is also the frame origin, so
the data can be checked by eye against reality). Extrudes the footprints,
collides them, and renders the whole block in **1 draw call / 3,052 triangles**
(the step-2 detail level; step 5's facades raise the same block to 136 K
triangles at the same draw-call count).

### The world frame (`src/geo.js`)

Written down once, because it leaks into every asset origin, collider, shadow
fit and streaming tile — a one-line change now, a rewrite later.

- 1 unit = 1 m, Y up, `+X` = east, **`-Z` = north** (so yaw 0 faces north).
- Origin: 40.74844, -73.98566 (Empire State Building).
- Equirectangular projection about the origin using WGS84 per-degree arc
  lengths. **Deliberately not Web Mercator**: Mercator scales distance by
  1/cos(lat), so a Mercator-metre city is silently stretched — 1.28× at Lisbon,
  1.32× at New York — making every in-game distance wrong.
- `toWorld`/`toGeo` are exact inverses (the inverse iterates to a fixed point;
  round-trip error ~0.5 nm at 20 km). Regression-tested.

### Collision: footprints, not bounding boxes (`src/solids.js`)

Buildings collide as **polygon prisms** — a flat edge list resolved
circle-vs-segment, with the footprint's bounding box run first as a broad phase.
An AABB per building would collide with *empty air* at the notch of an L-shape
and let you clip into any facade running diagonally to the grid. Both cases are
regression-tested against synthetic L and 45° footprints.

Two consequences worth knowing:

- **Buildings are hollow shells as far as collision is concerned.** Resolving
  against a boundary is right for walking a city, but a player 50 m inside the
  Empire State Building is not colliding with anything, so `resolve` correctly
  does nothing. `solids.escape(pos, r)` walks to the nearest wall and steps out,
  and `main.js` calls it after a block load — the spike block contains its own
  origin, so without it you spawn inside a lobby and walk around in it forever.
- **Verticality is represented but unused.** Every collider carries `yMin`/`yMax`
  and `resolve` accepts an optional player Y span, defaulting to "everything"
  (which reproduces the old behaviour exactly). When floors and stairs land, the
  controller passes its real span and upper storeys stop colliding — an
  extension, not a second collider system.

### What the spike measured

| | |
| --- | --- |
| buildings / courtyards | 145 / 5 |
| triangles, whole block | 3,052 |
| draw calls, whole block | **1** (merged per chunk) |
| vertices per building, avg | 7.3 after 0.35 m simplification |
| block extent | 624 × 492 m |

145 buildings in one draw call means **merging, not instancing, is the primary
batching primitive** for real footprint data — a footprint is unique geometry and
cannot be instanced. Instancing stays the right tool for genuinely repeated
props (streetlights, signals, benches, window modules), which is what the
original "instancing pipeline" note should have said.

### Known limitations, found by doing it

- **The old shadow rig did not scale to a city — fixed by step 3 below.** It
  fitted a ±40 m ortho volume around the player with `far = 320`: buildings
  beyond 40 m cast nothing, the ESB's top sat behind the shadow camera's near
  plane at every sun elevation tested (−40 m at el 18° up to −311 m at el 80°),
  and only 6–17 of 145 buildings ever entered the volume. The massing also
  received no shadows. `src/sunlight.js` replaced the single fitted volume with
  view-frustum cascades and the massing began to receive. *(Step 12 deleted that
  rig along with the renderer it was fitted by, so nothing casts today; see "Step
  3: city shadows" for the measurements, and the Lighting & shadows section for
  what replaces it.)*
- **View budget contradicts the goal.** `far = 600`, `Fog(60, 380)`. Fine for an
  endless plain; a city has kilometre sightlines. Raising it is trivial but it
  is what makes streaming and LOD mandatory, so it should be deliberate.
- **Merging conflicts with sourced assets.** Geometries only merge within one
  material, and a modelled building has many. Expect per-chunk merging to give
  way to instancing + an atlas + per-building culling once real models arrive.
- OSM `building:part` relations (facade parts) are fetched and skipped with a
  warning rather than silently dropped.

## Step 3: city shadows — the cascaded sun

*(Superseded by step 12. The migration to `WebGPURenderer` deleted the rig —
`SunLight` registers no light node, the fit was driven by `WebGLShadowMap`, and
the material half rode `onBeforeCompile`, which that renderer never calls — so
the measurements below describe a system that is no longer in the tree. They are
kept because they are the reason the rig that returns is a traced mask rather
than a bigger map; see the Lighting & shadows section above.)*

The first deliverable was measurement, not a fix. Frustum-projecting all 145
footprints through the old rig's live shadow-camera matrix (az 180°, el
80/45/25/18°, vantages (40,66), (0,200), (110,0)) gave:

| sun el | buildings with any geometry inside ±40 m | ESB top depth (needs ≥ near) | ground shadow window |
| --- | --- | --- | --- |
| 80° | 6–7 / 145 | −288…−311 m | 3.0–3.1% |
| 45° | 9–12 / 145 | −200…−295 m | 3.5–3.6% |
| 25° | 13–17 / 145 | −87…−209 m | 6.1–6.2% |
| 18° | 13–17 / 145 | −40…−167 m | 7.9–8.0% |

Two independent failures: the tower tops poke through the camera side of the
volume at **every** elevation (the light sat 160 m out, so top depth ≈
160 − 443·sin(el)), and at low sun the tops are also hundreds of metres
outside the ±40 m lateral extent (up to 401 m off-axis), so widening R alone
cannot save them. A framebuffer A/B (render with shadows on, then off, diff
luminance) confirmed the city's signature shadows were simply absent at open
vantages — while inside the bubble the rig was healthy (44% of the near
vantage's frame shadowed).

Session-only what-ifs then showed the knobs are **coupled**: widening R while
moving the light distance or `far` produced non-physical maps (uniform
occlusion at el 80; empty maps at el ≤ 25 once lateral bounds widened at native
distance), because at el ≤ 25 the old shadow camera position
`target + dir·160` lands *inside* the built volume. "Just widen R" was ruled
out by measurement, not opinion — which is what pointed at cascades.

What shipped (`src/sunlight.js`, adapted from the r187 `SunLight` addon):

| | old: single ±40 m map | new: 3 view-frustum cascades |
| --- | --- | --- |
| depth memory | 128 MB (4096²) | 96 MB (3 × 2048² atlas) |
| texel size | 1.95 cm, city clipped away | 4 / 16 / 71 cm per cascade, city covered |
| frame shadow coverage, az 180 el 25 @ (0,200) | ~0% of city shadowed (6.1% ground window) | 47.2% |
| frame shadow coverage, az 180 el 25 @ (110,0) | — | 43.6% |
| frame shadow coverage, az 180 el 80 @ (0,200) | 0.48% | 0.61% (short shadows; correct) |
| draw calls idle / walking | 3 / 4 | 3 / 6 (one caster pass per cascade) |
| fps, headless 720p, static | 48 | 29–44 (SwiftShader; noisy) |
| bias / normalBias | 0 / 0 | 0 / 0, unchanged |

The receiver flip was measured, not assumed: with the massing receiving, frame
coverage is identical to `receiveShadow = false` to two decimals at el 80 and
25 — no coplanar-texel dither at bias 0 — and the test suite pins both halves
(massing receives, boxes still cast only). Remaining costs, honestly: cascade 2's
71 cm texels step visibly in fog-free sightlines (the 2-texel PCF penumbra
hides most of it), and `light map N` now sizes each cascade cell, so the atlas
is 3×N².

## Step 4: chunk streaming

The spike loads a whole asset and merges it into one mesh. That is the right
shape for a *measurement* and the wrong shape for a city you walk through: its
cost is O(asset), so the asset can never grow past what you are willing to pay
for up front, and "endless" is out of the question. Step 4 keeps the same
geometry pipeline and changes only the **unit of residence** — a chunk, not the
asset.

```bash
node scripts/fetch-block.js --tile=128 \
  --out=assets/blocks/midtown-tiles/index.json \
  --lat-min=40.738534 --lon-min=-73.998685 --lat-max=40.758346 --lon-max=-73.972635
#   http://localhost:8080/?city=1        # renders it
```

`src/chunks.js` is the chunk grid; `src/stream.js` is the residency manager;
`src/massing.js` holds the extrusion and material both loaders share.

### The grid, and why the split rule lives in one file

An axis-aligned lattice over world XZ, anchored at the **origin** — not at the
player (a player-anchored grid re-keys every chunk on every step and thrashes
the resident set) and not at the asset bbox (an asset-relative grid slides when
a second asset loads). A building belongs to the chunk containing its footprint
centroid: not "every chunk it overlaps", because a building drawn into four
chunks would be extruded and merged four times, and a courtyard building
straddling a lattice line would z-fight with itself.

The consequence is that a chunk's geometry overhangs its own rect by up to one
building. That is why residency is measured against each chunk's **content
bounds** — the union of its buildings' footprints — and why `distanceToRect`
measures to a rect rather than to a centre: a 128 m chunk's centre is 90 m from
its own corner, so a centre test would load and unload chunks the player is
standing inside of.

Because the runtime *and* the offline fetcher both have to agree on membership
byte for byte, `chunkOfBuilding` is a named export of `src/chunks.js` and
`fetch-block.js` imports it, exactly as it already imports `geo.js`. If they
disagreed, the failure would be invisible: a building lands in tile A, the
runtime looks for it in chunk B, and it either never appears or appears twice.

### The policy

Every frame each chunk is measured against the player. Inside `loadRadius` it
is wanted; outside `unloadRadius` it is dropped. The gap between them is the
hysteresis band, and it is the difference between streaming and thrashing —
without it, walking along a chunk boundary loads and unloads the same tile every
few frames, which is strictly worse than never streaming.

Two independent budgets, because they are bounded by different things:

- **Builds** are CPU (extrude, merge, upload) and are capped by a per-frame
  *time* budget, nearest first. A teleport across the city therefore costs a few
  slightly-long frames instead of one multi-second stall.
- **Fetches** are network and are capped by concurrency (6), pipelined ahead of
  the build queue so a tile is usually decoded before it is needed.

Colliders follow residency rather than data: a chunk's prisms are added when its
mesh is built and removed when it is evicted, under a per-chunk tag
(`chunk:<cx>,<cz>`) so `solids.clearBlock` can still remove the spike block and
leave hand-placed boxes alone. That keeps `solids.count` bounded by the resident
set — the whole point. Eviction frees the GPU buffer and the collider list but
keeps the decoded footprints in an LRU-capped cache (512 tiles), because
re-fetching a tile you just walked out of is worse than holding a few
kilobytes; the cap is what stops "endless" meaning "until the tab dies".

### What it measured

| | spike (whole asset) | streamed, all resident | streamed tileset, default radii |
| --- | --- | --- | --- |
| buildings | 145 | 145 | 864 resident / 4,523 total |
| triangles | 3,052 | **3,052** | 16,284 |
| draw calls (city only) | 1 | 16 | 51 |
| colliders | 145 | 145 | 864 |
| build time | — | 15 ms | 39 ms |
| tiles on disk | 1 file | 1 file | 320 tiles / 2.0 MB |

The two loaders produce **exactly** the same triangle count (3,052) from the
same asset. That is the check that matters: `src/massing.js` is shared, so a
streamed building is bit-identical to a spiked one, and the test suite pins the
equality so the extrusion cannot drift into "the streamed city looks slightly
different". Chunking costs 16 draw calls where merging cost 1 — that is the
price of residency, and it is what frustum culling and the fog give back.

On the 2.5 km tileset, 51 of 320 tiles are resident at the default 420 m radius:
**19% of the buildings, 16% of the tiles, and the collider count is 864 rather
than 4,523.** Teleporting 1.2 km evicts the old set and builds a new one with
colliders tracking the resident set exactly (864 → 305, then 0 on clear).

### Known limitations

- **`far = 600` is still the binding constraint**, and now a deliberate one: the
  load radius (420 m) sits just inside the fog's far plane (380 m is the fog,
  `far` is 600), so a chunk is always complete before any of it is visible and
  pop-in happens in fully-fogged black. Raising `far` without raising the load
  radius would make pop-in visible.
- **Chunk meshes are not LOD'd.** A chunk is either fully built or absent. At
  128 m tiles the geometry is cheap enough that this has not mattered yet, but
  the tileset is only 4,523 buildings; a whole city would want distance-based
  simplification before the merge step.
- **No prefetch by facing direction.** Residency is radial, so streaming costs
  are symmetric around the player. Walking down a street loads the same tile
  count as spinning in place. A velocity-aware bias would cut fetches, at the
  cost of a policy that is harder to test.
- **Tile files are pretty-printed off but the index is not**, and there is no
  binary/Draco path yet. 2.0 MB of JSON for 2.5 km is fine; 100 km² would not
  be.

## Step 5: detailed facades and doors you can walk through

The goal this step serves: *"a detailed city and being able to enter indoor
buildings."* Two deliverables, both in one new file — `src/facade.js` — because
they are two faces of the same problem: a building is only "enterable" if the
wall it is entered through was built by the same code that decided where the
door goes.

```bash
#   http://localhost:8080/?city=1     # spawn is inside the Empire State lobby
```

### Detail from footprints alone

Step 2's extrusion turned every footprint into a plain prism: flat walls, a
roof, no openings. That was the right shape for measuring cost; it is not a
city. `buildBuildingGeometry()` now derives a full facade from the footprint
plus a per-building hash — **no asset-format change, one extra byte of data per
building**:

- **Bay grid** (~3.6 m bays) with a **storefront** of ground-floor glass (some
  bays left as piers), a **window grid** above it (3.3 m first sill, 3.05 m
  floor-to-floor, per-window brightness jitter, ~1-in-9 windows catching the
  sky), a darker **plinth** at the street, a lighter **cornice** under the roof
  line (buildings over 6.5 m), and a **parapet** upstand on every ring —
  courtyards included.
- **Roofs** get occasional **bulkhead boxes** on tall buildings, for skyline
  interest at fog distance.
- **Lobbies** (enterable buildings) get a floor slab, a ceiling at 3.02 m, an
  interior wall liner, a door frame lining the reveal, and — in footprints over
  50 m² — a few furniture boxes deep inside, as an indoor scale reference.
- Every random choice (facade hue, jitter, furniture) comes from an FNV-1a hash
  of the building's OSM id feeding a mulberry32 PRNG. The same building gets
  the same facade across reloads, evict/rebuild cycles and machines — a facade
  that re-rolled on every rebuild would shimmer across the city.

Detail rides **vertex colors** on the existing single-material pipeline: glass
darker than stone, base darker than crown, no texture atlas, still one draw
call per chunk. Both emitters (`quad`, `surface`) are **winding-agnostic** —
each triangle's order is checked against its intended normal and reversed on
mismatch — after this step's first render showed a city that drew 643 K
triangles and displayed nothing: a handful of inverted quads, backface-culled,
is an entire invisible city, and auditing a dozen call sites by hand is how
that bug survives a week.

### One plan, two consumers

`planDoor(b)` picks the building's **longest exterior edge** — the most
street-facing face a footprint offers without any street data — and centres a
1.9 × 2.6 m opening in it. It returns one plan object; two things read it:

- the **geometry** (`buildBuildingGeometry`) cuts the doorway: wall bands split
  around it, storefront and window quads skip it, a frame lines the reveal;
- the **collider** (`src/solids.js` `addPrism`, `enterable: true`) splits that
  same edge into two stubs ending at the jambs, so the opening is passable.

Geometry and collision cannot disagree about where the door is, because they
are reading the same rectangle. 142 of the 145 midtown buildings get a door
(4,434 of 4,523 tileset buildings); the holdouts are sheds under 24 m², which
`planDoor` refuses by area, along with anything under 4 m tall or with edges
too short for a door plus jambs.

Enterable colliders also change resolution semantics: prisms resolve
**two-sided** (the wall repels from whichever face you approach — a doorway
implies exactly this), their **courtyard holes become real walls** (a
courtyard is standable open air, walled by the inner facade), and `escape()`
**skips** them — a lobby is a room, not a spawn trap. Sealed buildings keep
the old inside-escape behaviour untouched (pinned by the existing tests).

### What it measured

| | spike, step 2 | spike, step 5 | streamed tileset, step 5 |
| --- | --- | --- | --- |
| buildings | 145 | 145 | 864 resident / 4,523 total |
| triangles | 3,052 | **136,237** (44.6×) | 656,298 (40×) |
| draw calls (city only) | 1 | 1 | 51 |
| buildings with a door | — | 142 / 145 | 4,434 / 4,523 |
| total chunk build | 15 ms | ~94 ms | 324 ms / 51 chunks |
| doors walkable headlessly | — | ✓ | ✓ (ESB, from the street) |

The 44× triangle increase is the point of the step, and it stays inside the
project's budgets: one draw call per chunk, the 6 ms/frame build budget still
spreads the work across frames, and the headless suite (SwiftShader) stays
green. The streamed city's 656 K triangles are the same geometry the spike
builds — `src/massing.js` still owns the shared build and material, so the
step-4 equality guarantee ("a streamed building is bit-identical to a spiked
one") holds at the new detail level, and the suite pins it.

The acceptance test is a walk, not a screenshot: the suite teleports to a
clear spot 7 m from the Empire State Building's planned doorway, faces it,
holds W for 4 simulated seconds (stepped at 60 Hz through the same
`update → resolve` order the render loop uses — headless rAF runs at a few fps
and the dt clamp would starve the walk), and asserts the player ends up
**inside** the ESB footprint. A sealed building, walked at the same way, ends
up exactly one collision radius short of its wall.

### Known limitations

- **Interiors are single-storey lobbies.** Floors, stairs and upper levels are
  the obvious next step; the lobby ceiling is a placeholder for them.
- **Doors are not street-aware.** The longest edge is a proxy for "the face the
  street is on"; OSM has no door data here, and side-street doors would need
  building height against adjacent lot lines.
- **The lobby liner is flat.** No wainscot, no furniture beyond the placeholder
  block. (Lighting fixtures landed in step 7.)
- **Window "reflections" are fake.** A brighter jitter on ~1-in-9 windows
  reads as sky catch at distance; there is no reflection probe.
- **Courtyards are open air** with walled edges, not dressed space.

## Step 6: interiors you can climb — floors, stairs, supports

Step 5 made a building enterable: one door, one lobby, a ceiling standing in
for everything above it. That is a hole in a wall, not a building. Step 6 turns
an enterable footprint into a stack of floors with a **U-turn stair** between
them, railings you are stopped by, a stairwell the slabs are cut around, and a
controller whose feet actually ride the treads.

### One plan, many consumers (again)

`src/interior.js` owns the interior the way `planDoor` owned the door in step
5: a pure, deterministic planner that every other module reads instead of
re-deriving. `planInterior(building, door)` returns the level count `K`, the
slab heights, the cap-ceiling height, the stairwell hole, every tread as an
axis-aligned box, every railing rect, and a ready-made **support record**. The
facade draws treads and railings from the same arrays the support registry
queries and the collider rig registers — geometry, collision and footing can
never disagree about where the stair is.

The stair is placed by scanning candidate positions relative to the door
(centred first, then symmetrically outward; two families: run perpendicular to
the wall, or run parallel to it) and taking the first fit against the footprint
and its courtyard holes. The scan order is fixed, so the same building always
gets the same stair on every machine — no `Math.random` anywhere in the plan.
The stair rectangle is snapped to the **world axes**, never to the wall's own
angle: OSM footprints run diagonally all the time, and axis alignment turns
every tread, railing and support query into exact AABB tests for free.

Buildings too short (`K = 0`), too small, or too tight for the stairwell keep
the step-5 single-storey lobby exactly as it was; the plan is `null` and
nothing else changes.

### What the geometry does

- **Slabs** stack every 3.4 m up to `MAX_FLOORS = 6` (or until the roof runs
  out of room, whichever comes first — a 443 m tower gets six storeys and a
  cap ceiling, not 130 floors of geometry). Each upper slab is the footprint
  minus the stairwell hole, drawn as a walkable top and a bright underside,
  with rim bands closing the 0.25 m cut edge at the hole and at every
  courtyard edge. The near edge of the hole is flush with the stair's arrival
  end, so the last tread butts up against the slab instead of hanging over a
  gap.
- **The stair**: two flights of ten 0.17 m risers, lanes 1.15 m wide, a landing
  at half height, and 0.9 m railings on the open sides of every slab hole and
  across the back of every landing. Consecutive tread boxes are exactly one
  riser thick and the landing is inset 4 mm from the first flight's top tread,
  so neighbouring boxes never share a coplanar face — the z-fighting discipline
  the facades already follow.
- **Liners per storey**: the step-5 interior liner (the thing that stops a
  one-sided exterior wall from backface-culling away from inside) now runs from
  each floor surface to the underside of the ceiling above, and only the ground
  level splits around the door.
- **Furniture keeps clear** of the stairwell plus a margin, so nothing spawns
  in the shaft.

### Collision and footing become vertical

- `src/solids.js`: prism edges now carry their own Y ranges (`segY`), and a
  planned doorway gains a **header segment** above the opening
  (`door.height..top`). `resolve` takes the player's vertical span and skips
  anything whose Y range misses it: the header is wall for an upper floor and
  nothing at all for the player walking in on the street, from one edge list.
  `addBox` gained `y0/y1`, `invisible` and `tag` options — the railings are
  drawn by the facade and registered as invisible, Y-ranged, tagged colliders.
- `src/supports.js` (new): the walkable-surface registry. Records ride the same
  chunk tags as the prisms, so residency evicts them exactly like colliders.
  `query(x, z, feetY, stepUp)` returns the highest surface the feet could
  reach — street (0) is the floor of last resort. A 0.17 m riser is always
  within the 0.55 m step-up, so climbing needs no stair-specific controller
  code at all: walking into a flight raises the answer, walking off a slab
  edge lowers it.
- `src/player.js`: feet (`groundY`) ease toward the queried support — fast for
  small deltas (the climb reads as one smooth ramp), slower for large ones (a
  drop through the stairwell reads as falling). `ySpan()` hands the collision
  rig the real feet-to-head extent; `teleport` accepts a ground height so
  spawns and tests can stand on a slab.
- `src/main.js`: the loop order is now `player.update(dt, supports)` →
  `solids.resolve(pos, radius, player.ySpan())`, and the spawn snap puts the
  feet on whatever surface is actually under them (lobby slab inside, street
  outside).

### What it measured

| | spike, step 5 | spike, step 6 | streamed tileset, step 6 |
| --- | --- | --- | --- |
| buildings | 145 | 145 | 864 resident / 4,523 total |
| triangles | 136,237 | **315,269** (2.3×) | 1,588,248 (2.4×) |
| draw calls (city only) | 1 | 1 | 51 |
| buildings with an interior | — | 138 / 145 | 845 / 864 resident |
| colliders (prisms + railings) | 145 | 2,605 | 864 + 13,000 |
| total chunk build | ~94 ms | 208 ms | 773 ms / 51 chunks |
| climbed headlessly | — | ✓ (suite walks two flights) | ✓ |

The triangle increase stays inside the project's budgets: still one draw call
per chunk, the build budget still spreads the work across frames, and the
headless suite stays green. The railing colliders are the one count that grew
superlinearly (~13 K boxes for the resident city); the broad phase is one bbox
test each, which the fps tests confirm is noise — a spatial index is the
obvious later optimisation if it ever stops being.

The acceptance tests are climbs, not screenshots: the suite teleports into a
synthetic 30×10 m, 12 m building, walks up the first flight to the landing
(feet at 1.73 m, stopped by the landing railing), crosses to the second lane,
and completes the U-turn onto the first slab (feet at 3.4 m, stopped by the
doorway header) — stepping at 60 Hz through the same `update → resolve` order
the render loop uses. Two more tests pin the Y-filtered collision (header and
railing block only their own floor) and the support registry's answers.

### Known limitations

- **Interiors are lit by hemisphere fill only** (fixed in step 7, below). The
  cap ceiling and slab undersides still carry brightness boosts, which step 7
  keeps: the boosts are what makes a fixture's own ceiling read as a surface.
- **Descending is sticky, not gravity.** Step off an edge and the feet glide
  down to the next surface instead of falling. It is deterministic and
  fall-proof, which is the right trade until jumping and real gravity land.
  *(Fixed in step 10, below — and measured there: the same 3.4 m walk-off that
  here eased down over 18 frames and was still 3.8 cm short of the street,
  still easing, when sampling stopped, now falls 37 frames at 10.8 m/s and lands
  exactly on 0.)*
- **Upper floors are empty rooms.** Furniture is lobby-only for now; dressing
  the storeys (with sourced assets, per the project's no-AI-art rule) is next.
  *(Still true at step 10. What lands first is the pipeline that rule implies —
  see the roadmap in step 1 above.)*
- **Roofs stay unreachable.** The stair stops at the top floor's cap ceiling;
  rooftop access would need a roof door and a parapet walk.
- **The doorway header closes the entrance from above.** An upper-floor player
  cannot walk out of the doorway onto thin air — by design; the stair is the
  way down. If a balcony or fire escape ever lands, it needs its own opening.
- **`MAX_FLOORS = 6`.** Taller buildings keep six storeys and a cap ceiling;
  the void between cap and roof is invisible from both sides, but it is a void.

## Step 7: interiors that are lit — ceiling fixtures and an emissive channel

Step 6 gave a building floors you can climb. It did not give it light: every
room was lit by the same hemisphere fill as the street, so an interior read as a
grey box with a stair in it — the ceiling carried a hand-tuned brightness boost
for exactly this reason, which is a hack standing in for a light source. Step 7
puts a **luminaire on every ceiling** and the light it throws on the floor
underneath it, without adding a single light to the scene.

### Why emissive geometry and not lights

The project's whole rendering budget rests on two rules: one shadow-casting sun
plus one hemisphere fill, and one merged draw call per chunk. Real interior
lights break both. Forward cost scales with lights × fragments, and the resident
city alone carries 845 enterable buildings × up to 6 storeys — a handful of
`PointLight`s per building is not a budget, it is a different renderer.

So the light is **geometry that emits**, carried by a per-vertex float attribute:

- Every building buffer gains one attribute, `emis` (`Float32`, item size 1),
  alongside `position`, `normal` and `color`. A ceiling fixture's down-facing
  face is written with `EMIS_PANEL = 1`; the pool it throws on the floor is
  written with `EMIS_POOL = 0.16` — light *landing*, not a source, so the two
  never read at the same strength. Everything else is `0`.
- `src/massing.js` puts the channel on the material. It shipped as an
  `onBeforeCompile` injection — `attribute float emis` / `varying float vEmis`,
  added to `totalEmissiveRadiance` — and step 12 replaced that with
  `material.emissiveNode = attribute('emis').mul(EMIS_COLOR)`, because
  `WebGPURenderer` never calls the hook. Same maths, and the vertex→fragment leg
  is built by TSL now instead of written by hand.
- `emisColor` is **one shared uniform** (`0xffd9a8`, warm white) rather than a
  per-vertex colour, because the whole point is that the level is adjustable at
  runtime without rebuilding a single buffer. `setEmisLevel(x)` clamps to
  `0..4` and writes it; `DEBUG.setInteriorLight(x)` and `light panels <level>`
  are the user-facing knobs, and `0` is a genuine off switch.
- `MERGE_ATTRS` now lists `emis`, so `mergeGeometries` carries it into the chunk
  buffer. The attribute set has to match across every input or the merge throws
  — which is why sealed buildings get the attribute too, all zeros.

Nothing about this casts a shadow, bounces, or respects a normal. It is a room
that reads as lit, which is what the screenshots were missing.

### One plan, many consumers (a third time)

`planLights(rings, blocked, floorY, ceilY, rand)` joins `planDoor` and
`planInterior` in `src/interior.js`: a pure, deterministic planner. It returns
fixtures in lattice order, each with the rect of light it throws. The facade is
its only consumer today, but the shape is deliberate — the collider rig and the
support registry read the same plan as the geometry, and a light planner that
disagrees with the ceiling is the kind of bug that is invisible until it isn't.

Two decisions carry the design:

- **The count is derived, not capped.** The first implementation used a fixed
  lattice and scanned until it hit `LIGHT_MAX`. Measured against the real asset
  that was badly wrong: **54 of 138 buildings hit the cap and 20 got no light
  at all**, because the cap binds inside the first rows scanned — a 140 × 115 m
  floor plate ended up lit at one end and dark at the other. The column and row
  counts are now derived from the plate's own size at a target spacing
  (`LIGHT_CELL = 4.5 m`) and thinned by one common factor when they overrun
  `LIGHT_MAX = 20`. One factor on both axes keeps the grid square, so a big
  plate is *sparser*, never lopsided.
- **The keep-out steps down instead of giving up.** A tight room can refuse
  every candidate at the full 1.9 m margin — an even column count leaves no
  centred one, and a small footprint runs out of clearance. Rather than return
  `[]`, the margin retries at `1.9 → 0.76 → 0.34`; the last rung only keeps the
  fixture inside the footprint, because a dim room with one light beats a dark
  one. The pool shrinks by the same factor, and the inequality that makes this
  safe is written down at the `LIGHT_MARGIN` constant: the pool's overhang is
  `LUMINAIRE_W × (POOL_SCALE − 1) / 2 = 1.24 m`, strictly under the 1.9 m margin
  already proven clear, so a fixture that passes its fit test implies its pool
  does too. That removed a redundant per-pool `rectFits` on a hot build path.

Fixtures are axis-aligned like everything else, so each fit test is an exact
AABB comparison against the footprint plus its courtyard holes plus the
stairwell shaft — the shaft is passed as `blocked` on every storey whose ceiling
is a slab, and as `null` on the cap ceiling, which has no hole in it. The one
piece of randomness is the storey's orientation (`rand() < 0.5` picks which way
the luminaire runs), drawn from the building's existing id-hashed PRNG, so the
same building gets the same ceiling everywhere.

### What the geometry does

- **A fixture** is a 1.55 × 0.42 m quad hanging 3 cm under the ceiling, facing
  down, at `EMIS_PANEL`.
- **A pool** is the same rect scaled by 2.6, lying 2 cm above the floor, facing
  up, at `EMIS_POOL`. Both offsets are the project's usual z-fighting discipline
  — nothing is ever coplanar with the surface it sits on.
- **Every storey gets a plan**, from the lobby slab up to the cap ceiling, with
  the storey list mirroring the interior liner's exactly: floor at `FLOOR_Y` or
  the slab top, ceiling at the next slab's underside. A single-storey lobby —
  which has no slab to hang from — lights its own ceiling instead.
- **Buildings with no door get the attribute and nothing else.** A sealed
  building is not a room; it is not lit.

### What it measured

Back-to-back on the same machine, `?city=1`, 864 resident buildings:

| | step 6 (HEAD) | step 7 |
| --- | --- | --- |
| resident triangles | 1,588,248 | **1,637,744** (+3.1%) |
| chunk meshes = chunk draw calls | 51 | 51 |
| `renderer.info` calls, one frame | 22 | 22 |
| total chunk build | 753.9 ms | 862.6 ms (+14%) |
| slowest single build | 21.8 ms | 23.5 ms |
| ready | 18,371 ms | 18,737 ms (+2%) |
| scene vertices | 4,764,748 | 4,913,236 |
| emissive vertices | — | 149,208 |

The draw-call invariant is untouched — this is more triangles in the same
buffers, not more objects. The build-time increase is the planner and the extra
quads, and it still lands inside the 6 ms/frame budget spreading: the slowest
single chunk grew 1.7 ms.

Coverage over the whole spike asset (145 buildings, 142 enterable, 138 with an
interior):

| | |
| --- | --- |
| storeys planned | 753 |
| fixtures emitted | 2,588 |
| **storeys with no light** | **0** |
| fixtures per storey | min 1, median 3, max 11 |

The zero is the number that matters, and it is the one the first implementation
failed (20 unlit storeys). The suite pins it three ways: a planner test that a
tight room still lands on a lower keep-out rung and that a storey with no
headroom is not lit at all; a geometry test that the `emis` attribute is present
per-vertex on both enterable and sealed buildings, carries exactly two levels,
and keeps every triangle's winding consistent with its normal; and a **render
A/B** — a private scene holding one synthetic room under hemisphere fill and
nothing else, rendered twice through an offscreen target, asserting the lit
frame is brighter and that `setEmisLevel(0)` puts the fixtures out.

**Correction, added in step 9.** The zero was real and it was the wrong metric.
Counting *presence* hid a median of 174 m² of floor per fixture and one plate lit
by three lamps; the 2,588 fixtures above are only 17.8% of the candidates the
planner generated. Step 9 replaces the sampling domain and raises this to 10,623
fixtures at a median of 52 m² each — see step 9 below.

### Known limitations

- **Light does not travel.** Emissive geometry illuminates the fragment it is on
  and nothing else: no bounce, no shadow, no falloff onto the walls. Step 8 gave
  the floor a real falloff; the walls and the ceiling around a fixture are still
  uniformly dark no matter how close the light is (see step 8).
- **One colour for every building.** `emisColor` is a single warm white; there
  is no per-building tint, no fluorescent-versus-incandescent variety, and no
  way to light a room a colour other than the global one.
- **No light through the stairwell.** The shaft is a keep-out, so a fixture is
  never *above* the hole — correct, since there is no ceiling there, but it
  means the stair itself is never lit from directly over a flight.
- **Fixtures are geometry, so they cost geometry.** 149 K of the resident city's
  4.9 M vertices are emitting quads. That is 3% of triangles for the whole step;
  an instanced fixture pass would make it ~0% and is the obvious optimisation if
  the budget ever binds.
- **Level is global.** `light panels` scales every fixture in the city at once.
  A per-chunk or per-building level would need another attribute or a second
  uniform, and there is no reason to pay for it until someone asks.

## Step 8: light that falls off — the fan primitive

Step 7 put a light on every ceiling and a rectangle of light on every floor.
The rectangles were the problem: walk up to one and it was a pale patch with a
cliff edge, because `quad()` writes one flat emissive level across all six of its
vertices. It read as a decal stuck to the floor rather than as light landing on
it. Step 8 gives the pool an edge to fade out of — and the machinery to do it
was already in place, unused.

### The primitive

`emis` is a **per-vertex** attribute and `vEmis` is a `varying`, so the
rasterizer already interpolates it across a triangle. The only thing making the
pool hard was that `quad()` pushed the same value six times. So step 8 adds one
primitive to `createBuf()`:

```js
buf.fan(cx, cy, cz, rim, nx, ny, nz, centreColor, centreEmis, rimColor, rimEmis)
```

One centre vertex, a ring of rim vertices, and both the colour and the emissive
level ramping from the centre out. Winding is settled the way `quad()` settles
it — one cross product on the first triangle against the intended normal — which
is sound because the rim is a convex ring written in order, so all eight
triangles share one orientation.

A pool is now **eight points on the rectangle's perimeter** (four corners, four
edge midpoints, in order) with the centre at `EMIS_POOL` and every rim vertex at
`0`. Two things fall out of that:

- **The pool covers the whole rect** and reaches zero everywhere on its boundary,
  so there is no edge left to see. Eight triangles instead of two.
- **The falloff is stretched the way a linear luminaire's is.** It runs 2.3 m
  along the fixture's long axis and 0.63 m across it, so the iso-brightness
  contours come out elongated. A single-point *radial* fan would have rounded
  the pool off into a blob under a 1.55 × 0.42 m fixture.

### The rim ramps in colour, not just emission

Zero emission is only half of "vanishes into the floor". The pool is opaque
geometry sitting 2 cm above it, so a rim that is merely *dim* still ends on a
visible seam of the wrong colour. The fan therefore ramps the **colour** too,
from the pool's warm tint at the centre to the exact colour of the floor
underneath.

That made the floor tint a shared fact rather than two coincidences, so the two
HSL triples that were inline in `buildInterior` and `buildBuildingGeometry`
became `FLOOR_LOBBY` and `FLOOR_SLAB` next to the `_c` scratch, with a `tint()`
helper. The surface that draws a floor and the pool that lands on it now read
the same constant. The suite checks the consequence rather than the constant: it
reads the floor's colour back *out of the geometry* and asserts every pool rim
matches one of them, so drifting the two apart fails a test instead of showing
up as a seam in a screenshot.

### What the numbers said, twice

The first render after the fan was correct and too dim. Step 7's flat patch
carried `0.16` across its entire area; the same `0.16` spread over a falloff has
a peak of `0.16` and most of its area well below it, and the room read as
smudged rather than lit. `EMIS_POOL` went to **0.34** — the peak that matches
what the flat patch was doing perceptually, not the number that preserves the
average. `POOL_SCALE` went **2.6 → 3.0** for the same reason from the other
side: the visible core of a falloff is smaller than the rect it lives in.

`POOL_SCALE` has a hard ceiling, and it is worth writing down because it is not
obvious from the constant. `LIGHT_MARGIN` proves a fixture is 1.9 m clear of
every wall, and step 7 relies on the pool's overhang being *inside* that margin
so it never has to fit-test pools at all. The overhang is
`LUMINAIRE_W × (POOL_SCALE − 1) / 2`, which caps `POOL_SCALE` at
`2 × LIGHT_MARGIN / LUMINAIRE_W + 1 = 3.45`. Raising the scale past that needs
the margin raised with it — the inequality is now a comment at the constant with
the arithmetic in it.

### What was rejected

The other half of "light does not travel" — walls and ceilings staying dark next
to a fixture — was looked at and left alone, deliberately:

- **A ceiling spill halo** around each fixture is physically right and the same
  primitive, but at `LIGHT_CELL = 4.5 m` spacing a halo big enough to read
  (≈4.65 m) overlaps its neighbour's, and two coplanar fans z-fight. Sizing the
  halo to the lattice spacing would mean the planner returning the spacing and
  the facade honouring it — a real change to a settled contract, for a subtle
  effect.
- **A wall gradient** has the same shape of problem plus a worse one: fixtures
  are kept 1.9 m from every wall by construction, so an honest wall term needs
  *horizontal* proximity to each fixture, which per-quad-per-storey geometry
  cannot express. A height-only gradient would be brighter at the bottom of the
  wall, which is backwards for a ceiling light.

Both are recorded as limitations rather than faked. The pool was the artifact
anyone actually saw.

### What it measured

Same machine, back to back, `?city=1`, 864 resident buildings:

| | step 7 | step 8 |
| --- | --- | --- |
| resident triangles | 1,637,744 | **1,712,348** (+4.6%) |
| chunk draw calls | 51 | 51 |
| `renderer.info` calls, one frame | 22 | 22 |
| total chunk build | 846.3 ms | 866.0 ms (+2.3%) |
| slowest single build | 19.3 ms | 19.2 ms |
| scene vertices | 4,913,236 | 5,137,048 |
| emissive vertices | 149,208 | 174,076 |

The triangle increase is exactly the predicted one: 12,434 resident pools ×
6 extra triangles = **74,604**, and nothing else moved. Draw calls, build time
per chunk and the slowest single build are all inside noise — the fan is more
vertices in the same buffers, not more work anywhere that is budgeted.

### Known limitations

- **Walls and ceilings still do not receive light.** A fixture lights its own
  face and the floor under it. Nothing bounces, and the ceiling 3 cm from a
  blazing luminaire is exactly as dark as ceiling 30 m away. See *What was
  rejected* for why the two cheap fakes were not shipped.
- **The falloff is piecewise linear.** Eight triangles interpolate linearly, so
  a pool is a tent, not a gaussian. It is smooth at walkthrough distance and
  there is faint faceting if you put your nose against it.
- **The pool is still a rectangle in plan.** The falloff is soft on every edge
  but the footprint is a rect, so two adjacent pools at close spacing would
  merge into a band with a flat middle rather than reading as two lights. *(Step
  9 made this happen for real — at the new density, roughly half the buildings
  have pools that touch along a row. See step 9's limitations.)*
- **`EMIS_POOL` is a tuned constant, not a measured one.** 0.34 was chosen by
  looking at renders. There is no photometric unit anywhere in this project and
  this is not the step where one starts.

## Step 9: lighting density — the row-span fix

Step 7 shipped with a claim in this file that turned out to be true and useless:
**"storeys with no light: 0"**. That metric measures *presence*. Measuring
*adequacy* instead — square metres of floor per fixture — found 753 storeys
keeping only **17.8%** of the fixture candidates the planner generated, a median
of 174 m² per light, and a 16,306 m² floor plate lit by **three** fixtures at
5,435 m² each. A room with one light in it is not a lit room; it is a dark room
with a lamp.

### The diagnosis was wrong first

The first explanation offered was that the lattice was centred on the footprint's
bounding box, so its outer ring sat exactly on the box boundary and the 1.9 m
keep-out rejected the whole ring. That is a clean story and it is false.

Classifying every candidate on a 438 m² building that got exactly one light:

| outcome | count |
| --- | --- |
| lattice candidates (5 × 4) | 20 |
| off the footprint entirely | **14** |
| inside a courtyard | 0 |
| inside the stair shaft | 0 |
| rejected at the box edge | **0** |

The edge ring was never being rejected. The real problem is the *sampling
domain*. `b.area` in the assets is the true shoelace area of `rings[0]`
(`scripts/fetch-block.js`, `area: roundCm(area(rings[0]))`), not a bounding box,
so that 45.1 × 30.8 m box holding 438 m² of floor is a **diagonal slab filling
31.5% of its own box**. Across the asset the fill ratio runs min 0.194, median
0.461, max 0.661 — OSM footprints are heavily rotated, and a box-centred lattice
spends most of its grid on the empty corners. Keep rate tracks fill directly:
27.8% at fill ≥ 0.5 against 12.5% below it.

Worth recording because it is the second time in this project that a plausible
mechanism survived review until it was counted.

### Rows are measured, not latticed

`planLights` now walks the footprint itself. For each row's z it computes the
x-spans the polygon actually occupies at that height — `rowSpans`, an even-odd
scanline that returns a *list* of spans, because a notched footprint has more
than one — and cuts each span into `LIGHT_CELL`-wide cells with a fixture at the
centre of each. A candidate is now only ever generated where floor exists.

**Cell centres, not cell endpoints, and that is the part that took two tries.**
The first version put fixtures at the ends of each span, which is the worst
possible placement on a slanted edge: `rectFits` demands the fixture's whole
keep-out rect clear the wall, and a rect bolted to a diagonal edge always
straddles it. That version lit 682 of 753 storeys — it *fixed* the density and
*introduced* 71 dark rooms. Centring each cell moves every fixture one cell
inboard, which is also how a real lighting plan looks: luminaires are not fixed
to the wall.

The budget is spent by counting rather than guessing. How many fixtures a row
holds depends on the footprint's shape at that z, so `LIGHT_MAX` thins the row
count only after the rows have been asked what they hold.

### What it measured

Coverage over the spike asset (145 buildings, 138 enterable, 753 storeys):

| | step 7–8 | step 9 |
| --- | --- | --- |
| fixtures emitted | 2,588 | **10,623** (4.1×) |
| storeys with no light | 0 | 0 |
| fixtures per storey (median) | 3 | **11** |
| m² of floor per fixture, median | 174 | **52** |
| m² per fixture, p90 | 329 | **106** |
| m² per fixture, worst | **5,435** | **245** |

Distribution of m² per fixture, the measure that actually matters:

| | step 7–8 | step 9 |
| --- | --- | --- |
| under 50 m² | 3 | 340 |
| 50–150 m² | 300 | 384 |
| 150–400 m² | 408 | 29 |
| over 400 m² | 42 | **0** |

Render cost, `?block=1` (the same 145-building asset the density table covers —
note this is a different vantage from the `?city=1` tables above, which use the
~4,500-building tileset):

| | step 8 | step 9 |
| --- | --- | --- |
| resident triangles | 341,353 | **421,973** (+23.6%) |
| chunk draw calls | 1 | 1 |
| collision solids | 2,605 | 2,605 |
| frame time | 39.63 ms | 39.29 ms |

The triangle increase is the predicted one: 8,054 extra fixtures × (2 panel +
8 fan) triangles = 80,540, against a measured 80,620. Draw calls and solids are
untouched — `planLights` feeds geometry only, never colliders, which is why
solids did not move. Frame time did not move either; the cost is vertices in
buffers that were already being drawn.

The A/B, same camera inside building 34633854 (7,702 m², six storeys):

| sparse (step 8) | dense (step 9) |
| --- | --- |
| ![](shots/step9-sparse.png) | ![](shots/step9-dense.png) |

### What it measured that is still wrong

- **Pools now merge into bands.** Step 8 predicted this and listed it as a
  limitation; step 9 made it real. A pool is `LUMINAIRE × POOL_SCALE` = 4.65 m
  on its long axis against a 4.5 m cell pitch, so in a row where the luminaire
  runs along X, adjacent pools touch and read as one continuous strip rather
  than two lights. Half the buildings orient that way. It looks like strip
  lighting, which is not *wrong*, but it is not what the falloff was designed
  to show either. Fixing it means either a longer cell pitch or a smaller
  `POOL_SCALE`, and both trade against the density this step just bought.
- **A narrow diagonal room still gets little light.** A 40 × 9 m slab rotated
  30° gets 4 fixtures. That is correct rather than broken: the 1.9 m keep-out
  demands a 6.74 m clearance envelope in a 9 m room, so only the centre cell of
  each row survives. The keep-out ladder only steps down when *nothing* lands,
  not when a room is under-lit, and teaching it to care about density was
  judged out of scope for a step whose job was the sampling domain.
- **Density is not photometry.** 52 m² per fixture is a plausible office
  spacing chosen by looking at renders. Nothing here is measured in lumens.

The suite pins the density, not just the presence: a new test walks every
storey of the real asset and requires zero unlit storeys, no storey sparser than
400 m² per fixture, and a rotated slab lit along at least half its length. It
fails against the old planner on four separate assertions.

## Step 10: gravity, jumping and falling

Step 6 made interiors climbable and, in the same edit, made descending sticky:
the feet eased toward whatever the support registry answered **in both
directions**, at the same rate. Walk off a slab and you were quietly lowered to
the street over half a second, never airborne, never landing anywhere. Four
steps later, in a six-storey building with a U-turn stair, that is not a
limitation — it is the whole vertical experience being wrong.

The fix is a state machine, not a bigger easing rate.

### Grounded and airborne are different questions

`src/player.js` now keeps `grounded`, `vy` and a coyote timer alongside
`groundY`, and `_vertical` splits on `grounded`:

- **Grounded** — one query decides everything.
- **Airborne** — gravity owns `groundY` until a surface catches it.

The interesting part is that the grounded branch needs only *one* query, and
that falls out of the reach window rather than being an optimisation. The query
is `supports.query(x, z, groundY + CONTACT_EPS, SUPPORT_STEP_UP)` — the highest
walkable surface at or below `groundY + CONTACT_EPS + SUPPORT_STEP_UP`:

- If the answer is **above** the feet, something was found in the reach window,
  so it is a riser to climb.
- If the answer is **at or below** the feet, nothing above the feet was found at
  all — which means the reach window's candidate set contained no member higher
  than `groundY`. The underfoot set is a subset of it and contains the
  underfoot maximum itself, so the max over the superset can be neither smaller
  than the underfoot max nor larger. It is *equal*. The same number answers both
  questions.

That is why `supports.js` grew no second method. The registry still has exactly
one query; the caller reasons about the sign of the answer.

### The thresholds are derived, not felt

| Constant     | Value  | Derived from                                                          |
| ------------ | ------ | --------------------------------------------------------------------- |
| `gravity`    | 18 m/s²| ~2× Earth, so a drop reads as a drop rather than a drift              |
| `jumpSpeed`  | 4.6 m/s| `v²/2g` = **0.589 m** of rise — just over `SUPPORT_STEP_UP` (0.55 m)  |
| `terminalFall`| 28 m/s| `28 × 0.05` = 1.4 m worst frame step, against 3.4 m floor plates      |
| `STEP_DOWN`  | 0.35 m | the 0.17 m stair riser, times ~2 — below it, every step is an edge     |
| `CONTACT_EPS`| 0.02 m | slack so a surface the feet rest on is never read as "just left"       |
| `COYOTE`     | 0.12 s | leaving an edge and pressing Space 50 ms later is not a wasted input   |

`terminalFall` is the one worth spelling out, because it is the anti-tunnelling
guarantee and it is a *consequence* of a clamp that exists for an unrelated
reason. `main.js` clamps `dt` to 50 ms, so the fastest the feet can move in one
frame is `terminalFall × 0.05` = 1.4 m. Floor plates are 3.4 m apart. No fall can
step over a floor it should have landed on. Treads are only 0.17 m apart, so a
hard fall can land a tread or two low — at 28 m/s that is invisible.

### The landing is measured from where the frame started

```js
const next = this.groundY + this.vy * dt;
if (this.vy < 0) {
  const over = supports.query(this.position.x, this.position.z, this.groundY, 0);
  if (next <= over) { /* land exactly on `over` */ }
}
```

The query's reach is `groundY` — the height the frame *began* at — not `next`.
By the time `next` is computed the feet are already below a floor they crossed
during the frame, so querying from `next` would miss it. Querying from the start
height keeps it a candidate, and the landing snaps to it exactly. That is the
difference between "lands on the first surface it met" and "lands one floor
down", and it is why the 30 m drop test can assert an exact landing at 0.

Two smaller decisions in the same block:

- **The jump is edge-triggered** via `_jumpHeld`, so it fires on the press and
  not on the hold. Space left down through a landing must not become an
  automatic bounce.
- **No input buffering.** A jump that was refused is dropped, not queued to fire
  on touchdown. A walking sim has no reason to launch you the instant you land.

### What cannot be jumped

`ySpan()` is feet-to-just-above-head and rises with the body, so the span
correctly moves up during a jump — which means a 0.9 m railing still cannot be
jumped over from either side. And a jump cannot reach a doorway header:
`DOOR_MIN_HEIGHT = 4.0` gives `doorH = min(2.6, H − 1.1) = 2.6 m`, and the peak
of a jump puts the head at 0.59 + 1.8 = **2.39 m**. The two rules that make
interiors walkable in step 6 are both untouched by this step.

Head bob freezes in the air (amplitude fades to zero, phase holds), so the
camera stops pumping as though the player were still walking. Footsteps stop
with it. Landings get their own sound — `audio.land(impact)` scales a low-passed
noise burst and a sine thud by impact speed, from a soft 3.2 m/s tap to a hard
landing at 12+.

### What it measured

All from the suite, which drives `P.update(1/60, S)` directly against a real
`Supports` registry — no renderer, so the numbers are the physics and not a
frame-time sample of it:

| Case                              | Predicted      | Measured                        |
| --------------------------------- | -------------- | ------------------------------- |
| Jump rise (`v²/2g`)               | 0.589 m        | **0.589 m**                     |
| Jump air time (`2v/g`)            | 0.511 s        | **0.511 s** (asserted 0.42–0.62)|
| Launch `vy`                       | 4.6 m/s        | **4.6 m/s**                     |
| Landing after a jump              | exact          | `groundY === 0.06`, `vy === 0`  |
| Walk off a 3.4 m deck (`√(2gh)`)  | 11.06 m/s      | **10.8 m/s**, feet leave at x = 5.01 |
| Flight time for that drop         | 0.616 s        | **0.617 s** (37 frames)         |
| Landing off that deck             | exact          | `groundY === 0`, grounded       |
| 30 m drop                         | clamps at 28   | terminal reached, lands exactly at 0 |
| Ten 0.17 m risers, 10 m of going  | never airborne | **0 airborne frames**, ends grounded at y < 0.05 |

The 10.8 rather than 11.06 is the landing rule working: the touchdown fires on
the frame the feet *cross* the surface, one frame before the speed the closed
form predicts.

### The baseline this replaced, measured

The same 3.4 m walk-off, run against the pre-step-10 build in a separate
worktree so both numbers come from the same machine and the same scene:

| | step 6 (easing) | step 10 (gravity) |
| --- | --- | --- |
| `player.grounded` exists | **no** | yes |
| `player.onLand` exists | **no** | yes |
| Airborne frames | not representable | **37** |
| Time to cover 3.4 m | 18 frames (0.30 s), asymptotic | 37 frames (0.617 s), ballistic |
| Where the feet end up | **0.038 m and still easing** | **exactly 0, `vy === 0`** |
| Landing event | none possible | one, at 10.8 m/s |

Step 6 did not make the fall smaller. It made it not happen: there was no state
in which the player was in the air, so there was nothing to land *from*. The
easing approached the street asymptotically and was still 3.8 cm above it when
the sample stopped.

### Verifying the tests verify

A green suite proves nothing on its own, so both directions of `STEP_DOWN` were
mutated and shown to fail:

- `STEP_DOWN = 0.05` (below the 0.17 m riser) → the descent test fails with
  `{"fell":80,"endY":0,"grounded":true,"x":-12.84}` — 80 airborne frames out of
  300, the stutter-fall down the player's own staircase. 91/92.
- `STEP_DOWN = 100` (unreachable) → the fall test fails. Run against the same
  scene, the mutant never leaves the deck at all:
  `{"airborneFrames":0,"landings":0,"fallRate":0,"leftDeckAtX":null,"frames":400}`.
  The feet still slide down to the street by easing — which is precisely the
  step-6 pathology — but `leftDeckAtX` stays `null`, so the test's
  `|leftX − 5| < 0.15` cannot hold. Both bounds of the constant are pinned.

Both mutants were run after the work was committed and restored with
`git checkout -- src/player.js`, verified by an empty `git diff`.

### Known limitations

- **No crouch, no prone.** `ySpan()` is a fixed 1.8 m, so nothing shorter than
  that is passable even if a future step builds it.
- **No ceiling collision.** The support registry only answers "what is below
  me", and nothing tests the head against a slab above. With 3.4 m floor plates
  and a 0.59 m jump the head tops out at 2.39 m, so there is nothing to hit
  today; a lower ceiling would need a downward query this engine does not make.
- **No fall damage, no landing roll.** `onLand(impact)` exists and is wired to
  audio only; the impact number is available to gameplay and currently is not
  used by any of it.
- **Jump is fixed-height.** No variable jump height from how long Space is
  held, which is a deliberate omission — the hold is deliberately ignored
  elsewhere (`_jumpHeld`), so making it meaningful would contradict that.
- **A fall can land a tread or two low.** Inherent to the 0.17 m tread pitch
  versus a 1.4 m worst-case frame step. Correcting it would mean subdividing the
  fall along Y, which the 3.4 m floor plates do not require.
- **Coyote time after a jump is zeroed, as it should be**, but the coyote timer
  is only reset on a grounded frame — so a long fall that lands on nothing
  (there is always the street, so this cannot happen today) would keep a stale
  grace window.

## Step 11: the asset pipeline — sourced models in the scene

Steps 1–10 built a grey city out of extruded footprints. Step 11 is the first
step whose input is somebody else's geometry: acquire free assets under a
licence that survives being shown to anyone, vendor a loader, and get one model
from a URL to a colliding object in the world.

```sh
node scripts/fetch-assets.js            # CC0 models + PBR textures -> assets/models/
npm start                               # then:
#   http://localhost:8080/?prop=assets/testfix/cone.glb,4,0
```

### What was acquired, and under what rule

CC0 only, and that is the rule now rather than an aspiration: no attribution
string to thread through the UI, no share-alike that would force the
merged-mesh pipeline to publish geometry, no NC clause that bites the moment
this is shown to anyone. Every source is photogrammetric or hand-modelled; none
is AI-generated, which is the rule step 6's limitations allude to but never
state. `scripts/fetch-assets.js` carries the URL list and writes
`assets/models/MANIFEST.json` — source, licence, authors and a sha256 per file —
so a fresh checkout re-makes the tree byte-identically. 345 files / 31.6 MB,
gitignored for the same reason `shots/overpass-cache` is: acquisition has to be
reproducible from a list, not committed as binary.

Three hosts, three different contracts, which is why the fetcher has three code
paths: GitHub serves a tarball by tag, Kenney hands out a signed one-time URL
behind a **referer** gate (measured: 403 without, 2.85 MB zip with — the asset
page sets no cookie at all, so a cookie jar is dead weight), and Poly Haven is a
JSON API that publishes an md5 per file, which catches a truncated CDN response
before it becomes a normal map that lights every surface upside down.

### The loader is three files, not one

`vendor/three/addons/` now holds `loaders/GLTFLoader.js` and the two modules it
imports at r187 — `utils/BufferGeometryUtils.js` (for `toTrianglesDrawMode`) and
`utils/SkeletonUtils.js` (for `clone`). Both import nothing but `three`, so
there is no deeper closure, and the only import-map change is the `three/addons/`
prefix: the `../utils/` specifiers inside `GLTFLoader` are relative, so
preserving three's directory layout is what makes them resolve.

Scanning all 305 acquired GLBs decided what *not* to vendor: the only extension
any of them uses is `KHR_texture_transform`, which is built into `GLTFLoader`,
and there are zero skinned primitives. So no Draco decoder, no meshopt decoder,
no KTX2 transcoder — `setDRACOLoader`, `setMeshoptDecoder` and `setKTX2Loader`
are all unavailable and unnecessary. `SkeletonUtils` is vendored because the
import is static, and is never called.

### Scale is per family, because the packs disagree with each other

`src/measure-props.js` reads the POSITION accessor min/max straight out of each
GLB's JSON chunk, so the numbers below cost no browser. A real traffic cone
(~0.47 m), dumpster (~1.25 × 1.9 m) and the fact that all three Kenney models
scale together put those kits at **×5.0** — except the street lamp, which wants
**×12.6**. Kit Cidade's hydrant, bench and bin cluster on **×2.2**, and its own
README is explicit that props use a "toy" scale matched to its 2×2-unit lots, so
the spread is the pack's design rather than a defect.

One global metres-per-unit is therefore not imprecise but wrong by up to 2.5×
for whatever it was not fitted to. `src/props.js` carries the measured cluster
per family plus a measured override per outlier, and *reports* the size it
produced rather than trusting it. What the defaults yield, measured through the
loader: cone 0.47 m, dumpster 1.38 × 1.85 m, hydrant 0.72 m, bench 1.58 m, lamp
8.51 m. Kit Cidade's vehicles do not survive the default — `carro` comes out
2.03 m long — because the pack scales vehicles against its lots, not against the
furniture; they want roughly ×4.9 and have no override yet.

### Seating is not optional

52 of the 305 models have a bounding box starting below y = 0, mean depth 0.17
units, because they were authored to be dropped into terrain rather than to sit
on a plane. Placed raw they sink into the street. Every prop is lifted by its
own measured `-min.y`, taken from the world-space box *after* scaling so the
offset absorbs the scale instead of fighting it.

### A prop is its own draw call, and that is the accepted cost

`src/merge.js` merges same-material geometry into one buffer. A sourced prop
brings its own texture and its own `MeshStandardMaterial`, so it can never join
the city's single Lambert buffer — one prop, one draw call. That is why the
draw-call ceiling in the `ui` group was **removed** in this step rather than
widened: it was pinning `<=2 / <=3 / <=6` draws on the empty world, which is a
claim about the scene rather than about the pipeline, and the first prop would
have broken it without anything having regressed. The structural claims under
it are still pinned where they are true — the block merges to one draw call
(`scripts/test/city.js`), one mesh per streamed chunk. Draw calls remain
reported by `DEBUG.stats()`: measured, no longer asserted.

Props also keep their own `MeshStandardMaterial` rather than being converted to
the city's Lambert. Converting would mean rewriting every texture channel and
losing the PBR maps that were fetched specifically for them.

### Verified headlessly

`scripts/test/props.js`, 9 tests against two committed fixtures
(`assets/testfix/`, 36 KB) — committed precisely because `assets/models/` is
gitignored, and a group that cannot run on a fresh checkout protects nothing.
They pin: the GLB decodes (66 triangles, not an empty container); the relative
`Textures/colormap.png` path resolves and the map is a decoded 512 px image (the
failure mode is a flat-white model that still renders, so it cannot be eyeballed
into a pass); an explicit scale lands in world metres; a model that sinks in its
file is seated at world y = 0; **a prop collider stops the player at face +
radius**, by the same arithmetic the hand-placed box test uses with the collider
coming from geometry instead of a literal; `clearProps` removes mesh and collider
together, so no invisible wall outlives its model; 20 repeat placements resolve
from the parse cache; clearing the last placement of a URL frees its geometry and
textures while clearing an earlier one leaves the surviving mesh drawable; and a
failed load is not cached, so a typo cannot poison the URL forever.

### The parse cache owns the GPU resources, and only it may free them

Clones do not own anything. `Mesh.copy` assigns `source.geometry` and
`source.material` **by reference**, so a hundred cones share one BufferGeometry,
one material and one texture upload — which is what makes the cache worth having
and what makes per-instance disposal impossible: disposing a clone's geometry
would blank every other instance of that URL. Disposing the *template* while a
clone is still in the scene is the same bug wearing a different name.

So the cache entry is the sole owner and carries a refcount. `load` takes a ref
after its decode lands, `clearByTag` gives one back, and the entry is torn down
at zero — geometry disposed, every material disposed, and every texture channel
found by scanning the material's own properties rather than naming them, so an
`aoMap` or `emissiveMap` this loader has never heard of is released too. Before
this, `clearProps` did `group.remove(root)` and stopped: the Object3D was gone
and the VRAM under it was not, with nothing left that could reach it. `DEBUG.
propStats().cache` reports `{ urls, released }` so the release is measurable
rather than assumed.

This matters more than the current hand-placed props suggest. The leak was
bounded only because props are placed by hand and the test harness clears them
between groups; the moment a placement system puts a few thousand on the street,
an unrefcounted cache is unbounded.

### Known limitations

- **No placement system.** Nothing here knows what a sidewalk is. Props are
  placed by an explicit call or a `?prop=` query param; dressing a street is the
  next step.
- **Kit Cidade vehicles are the wrong size** at the family default (see above).
- **No LOD, no instancing.** A prop is a mesh; a hundred cones are a hundred
  draw calls. `InstancedMesh` is the obvious answer once placement produces
  repeats, and is not built.
- **Props do not stream.** They are added to one group and stay there; chunk
  residency and eviction do not apply to them yet, so a dressed city would hold
  every prop resident regardless of distance. Their resources are not stuck
  though — the refcounted cache releases a URL when its last placement is
  cleared, which is the hook a streaming step would hang chunk eviction on. What
  is missing is the per-chunk placement list that would call it.
- **No shadow tuning, and nothing to tune yet.** Props carry `castShadow` and
  `receiveShadow` like every other mesh, but no pass reads them (step 12 deleted
  the rig, step 13 is the traced one), so a prop's contact with the street is
  lit-only today.
- **Texture resolution is fixed at 1k** by the fetcher's default. `--res=2k`
  exists and nothing selects per-object.

## In-page panel (bottom right)

- **shot** — renders a fresh frame, saves `shots/screenshot-<ts>.png` plus
  `shots/debug-<ts>.log` (timestamp, URL, viewport, `DEBUG.stats()`, and a
  300-entry console/unhandled-error ring buffer). Files are written by the
  dev server (`POST /save-screenshot`), so they land in the project folder.
- **rec** — records per-frame metrics while you play: raw samples
  `[elapsedMs, frameMs]` plus JS heap. On stop it writes
  `shots/perf-<ts>.json` with a summary (avg/median/p95/p99/max frame ms,
  fps, long-frame counts over 20/33/100 ms, heap start/end) and the raw
  samples, and prints a one-line verdict in the panel.

Both are also on the DEBUG API (`DEBUG.screenshot()`, `DEBUG.startRec()`,
`DEBUG.stopRec()`), so `scripts/shot.js --eval` can drive them. The panel is
hidden from harness screenshots unless you pass `--ui`; `?ui=0` hides it in
the browser too.

## Debugging

**HUD (F3 or `?hud=1`)** — fps, frame ms, draw calls, position, speed, fov,
step count, bob/grid/sound/grain state, plus a rolling 240-frame frame-time
sparkline with 60/30 fps guide lines (redrawn every frame while visible).

**URL params** — `?pos=x,z&yaw=deg&pitch=deg&bob=0&grid=1&hud=1`

**`window.DEBUG` API** (used by the screenshot harness):

| Call | Effect |
| ---- | ------ |
| `DEBUG.stats()` | JSON snapshot: fps, ms, drawCalls, position, speed, settings |
| `DEBUG.teleport(x, z, yawDeg?)` | move player, zero velocity |
| `DEBUG.look(yawDeg, pitchDeg)` | set view angles |
| `DEBUG.press(code, down)` / `DEBUG.releaseAll()` | simulate keys (`KeyW`, `ShiftLeft`, …) |
| `DEBUG.walkFor(seconds, {run})` | hold W for N s, returns `{distance, avgSpeed}` |
| `DEBUG.setSpeeds({walk, run})` | retune speeds live |
| `DEBUG.setHeadBob(on)` / `DEBUG.setGrid(on)` / `DEBUG.setHud(on)` | toggles |
| `DEBUG.setShadows(on)` / `DEBUG.setShadowMap(n)` / `DEBUG.setSun(az, el)` | lighting (`setShadowMap` clamps and stores — no pass reads it yet) |
| `DEBUG.loadBlock(path)` / `DEBUG.clearBlock()` | spike block (whole asset, 1 draw call) |
| `DEBUG.loadCity(path?)` / `DEBUG.clearCity()` | streamed city; resolves with the cost record |
| `DEBUG.streamStats()` / `DEBUG.streamResident()` | streaming cost record / resident chunks |
| `DEBUG.setStreamRadii({load, unload})` / `DEBUG.setStreamBudget(ms)` | streaming policy |
| `DEBUG.setStreamGridSize(n)` | re-chunk a monolithic asset (tilesets refuse) |
| `DEBUG.screenshot()` / `DEBUG.startRec()` / `DEBUG.stopRec()` | panel actions |

`window.__dev` exposes `{renderer, backend, scene, camera, player, world,
lighting, solids, supports, block, stream, props, menu, console}` for deeper
poking from `--eval`. `backend` is the migration's canary:
`backend.isWebGPUBackend` is false whenever `init()` silently fell back to
WebGL2, which no other observable reveals.

## Screenshots & scripted actions (headless)

`scripts/shot.js` drives system Chrome via puppeteer-core, waits for
`DEBUG.ready`, runs actions, screenshots, and prints stats as JSON. It starts
`scripts/serve.js` itself if the URL isn't reachable.

```sh
node scripts/shot.js shots/a.png --walk 3              # walk 3 s, verify speed
node scripts/shot.js shots/b.png --run --walk 2        # sprint
node scripts/shot.js shots/c.png --tp 12,-34 --look 25,-20 \
    --eval "DEBUG.setGrid(true); DEBUG.setHud(true)"   # arbitrary page JS
```

Flags: `--url --w --h --tp x,z --look yaw,pitch --walk s --run --wait ms
--eval js --hud --chrome path`.

## Layout

```
index.html          page, import map, HUD/hint/panel DOM
src/main.js         WebGPURenderer (async init + backend canary) + loop + wiring
src/world.js        ground quad, lit node material (grain + grid + fog), follow
src/lighting.js     sun + hemisphere fill; the shadow knobs it stores, not renders
src/solids.js       static AABB colliders + circle resolution (city step 1)
src/geo.js          world frame: lat/lon -> metres, ring cleanup (city step 2)
src/block.js        spike block loader: whole asset, one merged mesh
src/massing.js      shared chunk build + material + emissive channel (step 7,
                    a node graph since step 12)
src/facade.js       facade detail, door planning, enterable buildings (step 5)
                    quad/fan emitters, light pools (step 8)
src/interior.js     interior planning: floors, U-turn stair, railings (step 6)
                    light planning: ceiling fixtures and floor pools (step 7)
src/supports.js     walkable-surface registry: what the feet stand on (step 6)
src/chunks.js       chunk grid + the membership rule the fetcher shares
src/stream.js       chunk streaming: residency, hysteresis, tile fetch, eviction
src/props.js        sourced models: GLB load, per-family scale, seating (step 11)
src/menu.js         title menu: Start / Settings pane / pause-on-unlock
src/console.js      developer console: command language + history + tab-completion
src/player.js       first-person controller (input, movement, bob)
src/ui.js           panel: screenshot + perf recorder + console ring buffer
src/audio.js        procedural footsteps (WebAudio, no assets)
src/settings.js     localStorage settings store
src/debug.js        HUD + window.DEBUG API
scripts/serve.js    zero-dependency static server + save endpoints
scripts/launch.js   launcher: server + open browser
scripts/shot.js     headless screenshot/action harness
scripts/test.js     regression suite runner: filters, --list, reporting
scripts/test/       one module per test group + the shared harness
scripts/fetch-block.js  OSM -> block asset, or --tile=N -> tileset
scripts/fetch-assets.js CC0 models + PBR textures -> assets/models/ (step 11)
scripts/measure-props.js  GLB bounds in file units, read from the binary
launch.sh           double-clickable launcher
assets/testfix/     committed GLB fixtures for the props group (36 KB)
vendor/             three.js WebGPU build (r187: three.webgpu.js + three.tsl.js,
                    three.core.js; three.module.js unused but kept) + addons/
                    (GLTFLoader, step 11)
shots/              screenshot/perf/debug-log artifacts + examples
AGENTS.md           working conventions for agents (tests, commits, style)
```