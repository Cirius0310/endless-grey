# Endless Grey

A first-person walk across an endless grey expanse, in three.js. One quad, one
draw call, no lights, no textures — fog does all the work of making the
horizon disappear. Built to be a blank canvas: add details later without
touching the movement or debug plumbing.

## Run

```sh
npm run launch       # easy launcher: server + opens your browser (Ctrl+C stops)
./launch.sh          # same thing, double-clickable
npm start            # server only, on http://localhost:8080
```

Open the URL, click to capture the mouse. three.js is vendored in `vendor/`,
so nothing else is needed at runtime. `LAUNCH_NO_OPEN=1` skips the browser
(CI/remote), `PORT=…` changes the port.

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

`src/lighting.js` is the project's light rig and shadow strategy — the cheapest
*real* shadow system three.js supports, built instancing-ready:

- **One shadow-casting sun + one hemisphere fill.** Forward cost scales with
  lights × fragments, so two lights is the floor (hemisphere is nearly free);
  each shadow-casting light adds one caster pass + one receiver lookup, so we
  keep exactly one.
- **Fitted, snapped, throttled shadow camera.** The ortho shadow volume is
  fitted tight to the visible region around the player (~80 m across, not the
  world), snapped to the shadow-map texel grid so it never shimmers, and
  updated only when you cross a texel step or solids change
  (`shadowMap.autoUpdate = false` + `needsUpdate` on move). Standing still
  costs **zero** shadow draw calls; walking adds exactly one caster pass per
  caster group.
- **First-hit depth map, no biases.** Casters render `DoubleSide`, so the map
  stores the first surface each light ray hits. The default `BackSide` pass
  stores the far face instead, and at a ground contact that exit point
  converges onto the receiver — the depth margin collapses and the shadow
  detaches from its caster's base (peter-panning). With first-hit depth,
  `bias` and `normalBias` both stay at 0 (they were the peter-pan sources) and
  contacts stay glued from steep to grazing suns.
- **Solids cast but do not receive.** A caster's lit face is coplanar with its
  own shadow-map texels; PCF's per-pixel rotated Vogel disk averages that
  self-comparison into a woven dither, and no bias removes it (equality is
  exact). Only the ground receives, where the first-hit map has a metres-wide
  margin at every contact.
- **PCF filtering** (5-tap Vogel disk, width = `light radius` texels) on a
  4096² map over the ±40 m volume — ~2 cm per texel, so silhouette steps and
  shadow crawl in motion stay at a pixel or two, with a soft penumbra and
  without the extra blur passes of `PCFSoftShadowMap` or the bleeding of `VSM`.
- The ground is a `MeshLambertMaterial` (lit, shadow-receiving) with the
  procedural grain + grid injected via `onBeforeCompile`, so it keeps its one
  draw call while now reacting to light. Boxes cast; the ground receives.

Tune it live with the **`light`** console command or the settings pane:

```
light shadows on|off        master shadow toggle
light map 512..4096         shadow-map resolution
light filter basic|pcf|soft shadow filtering
light sun <az> <el>         sun direction (degrees)
light int <sun> <hemi>      light intensities
```

Shadows on/off and sun elevation persist to localStorage with the rest.

## Controls & feel

| Input            | Action                          |
| --------------- | ------------------------------- |
| Menu → Start     | enter the world (pointer lock)  |
| Esc              | pause (menu returns)            |
| Click            | pointer-lock mouse look         |
| WASD / arrows    | walk (2.5 m/s)                  |
| Shift            | run (5.5 m/s)                   |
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
- Settings (sensitivity, head bob, mute) persist in localStorage.
- Velocity uses frame-rate-independent exponential smoothing: snappy start,
  firmer braking (2x accel), no ice-skating.
- Subtle head bob (vertical + lateral + roll), amplitude scaled by speed and
  faded in/out smoothly. Toggle with `DEBUG.setHeadBob(false)`.
- All constants live in `PLAYER_DEFAULTS` (`src/player.js`) and `WORLD`
  (`src/world.js`: colours, fog range, grid cell).

## Performance

- 1 draw call for the ground (2 with the sky-gradient background quad):
  a `MeshLambertMaterial` carrying the procedural grain, the optional grid and
  linear fog in one pass (injected via `onBeforeCompile`). No post-processing,
  pixel ratio clamped to 2, delta-time clamped so tab switches never teleport
  you.
- Shadows add a caster pass only while moving: standing still is 2–3 draw
  calls total; walking with boxes adds one caster pass per caster group (one
  for a single box, still one once instanced). See *Lighting & shadows*.
- The sky is a 1×256 equirect gradient whose v=0.5 row is exactly the fog
  colour, so ground and sky meet seamlessly at any yaw.
- The ground shader adds world-locked value-noise mottling (±6%, two octaves,
  distance-faded) — a speed reference while walking. Scale it with
  `DEBUG.setGrain(x)` or `?grain=0`; the grid modulates the same pass.
- The ground quad rides along with the player, so the expanse is endless.

## Tests

`npm test` runs the headless regression suite (`scripts/test.js`) against real
Chrome: 45 assertions covering movement math (walk/run/diagonal speeds, axis
directions, yaw-only movement, braking), camera (look signs, pitch clamp,
sensitivity hotkeys + clamps, FOV kick), collision (head-on stop, wall slide,
non-penetration invariant, inside-box escape, corridor gap, empty-world
baseline), lighting/shadows (sun casts, ground + boxes receive/cast, shadow
toggle, map-size clamp, sun direction, `light` console group, draw-call budget
with the shadow pass), menu (shows on load, Start hides it, settings pane
controls apply and persist — including shadows + sun — pause re-shows it,
`?ui=0` skips it), console (opens on backquote, typing is inert to the game,
box/clear/tp/pos/help/js commands, history, Start closes it), UI toggles,
localStorage persistence, query params, static-server routing and traversal
safety, the screenshot/perf-recorder endpoints, window resize, a 20-second
walking soak (fps, steps, heap), and zero uncaught page errors across the
whole run.

Exits non-zero on any failure. Uses its own server on port 8097
(`TEST_PORT=…` to change) so it never collides with a dev server. Verified
green on consecutive runs.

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
below) → shadow strategy for a city → chunk streaming → sourced-asset dressing.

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
collides them, and renders the whole block in **1 draw call / 3,052 triangles**.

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

- **The shadow rig does not scale to a city.** `lighting.js` fits a ±40 m ortho
  volume around the player with `far = 320`. Buildings beyond 40 m are outside
  the frustum and cast nothing, and the massing does not receive shadows at all
  (the "casters don't receive" rule in `solids.js`, which exists to kill a PCF
  dither). Net effect: a city with no building-on-building shadows, which is the
  single most recognizable thing about a real city. This needs a strategy —
  cascaded or tiled extents, plus a way to let casters receive — before the city
  will read as real. It is the next step, not a detail pass.
- **View budget contradicts the goal.** `far = 600`, `Fog(60, 380)`. Fine for an
  endless plain; a city has kilometre sightlines. Raising it is trivial but it
  is what makes streaming and LOD mandatory, so it should be deliberate.
- **Merging conflicts with sourced assets.** Geometries only merge within one
  material, and a modelled building has many. Expect per-chunk merging to give
  way to instancing + an atlas + per-building culling once real models arrive.
- OSM `building:part` relations (facade parts) are fetched and skipped with a
  warning rather than silently dropped.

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
| `DEBUG.setShadows(on)` / `DEBUG.setShadowMap(n)` / `DEBUG.setSun(az, el)` | lighting |
| `DEBUG.screenshot()` / `DEBUG.startRec()` / `DEBUG.stopRec()` | panel actions |

`window.__dev` exposes `{renderer, scene, camera, player, world, lighting,
solids, menu, console}` for deeper poking from `--eval`.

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
src/main.js         renderer + loop + wiring + query params
src/world.js        ground quad, lit shader (grid + fog), endless follow
src/lighting.js     sun + hemisphere, fitted/snapped/throttled shadow camera
src/solids.js       static AABB colliders + circle resolution (city step 1)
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
scripts/test.js     headless regression suite (npm test)
launch.sh           double-clickable launcher
vendor/             three.js module build (r187)
shots/              screenshot/perf/debug-log artifacts + examples
```