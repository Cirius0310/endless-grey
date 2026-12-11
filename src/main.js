import * as THREE from 'three';
import { createWorld } from './world.js';
import { createLighting } from './lighting.js';
import { Player, PLAYER_DEFAULTS, PLAYER_RADIUS } from './player.js';
import { createDebug } from './debug.js';
import { createSolids } from './solids.js';
import { createSupports } from './supports.js';
import { createBlock } from './block.js';
import { createCityStream } from './stream.js';
import { createProps } from './props.js';
import { createUI } from './ui.js';
import { createMenu } from './menu.js';
import { createDevConsole } from './console.js';
import * as audio from './audio.js';
import { loadSettings } from './settings.js';

const canvas = document.getElementById('scene');

// Renderer migration, first step: the WebGLRenderer is gone, so this module
// goes async at its head. main.js is loaded as a <script type="module">, so
// top-level await is legal and everything below — world, lighting, the debug
// API, the animation loop — runs only once a device exists. That is the point:
// window.DEBUG.ready is set from inside the animation loop 250 lines down, so
// it cannot go true against a renderer that never initialised.
//
// A resolved init() is NOT proof of WebGPU. Renderer.init() catches a backend
// failure and swaps in the WebGL2 fallback with a warn() (three.webgpu.js
// :23149-23160), which would leave the page looking healthy and every claim
// below quietly false. So the backend actually got is checked and named.
const renderer = new THREE.WebGPURenderer({
  canvas,
  antialias: true,
  alpha: false,
  stencil: false,
  powerPreference: 'high-performance',
});
// Both are canvas-target bookkeeping and touch no device state, so they are
// safe before init() (three.webgpu.js:24736 setPixelRatio, :24771 setSize).
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
await renderer.init();

if (renderer.backend.isWebGPUBackend !== true) {
  // isWebGPUBackend is set on the WebGPU backend at three.webgpu.js:48679 and
  // nowhere else, so it is the one flag that cannot be fooled by the fallback.
  console.error(
    '[webgpu] init fell back to the',
    renderer.backend.constructor.name,
    'backend — this run is NOT WebGPU'
  );
}

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(
  PLAYER_DEFAULTS.fov,
  window.innerWidth / window.innerHeight,
  0.1,
  600
);
camera.rotation.order = 'YXZ';

const world = createWorld(scene);
const lighting = createLighting({ scene, renderer });
const solids = createSolids(scene);
// Step 6: walkable surfaces (slabs, lobby, treads) — the counterpart to the
// solids' walls. Loaders register per building; the loop queries once per
// frame and the player rides the answer.
const supports = createSupports();
const block = createBlock({ scene, solids, supports });
// The two loaders share one massing material so the shader is compiled once for
// the whole city, whether it arrives as a spike or as streamed chunks.
const stream = createCityStream({ scene, solids, supports });
// Step 11: sourced models. Own group, own material (a textured prop can never
// merge into the city's Lambert buffer), colliders tagged 'props' so they share
// the solids lifetime the block and chunk loaders use.
const props = createProps({ scene, solids });
const player = new Player(camera, canvas);
const debug = createDebug({ renderer, player, world, solids, supports, lighting, block, stream, props });
const ui = createUI({ renderer, scene, camera, debugApi: debug.api });
const devconsole = createDevConsole({ player, world, solids, lighting, debugApi: debug.api, uiApi: ui });
const menu = createMenu({ player, world, solids, renderer, scene, camera, debugApi: debug.api, uiApi: ui, consoleApi: devconsole });
player.canLock = () => !devconsole.visible; // console owns the mouse while open

// Mirror the panel actions onto the DEBUG API so scripts can drive them too.
debug.api.screenshot = ui.screenshot;
debug.api.startRec = ui.startRec;
debug.api.stopRec = ui.stopRec;
debug.api.showMenu = menu.show;
debug.api.hideMenu = menu.hide;
debug.api.openConsole = devconsole.open;
debug.api.closeConsole = devconsole.close;
debug.api.toggleConsole = devconsole.toggle;

// Persisted settings + footstep audio wiring.
const saved = loadSettings();
if (saved.sens != null) player.setSensMult(saved.sens);
if (saved.bob != null) player.headBob = !!saved.bob;
if (saved.muted != null) audio.setMuted(saved.muted);
if (saved.shadows != null) lighting.setShadows(saved.shadows);
if (saved.sunAz != null || saved.sunEl != null) lighting.setSun(saved.sunAz, saved.sunEl);
player.onStep = (running) => audio.footstep(running);
player.onLand = (impact) => audio.land(impact);
// AudioContext can only start after a user gesture (autoplay policy).
document.addEventListener('pointerdown', () => audio.ensureAudio());
document.addEventListener('keydown', () => audio.ensureAudio());
debug.api.setHud(new URLSearchParams(location.search).get('hud') === '1');

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Query params for quick headless setup: ?pos=x,z&yaw=deg&pitch=deg&bob=0&grid=1
const q = new URLSearchParams(location.search);
if (q.get('pos')) {
  const [x, z] = q.get('pos').split(',').map(Number);
  player.teleport(x, z);
}
if (q.get('yaw')) player.setLook(d2r(+q.get('yaw')), player.pitch);
if (q.get('pitch')) player.setLook(player.yaw, d2r(+q.get('pitch')));
if (q.get('bob') === '0') player.headBob = false;
if (q.get('grid') === '1') world.setGrid(true);
const grain = q.get('grain');
if (grain != null) world.setGrain(Number(grain));
if (q.get('box') === '1') solids.addBox(0, -8, 4, 2, 3); // test solid in front of spawn

// ?block=1 loads the spike block, ?block=<path> loads any asset produced by
// scripts/fetch-block.js. ?city=1 loads the streamed tileset, ?city=<path>
// loads any asset the streaming loader understands (a tileset index, or a
// monolithic asset chunked in memory). Both loads are async, so `ready` (which
// shot.js waits on) is held until they settle — otherwise a screenshot can race
// the fetch and capture an empty world, which reads as "the loader is broken"
// when it isn't.
let pending = 0;
const blockParam = q.get('block');
const cityParam = q.get('city');
const propParam = q.get('prop');

if (blockParam) {
  const url = blockParam === '1' ? 'assets/blocks/midtown.json' : blockParam;
  pending++;
  block
    .load(url)
    .then((info) => {
      escapeSpawnIfNeeded();
      if (info) {
        console.log(
          '[block]',
          info.buildings,
          'buildings,',
          info.triangles,
          'tris,',
          info.drawCalls,
          'draw calls'
        );
      }
    })
    .catch((e) => {
      console.error('[block] load failed:', e.message);
    })
    .finally(() => {
      pending--;
    });
}

if (cityParam) {
  const url = cityParam === '1' ? 'assets/blocks/midtown-tiles/index.json' : cityParam;
  pending++;
  stream
    .load(url, player.position)
    .then((s) => {
      // Same spawn check as the spike loader: a footprint can contain the
      // spawn. Enterable buildings (with planned doors) keep the player
      // inside — the lobby is where the walk begins — so only sealed
      // footprints get the player moved out. Settled first, so the chunk
      // under the player has its colliders by the time we test.
      escapeSpawnIfNeeded();
      if (s) {
        console.log(
          '[city]',
          s.kind,
          s.chunksTotal,
          'chunks,',
          s.chunksBuilt,
          'resident,',
          s.buildingsResident,
          'of',
          s.buildingsTotal,
          'buildings,',
          s.drawCalls,
          'draw calls'
        );
      }
    })
    .catch((e) => {
      console.error('[city] load failed:', e.message);
    })
    .finally(() => {
      pending--;
    });
}

// ?prop=<path>[,x,z] drops one sourced model, so the loader can be driven
// headlessly (?prop=assets/testfix/cone.glb,4,0) without a placement system
// existing yet. Counted in `pending` for the same reason the block and city
// loads are: a screenshot taken before the decode lands captures an empty
// world and reads as a broken loader.
if (propParam) {
  const [url, xs, zs] = propParam.split(',');
  pending++;
  props
    .load(url.trim(), { x: Number(xs) || 0, z: Number(zs) || 0 })
    .then((p) => {
      console.log(
        '[prop]',
        p.url,
        `${p.size.w} x ${p.size.h} x ${p.size.d} m`,
        `at scale ${p.scale},`,
        p.triangles,
        'tris'
      );
    })
    .catch((e) => {
      console.error('[prop] load failed:', e.message);
    })
    .finally(() => {
      pending--;
    });
}

function escapeSpawnIfNeeded() {
  // A footprint can contain the spawn (the spike block is anchored on the Empire
  // State Building, so it does). Enterable buildings keep the player inside —
  // that is the point of the door, and the lobby is a room, not a trap — so
  // escape() only moves the player out of sealed volumes, where nothing would
  // otherwise push them back onto the street.
  if (solids.escape(player.position, PLAYER_RADIUS)) {
    console.log('[city] spawn was inside a sealed footprint; moved to the nearest street');
  }
  // Whatever the escape decided, put the feet on the surface that is actually
  // there: the lobby slab (0.06 m) inside an enterable footprint, the street
  // (0) outside it. The query's reach (+1.2 m) keeps it honest about floors
  // it cannot stand on yet.
  const g = supports.query(player.position.x, player.position.z, player.groundY + 1.2, 1.2);
  player.setGround(g);
}

function d2r(d) {
  return (d * Math.PI) / 180;
}

// The hint fades away on first pointer lock, or after 9s regardless.
setTimeout(() => document.getElementById('hint')?.classList.add('fade'), 9000);

// Manual timing (THREE.Clock is deprecated in r187).
let last = performance.now();
let frames = 0;

renderer.setAnimationLoop(() => {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 0.05); // clamp so tab-switches don't teleport you
  last = now;

  player.update(dt, supports);
  solids.resolve(player.position, PLAYER_RADIUS, player.ySpan());
  world.follow(player.position);
  stream.update(player.position);
  lighting.update(player.position, solids.count);
  renderer.render(scene, camera);
  debug.tick(dt);
  ui.tick(dt);

  frames++;
  // Only reachable because `await renderer.init()` sits above the whole module:
  // the harness polls this flag with a 15 s timeout, so setting it before the
  // renderer existed would let a test pass against a scene that never drew.
  if (!debug.api.ready && pending === 0 && frames > 1) {
    debug.api.ready = true; // shot.js waits for this before acting
  }
});
// Internal hook for headless debugging (scripts/shot.js --eval). `backend` is
// the migration's canary: renderer.backend.isWebGPUBackend is false whenever
// init() silently fell back to WebGL2, which no other observable reveals.
window.__dev = {
  renderer, backend: renderer.backend, scene, camera, player, world, lighting, solids, supports,
  block, stream, props, menu, console: devconsole,
};
