import * as THREE from 'three';

/**
 * Lighting + the project's shadow strategy: one shadow-casting sun and one
 * hemisphere fill. This is the cheapest *real* shadow rig three.js supports:
 *
 *  - forward rendering cost scales with lights x fragments, so two lights is
 *    the floor (hemisphere is nearly free);
 *  - each shadow-casting light adds one caster pass + one lookup chain per
 *    receiver fragment, so we keep exactly one;
 *  - the ortho shadow camera is fitted tight to the visible region around the
 *    player (not the world), snapped to the shadow-map texel grid so it does
 *    not shimmer, and updated only when the player actually crosses a texel
 *    step (renderer.shadowMap.autoUpdate = false + needsUpdate on move).
 *
 * Instancing keeps the caster pass at ~1 draw call, so the whole rig stays
 * inside a handful of draw calls even with a city.
 */
export function createLighting({ scene, renderer }) {
  const hemi = new THREE.HemisphereLight(0xbdbdbd, 0x8f8f8f, 1.0);
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);

  const cam = sun.shadow.camera; // OrthographicCamera
  // Half-extent of the ortho shadow volume (metres) around the player. Tight
  // on purpose: at 4096 texels +-40 m is ~2 cm per texel, so silhouette steps
  // and shadow crawl in motion stay at a pixel or two. Solids further out than
  // this lose their shadow (the volume follows the player, so this only bites
  // if you stand >40 m away from everything).
  const R = 40;
  cam.left = -R;
  cam.right = R;
  cam.top = R;
  cam.bottom = -R;
  cam.near = 1;
  cam.far = 320;
  // Caster faces render DoubleSide (solids.js), so the depth map stores the
  // FIRST surface the light hits. That keeps a metres-wide depth margin at a
  // ground contact: with the default BackSide pass the stored depth is the
  // caster's exit face, which converges onto the receiver exactly where the
  // caster meets the ground, the margin collapses to precision noise and the
  // contact breaks into a detached lit seam ("peter-panning").
  //
  // With a first-hit map and solids that only cast (solids.js sets
  // receiveShadow = false), neither classic acne fix is needed anymore:
  //   - `bias` stays 0. Constant depth bias drags the whole silhouette off
  //     its contact (Peter Panning) and only ever masks acne that the
  //     first-hit map does not have;
  //   - `normalBias` stays 0. Sliding the lookup along the receiver normal
  //     opens a lit seam at every caster base, which is exactly the peter-
  //     panning this rig had to kill.
  // Verified at sun elevations from 80 deg down to 18 deg: contacts stay
  // glued with no seam and no acne line.
  sun.shadow.bias = 0;
  sun.shadow.normalBias = 0;
  // PCF filters with a 5-tap Vogel disk whose width is `radius` in shadow-map
  // texels: 2 texels (~4 cm at 4096/+-40 m) gives a soft penumbra without
  // turning the shadow into a blur.
  sun.shadow.radius = 2;

  scene.add(hemi);
  scene.add(sun);
  scene.add(sun.target);

  renderer.shadowMap.enabled = true;
  // In r186+ PCFShadowMap *is* the soft filter (Vogel disk, width = shadow.radius);
  // PCFSoftShadowMap is deprecated and falls back to unfiltered Basic.
  // BasicShadowMap is cheaper but blocky.
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // we drive needsUpdate ourselves (throttle)

  // Sun direction from azimuth/elevation (degrees).
  let azimuth = -35;
  let elevation = 55;
  const dir = new THREE.Vector3();

  function applySunDir() {
    const az = (azimuth * Math.PI) / 180;
    const el = (elevation * Math.PI) / 180;
    dir.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az));
    sun.position.copy(dir).multiplyScalar(160);
  }
  applySunDir();

  let shadowsOn = true;
  let lastSnap = null;
  let lastSolids = -1;

  // World-space texel size of one shadow-map pixel at the current extent.
  function texelWorld() {
    return ((cam.right - cam.left) / sun.shadow.mapSize.x);
  }

  /** Fit the shadow camera to the player and snap to the texel grid. */
  function update(playerPos, solidsCount) {
    // Keep the shadow volume centred on the player, snapped so texels align
    // to a world grid as they move (kills shadow-map shimmer).
    const t = texelWorld();
    const sx = Math.round(playerPos.x / t) * t;
    const sz = Math.round(playerPos.z / t) * t;
    sun.target.position.set(sx, 0, sz);
    sun.position.set(sx + dir.x * 160, dir.y * 160, sz + dir.z * 160);
    sun.target.updateMatrixWorld();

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