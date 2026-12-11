import * as THREE from 'three';

/**
 * Lighting: one directional sun and one hemisphere fill.
 *
 * Both are lights three.js registers a node for — DirectionalLight at
 * three.webgpu.js:52014 (its DirectionalLightNode at :16788) and
 * HemisphereLight beside it — so both reach the shader. The sun's direction is
 * normalize(lightWorldPosition − light.targetWorldPosition) and its colour is
 * color × intensity, and both are re-read every frame (three.tsl.js:34891 and
 * :34907), which is why setSun() only has to move the light.
 *
 * WHAT THE CASCADE RIG WAS, AND WHY src/sunlight.js IS GONE
 * The sun used to be a SunLight: three cascades fitted to slices of the view
 * frustum and packed in one 3×2048² atlas, snapped to the texel grid in light
 * space, refitted whenever the player crossed a 4 cm step. None of that can run
 * under WebGPURenderer. SunLight never called Light.registerNode(), so
 * LightsNode dropped it with "Light node not found" (three.tsl.js:35221) and
 * its 2.2 intensity simply did not exist — the scene was lit by the hemisphere
 * alone. The fit itself was driven by WebGLShadowMap, which is not in this
 * build, and the material half was an onBeforeCompile rewrite of
 * `#define SUN_LIGHT_CASCADES`, a hook three.webgpu.js never calls. Keeping the
 * classes would have kept a sun that lights nothing, so they are deleted rather
 * than parked.
 *
 * TODO(step: ray-traced shadows) — a shadow-casting sun is now a ray-traced
 * pass, not a map: nothing in this module draws a caster or darkens a
 * receiver, and renderer.shadowMap is a plain config object the WebGPU backend
 * never reads (three.webgpu.js:23039, `enabled: false` by default, so no
 * shadow path is even set up). What survives for that step is the direction
 * (setSun), the on/off flag (setShadows), and the castShadow/receiveShadow/
 * shadowSide assignments left in src/solids.js, src/massing.js and
 * src/world.js. setMapSize/setRadius therefore only store what they are given:
 * there is no map to size and nothing to blur until that pass exists.
 */
export function createLighting({ scene }) {
  const hemi = new THREE.HemisphereLight(0xbdbdbd, 0x8f8f8f, 1.0);
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  // Inert until a pass reads it (see the TODO above), but it is the flag
  // setShadows() owns and the one the settings pane persists.
  sun.castShadow = true;

  scene.add(hemi);
  scene.add(sun);

  // Sun direction from azimuth/elevation (degrees). A DirectionalLight aims
  // from its world position at its target's, and the default target is an
  // Object3D that is never added to the scene, so its matrixWorld stays the
  // identity and the direction is just normalize(position) — the unit vector
  // written below. Relocating the target would mean adding it to the scene,
  // because nothing else updates its matrix.
  let azimuth = -35;
  let elevation = 55;
  const dir = new THREE.Vector3();

  function applySunDir() {
    const az = (azimuth * Math.PI) / 180;
    const el = (elevation * Math.PI) / 180;
    dir.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
    sun.position.copy(dir);
  }
  applySunDir();

  let shadowsOn = true;
  // The last size and penumbra asked for, clamped as they always were. Stored
  // and reported so `light map`/`light radius` and DEBUG.stats() keep answering
  // with a real number; nothing renders from them yet.
  let mapSize = 2048;
  let radius = 2;

  /**
   * Per-frame hook, called from src/main.js:269 with (playerPos, solidsCount).
   *
   * Empty on purpose. It used to snap the player to a 4 cm world grid and raise
   * renderer.shadowMap.needsUpdate when that grid or the solid count changed,
   * so a standing player cost zero shadow draw calls; with the map gone there
   * is nothing to refit and no throttle left to drive.
   *
   * TODO(step: ray-traced shadows) — both arguments come back: the player
   * position is the trace origin (and the reason a ray budget can be
   * player-centred), and the solid count is the cache-invalidation signal,
   * since a city that has not changed can be traced once and reused.
   */
  function update(playerPos, solidsCount) {}

  const api = {
    sun,
    hemi,

    get shadowsOn() {
      return shadowsOn;
    },
    /**
     * Master shadow toggle. Inert today — no pass reads it — but the settings
     * pane, localStorage and `light shadows` all drive it, and the ray-traced
     * pass is what will obey it.
     */
    setShadows(on) {
      shadowsOn = !!on;
      sun.castShadow = shadowsOn;
    },

    /** Superseded (TODO(step: ray-traced shadows)): clamps and stores, renders nothing. */
    setMapSize(n) {
      mapSize = Math.max(256, Math.min(4096, Math.round(n)));
      return mapSize;
    },
    get mapSize() {
      return mapSize;
    },

    /**
     * Superseded (TODO(step: ray-traced shadows)): kept because
     * DEBUG.setShadowFilter calls it. There is no filter to choose —
     * renderer.shadowMap.type is a config field the WebGPU backend never reads
     * (three.webgpu.js:23039) and nothing blurs until a pass exists.
     */
    setFilter() {},

    /** Superseded (TODO(step: ray-traced shadows)): clamps and stores, blurs nothing. */
    setRadius(n) {
      const v = Number(n);
      radius = Number.isFinite(v) ? Math.max(0, Math.min(8, v)) : 2;
      return radius;
    },
    get radius() {
      return radius;
    },

    /** Sun direction in degrees (azimuth around Y, elevation above horizon). */
    setSun(azDeg, elDeg) {
      if (azDeg != null) azimuth = azDeg;
      if (elDeg != null) elevation = elDeg;
      applySunDir();
    },
    get sunDir() {
      return { azimuth, elevation };
    },

    setIntensities(sunI, hemiI) {
      if (sunI != null) sun.intensity = sunI;
      if (hemiI != null) hemi.intensity = hemiI;
    },

    update,
  };

  return api;
}