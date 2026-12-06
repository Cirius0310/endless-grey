import * as THREE from 'three';
import { SunLight } from './sunlight.js';

/**
 * Lighting + the project's shadow strategy: one cascaded sun and one
 * hemisphere fill. This is the cheapest *real* shadow rig three.js supports:
 *
 *  - forward rendering cost scales with lights x fragments, so two lights is
 *    the floor (hemisphere is nearly free);
 *  - each shadow-casting light adds one caster pass per cascade + one lookup
 *    chain per receiver fragment, so we keep exactly one;
 *  - the sun is a SunLight (src/sunlight.js): three cascades fitted to slices
 *    of the view frustum, packed in one 3x2048^2 atlas. Cascade 0 stays tight
 *    around the player (~5 cm/texel) for glued contacts, the two far bands
 *    carry city shadows across the street canyons (~17 cm and ~65 cm/texel).
 *    Cascades are snapped to the texel grid in light space, and the map is
 *    only re-rendered when the player crosses a texel step
 *    (renderer.shadowMap.autoUpdate = false + needsUpdate on move).
 *
 * Instancing keeps the caster pass at ~1 draw call per cascade, so the whole
 * rig stays inside a handful of draw calls even with a city.
 */
export function createLighting({ scene, renderer }) {
  const hemi = new THREE.HemisphereLight(0xbdbdbd, 0x8f8f8f, 1.0);
  const sun = new SunLight(0xffffff, 2.2);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);

  // Cascaded maps store the FIRST surface the light hits (caster faces render
  // DoubleSide, solids.js), which keeps a metres-wide depth margin at every
  // ground contact: with the default BackSide pass the map holds the exit
  // face instead, and where a caster meets the ground that exit point
  // converges onto the receiver, the depth margin collapses and the contact
  // breaks into a detached lit seam ("peter-panning").
  //
  // With a first-hit map and casters that do not receive shadows, neither
  // classic acne fix is needed anymore:
  //   - `bias` stays 0. Constant depth bias drags the whole silhouette off
  //     its contact (Peter Panning) and only ever masks acne that the
  //     first-hit map does not have;
  //   - `normalBias` stays 0. Sliding the lookup along the receiver normal
  //     opens a lit seam at every caster base, which is exactly the
  //     peter-panning this rig had to kill.
  // Verified at sun elevations from 80 deg down to 18 deg on the 2 cm single
  // map, and re-verified per cascade once the city rig landed (cascade 0 is
  // ~5 cm/texel; the far bands are coarse but their receivers are far or
  // fog-veiled, where the first-hit margin still dwarfs a texel).
  sun.shadow.bias = 0;
  sun.shadow.normalBias = 0;
  // PCF filters with a 5-tap Vogel disk whose width is `radius` in shadow-map
  // texels: 2 texels gives a soft penumbra without turning the shadow into a
  // blur, and hides the coarse far cascades' texel steps.
  sun.shadow.radius = 2;

  scene.add(hemi);
  scene.add(sun);

  renderer.shadowMap.enabled = true;
  // In r186+ PCFShadowMap *is* the soft filter (Vogel disk, width = shadow.radius);
  // PCFSoftShadowMap is deprecated and falls back to unfiltered Basic.
  // BasicShadowMap is cheaper but blocky.
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // we drive needsUpdate ourselves (throttle)

  // Sun direction from azimuth/elevation (degrees). A SunLight has no target:
  // its direction is its world position, normalised, so only the direction
  // matters — the shadow cameras are fitted from the view frustum instead.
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
  let lastSnap = null;
  let lastSolids = -1;

  // Grid the shadow map is refitted on. Matches cascade 0's texel size at the
  // default mapSize so the map never goes stale by more than a texel while
  // walking (walking speed ~1.5 m/s => a refit every few frames at most).
  const SNAP = 0.04;

  /** Fit the shadow cameras to the view frustum and snap to the texel grid. */
  function update(playerPos, solidsCount) {
    // Snap to a world grid as the player moves so texels stay aligned to it
    // (kills shadow-map shimmer); the per-cascade light-space snapping in
    // SunLightShadow.updateMatrices handles the rest.
    const sx = Math.round(playerPos.x / SNAP) * SNAP;
    const sz = Math.round(playerPos.z / SNAP) * SNAP;

    const moved = !lastSnap || Math.abs(lastSnap.x - sx) > 1e-6 || Math.abs(lastSnap.z - sz) > 1e-6;
    lastSnap = { x: sx, z: sz };
    if (moved || solidsCount !== lastSolids) {
      lastSolids = solidsCount;
      renderer.shadowMap.needsUpdate = true;
    }
  }

  const api = {
    sun,
    hemi,

    get shadowsOn() {
      return shadowsOn;
    },
    /** Master shadow toggle (light + casters stay, receivers stop darkening). */
    setShadows(on) {
      shadowsOn = !!on;
      sun.castShadow = shadowsOn;
      renderer.shadowMap.needsUpdate = true;
    },

    setMapSize(n) {
      const v = Math.max(256, Math.min(4096, Math.round(n)));
      if (sun.shadow.mapSize.x === v) return;
      sun.shadow.mapSize.set(v, v);
      if (sun.shadow.map) {
        sun.shadow.map.dispose();
        sun.shadow.map = null; // forces a rebuild at the new size
      }
      renderer.shadowMap.needsUpdate = true;
    },
    get mapSize() {
      return sun.shadow.mapSize.x;
    },

    setFilter(type) {
      renderer.shadowMap.type = type;
      renderer.shadowMap.needsUpdate = true;
    },

    /** PCF kernel width in shadow-map texels (penumbra softness). 0 = hard. */
    setRadius(n) {
      const v = Number(n);
      sun.shadow.radius = Number.isFinite(v) ? Math.max(0, Math.min(8, v)) : 2;
    },
    get radius() {
      return sun.shadow.radius;
    },

    /** Sun direction in degrees (azimuth around Y, elevation above horizon). */
    setSun(azDeg, elDeg) {
      if (azDeg != null) azimuth = azDeg;
      if (elDeg != null) elevation = elDeg;
      applySunDir();
      renderer.shadowMap.needsUpdate = true;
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