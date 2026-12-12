# AGENTS.md

Working notes for agents in this repo.

`README.md` is the project's own document: what the world is, in build order,
with the measurements behind each decision. Read the section you are touching
before changing it — the numbers there are why the code looks the way it does.
This file is only the working conventions.

## Shape

- No build step, no bundler, no framework. `index.html` loads `src/main.js` as
  an ES module and three.js comes from `vendor/` through the import map.
  **`vendor/` is not ours to edit.** The one exception is *adding* to it:
  `vendor/three/addons/` holds `GLTFLoader` and the two modules it imports
  (`BufferGeometryUtils`, `SkeletonUtils`) verbatim at r187. Verbatim means
  verbatim — a fix belongs in a version bump, not in an edit. Nothing else from
  three's `examples/jsm` is vendored, and the acquired models need nothing
  else: the only glTF extension across all 305 files is `KHR_texture_transform`,
  which `GLTFLoader` handles natively, so there is no Draco/meshopt/KTX2 decoder
  to add.
- Runtime dependencies: none but vendored three.js. `puppeteer-core` is the only
  dev dependency, and it drives a Chrome that must already exist on the machine
  (`CHROME_PATH`, default `/usr/bin/google-chrome`).
- Two globals carry everything the tests and the panel need:
  `window.DEBUG` (the documented API, `src/debug.js`) and `window.__dev`
  (the raw objects — renderer, scene, player, solids, supports, stream, …,
  wired at the bottom of `src/main.js`). Tests assert through `DEBUG` where it
  exists and drop to `__dev` only when the API has no handle on the thing.
- Comments here carry the *why* and a number: a threshold is derived from
  something (`v^2/2g`, the dt clamp, a measured footprint), not chosen. Keep
  that up; a comment that only restates the code is noise.

## Running it

```sh
npm start            # static server on :8080
npm run launch       # server + opens your browser
LAUNCH_NO_OPEN=1 npm start   # remote/CI
node scripts/shot.js --help  # headless screenshot/action harness
node scripts/fetch-block.js  # the OSM -> assets/blocks/ pipeline
node scripts/fetch-assets.js # CC0 models -> assets/models/ (gitignored)
node scripts/measure-props.js [filter]  # GLB bounds in file units, no browser
```

## Tests

Headless Chrome against the real page. The suite is split by area under
`scripts/test/`, one module per group, and **every group runs on its own**:

```sh
npm test -- collision          # one group
npm test -- planDoor gravity   # anything matching any filter (OR'd)
npm test -- braking            # one test, by name
npm run test:list              # what exists
npm test                       # everything — only before committing
```

Filters are case-insensitive substrings of a group name or a test name; run
`npm run test:list` to see what matches.

**Do not run the full suite on every iteration.** Run the group you touched, or
the single test that is failing, and save `npm test` for the commit gate. The
whole suite is under a minute on a GPU; a single test is ~2 s, most of which is
starting Chrome.

### Groups

Timings are test time from a full run on an RTX 4080 SUPER; add ~0.3 s of page
reload per group you select.

| Group | Covers | ~ |
| --- | --- | --- |
| `movement` | speeds, directions, braking (`src/player.js`) | 11 s |
| `camera` | look signs, pitch clamp, sens hotkeys, FOV kick | 3 s |
| `collision` | boxes: stop, slide, non-penetration, gaps | 9 s |
| `city` | OSM data path: frame, heights, prisms, `planDoor`, facade geometry | 2 s |
| `stream` | chunk residency, eviction, build budget, walk-in, tile errors | 11 s |
| `interior` | floors, U-turn stair, supports, gravity, vertical resolve | <1 s |
| `interior-light` | fixture/pool planning, the `emis` channel, light A/B | <1 s |
| `props` | GLB loader: decode, scale, seating, collider, parse cache | 3 s |
| `shadows` | WebGPU backend assertion, light inventory, caster wiring, clamps stored not rendered, `light` console group | <1 s |
| `raytrace` | traced mask over the traced set — stream chunks + the merged block mesh + the static ground/caster subtree, props untraced: box/crease, sun move, toggle, residency, four arena witnesses, the composite differential read off the rendered frame, the block occluding the sun and `clearBlock` freeing it (`src/raytrace.js`, `src/tracedmask.js`) | 7 s |
| `ui` | HUD/grid hotkeys, footsteps, resize | 1 s |
| `persistence` | localStorage settings, query params | 1 s |
| `server` | static routing, traversal guard, screenshot + perf writes | 1 s |
| `menu` | title menu, settings pane, pointer-lock dance | 2 s |
| `console` | the in-page developer console | 1 s |

`movement` and `collision` are the slow ones per test because they measure real
walking: they hold a key and wait on the render loop, and the sleeps are the
assertion. Everything else is either a pure computation or one page round trip.

### The renderer

The renderer under test is `WebGPURenderer`, so the harness asks Chrome for two
things: `--enable-unsafe-webgpu` (in `COMMON`, so even the software set gets a
real device instead of a silent backend swap) and the ANGLE + Vulkan/SkiaRenderer
pair in `HARDWARE`, the only set with which headless Chrome binds a real GPU
adapter. The harness falls back to SwiftShader only if the machine has no GPU, or
if `TEST_GL=software` is set. It prints the WebGL renderer string it got on the
first line of every run:

```
chrome: ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4080 SUPER/PCIe/SSE2, OpenGL ES 3.2)
```

Check that line before believing a slow run. Headless Chrome does **not** pick
the GPU on its own — it falls back to SwiftShader even on a machine with a card —
and the difference is not small, because the streaming tests are frame-rate
bound (the build queue drains one chunk per frame):

| Midtown tileset load | SwiftShader | GPU |
| --- | --- | --- |
| `DEBUG.loadCity()` | 20.5 s | 1.1 s |
| frame rate with the city resident | 3 fps | 60 fps |
| one console keystroke burst | ~8 s | 0.2 s |

The same suite measured 5 m 35 s on the software rasteriser and 47 s on the GPU.

That line is a WebGL string and is **not** proof the page got WebGPU:
`Renderer.init()` catches a backend failure and swaps in the WebGL2 backend with
a `warn()`, leaving the run green against the wrong renderer. The `shadows`
group's first test asserts `backend.isWebGPUBackend` for exactly that reason —
if it ever goes red, every timing number below describes a different renderer.

### Writing tests

- A test returns `true` to pass, or **the evidence** to fail — the measured
  value, the object that shows which clause broke. Never a bare `false`.
- Groups are independent. `harness.reset()` reloads the page with `?ui=0` and
  puts every setting back before each group runs, so a filtered run sees what a
  full run sees. If your test needs a specific world, build it inside the test
  and clean up after it (`DEBUG.clearSolids()`, `clearBlock()`, `clearCity()`).
- Two ways to advance time, and the difference matters:
  - **Real frames** (`await sleep(ms)`) for anything measuring speed or feel.
    Headless rAF runs at a few fps and `dt` is clamped, so a loaded machine
    loses simulated time instead of making up for it — poll for the condition
    rather than asserting a distance after a fixed wait (the corridor test
    explains this at length).
  - **Manual stepping** (`P.update(1/60, supports)` in a loop) for anything
    that must be deterministic — the stair climbs, gravity, the walk-in.
- **No wall-clock performance assertions.** There is no fps or heap-growth test
  any more: headless Chrome renders through SwiftShader, so the number is a
  property of the machine, not of the code, and it failed on a green tree. The
  structural cost is what gets pinned — triangle counts, one chunk per building,
  one draw call per merged mesh.
- **Do not put a ceiling on total draw calls.** The `ui` group's `<=2 / <=3 / <=6`
  budget was removed in step 11. It measured the empty world, not the pipeline,
  so the first sourced prop broke it with nothing having regressed — a textured
  prop brings its own material and can never merge into the city's Lambert
  buffer (`src/merge.js`), so it is one draw call by construction. Pin the
  structural claim instead, where it is actually true: the block merges to one
  draw call, one mesh per chunk. `DEBUG.stats().drawCalls` still reports the
  number; it is measured, not asserted.
- **A test that needs a model file uses `assets/testfix/`, not `assets/models/`.**
  `assets/models/` is gitignored (31.6 MB, re-downloadable via
  `scripts/fetch-assets.js`), so anything asserted against it cannot run on a
  fresh checkout. The two committed fixtures there — a cone and a road sign that
  sinks below y=0 in its own file — cover decode, texture path, scale, seating
  and collision.
- Adding a test: put it in the module for its area. Adding a group: write
  `scripts/test/<name>.js` exporting `{ group, define }` and add it to `GROUPS`
  in `scripts/test.js`. `define(t)` gets `{ test, page, ev, sleep, ready, BASE }`.

## Committing

- `npm test` first, and it has to be green. Report failures honestly rather
  than committing over them.
- Subject lines follow the repo's history: `Step N: <what and why>`, or
  `README: <what>`. The body explains the reasoning and the measurements — what
  was measured before, what the change makes it, and what was ruled out. Several
  paragraphs is normal here; a one-liner loses the reason.
- **Push after every commit, without being asked.** A commit that only exists
  locally is not finished work: `git push` is part of the commit step, not a
  separate favour. Same gate as above — the suite has to be green first, and a
  rejected push (non-fast-forward, no access) is reported rather than worked
  around with a force-push.
- `shots/` artifacts and the Overpass cache are gitignored. The committed block
  assets under `assets/blocks/` are the ones the game reads — regenerate them
  with `scripts/fetch-block.js`, don't hand-edit.

## Known flakiness

- Anything that walks for a fixed number of seconds is sensitive to machine
  load. If one fails, re-run it alone before believing it. The suite is not
  immune to a busy machine; it is only immune to the *renderer* being slow.
- On the SwiftShader fallback the `stream` group's `console: chunk and city
  command group` is the one that goes red: 51 chunks at one-per-frame against a
  3 fps page. Its wait is bounded at 60 s for that reason. On a GPU it takes
  1.6 s and the ceiling is never approached.