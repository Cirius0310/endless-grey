/**
 * The light rig and the shadow surface around it: src/lighting.js (one
 * DirectionalLight sun, one HemisphereLight fill), the flags the settings pane
 * persists, the caster wiring left behind for the next step, and the console
 * commands that drive all of it.
 *
 * WHAT THIS GROUP NO LONGER COVERS. The cascaded SunLight rig is gone:
 * src/sunlight.js is deleted, and under WebGPURenderer there is no shadow map,
 * no atlas, no cascade and no bias — renderer.shadowMap is a three-key config
 * object the backend never reads (vendor/three.webgpu.js:23039, `enabled: false`
 * by default). Step 13a landed the replacement, src/raytrace.js: one WGSL
 * compute dispatch over a CPU BVH writing a screen-space sun-visibility + AO
 * mask. That is NOT a shadow map and does not become one — no light holds one,
 * nothing renders into a LightShadow, and the composite that samples the mask is
 * step 13b. So what is asserted here is the contract that survives the
 * migration: the sun's direction and intensity, the stored clamps DEBUG.stats()
 * still answers with real numbers for, the flags and mesh wiring the traced pass
 * reads, and the console surface. The last test states the rig's absence out
 * loud — no light carries an atlas, one viewport — and it is written to stay
 * true after 13b as well as before it, because the mask is a storage texture the
 * pass owns rather than a light's map. Nothing in this file claims a shadow is
 * visible. The first test names the renderer all of that was measured against,
 * because a resolved init() does not.
 */
export default {
  group: 'shadows',
  define({ test, ev, page }) {
    test('the renderer is the WebGPU backend, not the WebGL2 fallback', async () => {
      const r = await ev(() => {
        const b = __dev.backend; // main.js mirrors renderer.backend here
        return {
          ctor: b && b.constructor ? b.constructor.name : null,
          isWebGPUBackend: b?.isWebGPUBackend ?? null,
          sameAsRendererBackend: b === __dev.renderer.backend,
          // The flag harness.js puts in COMMON is what makes navigator.gpu exist
          // headlessly at all; without it there is no adapter to fall back from.
          navigatorGpu: 'gpu' in navigator,
        };
      });
      // Every claim below is about WebGPU, and nothing else in the suite says the
      // page got one: Renderer.init() catches a backend failure and swaps in the
      // WebGL2 backend with a warn() (vendor/three.webgpu.js:23149-23160), which
      // leaves the page healthy and this file's numbers describing the wrong
      // renderer. isWebGPUBackend is set on the WebGPU backend and nowhere else
      // (:48679), so it is the one field a silent fallback cannot fake. Measured:
      // a bare launch on the HARDWARE flag pair lands the FIRST page load on
      // WebGLBackend and later ones on WebGPUBackend, so this is not a formality.
      return r.isWebGPUBackend === true && r.sameAsRendererBackend ? true : r;
    });

    test('the sun is a DirectionalLight at 2.2 and the fill is a HemisphereLight', async () => {
      const r = await ev(() => {
        const sun = __dev.lighting.sun;
        const hemi = __dev.lighting.hemi;
        return {
          sunType: sun.type,
          sunIsDir: sun.isDirectionalLight === true,
          sunIntensity: sun.intensity,
          sunColor: sun.color.getHex(),
          sunInScene: sun.parent === __dev.scene,
          hemiType: hemi.type,
          hemiIsHemi: hemi.isHemisphereLight === true,
          hemiIntensity: hemi.intensity,
          hemiSky: hemi.color.getHex(),
          hemiGround: hemi.groundColor.getHex(),
          hemiInScene: hemi.parent === __dev.scene,
        };
      });
      // 2.2 is the intensity the deleted SunLight never reached the shader with —
      // it had no LightNode, so LightsNode dropped it and the frame was lit by
      // the hemisphere alone. A DirectionalLight registers one, so the number is
      // in the frame now, and both lights have to be children of the scene to
      // be collected by the render pass at all.
      const ok =
        r.sunType === 'DirectionalLight' && r.sunIsDir && r.sunInScene &&
        Math.abs(r.sunIntensity - 2.2) < 1e-9 && r.sunColor === 0xffffff &&
        r.hemiType === 'HemisphereLight' && r.hemiIsHemi && r.hemiInScene &&
        Math.abs(r.hemiIntensity - 1.0) < 1e-9 &&
        r.hemiSky === 0xbdbdbd && r.hemiGround === 0x8f8f8f;
      return ok ? true : r;
    });

    test('the sun direction is the unit vector setSun(az, el) names', async () => {
      const r = await ev(async () => {
        const THREE = await import('three');
        const L = __dev.lighting;
        const a = new THREE.Vector3();
        const b = new THREE.Vector3();
        // A DirectionalLight aims from its world position at its target's, and
        // the target is the default Object3D that is never added to the scene,
        // so its world position stays the origin and the direction is just
        // normalize(position). Read through getWorldPosition rather than
        // position so relocating the target cannot make this agree with itself.
        const at = (az, el) => {
          L.setSun(az, el);
          L.sun.getWorldPosition(a);
          L.sun.target.getWorldPosition(b);
          return a.sub(b).normalize();
        };
        // Inverse trigonometry, not the forward formula written out again: a
        // direction is right when its own elevation and azimuth name the pair
        // that produced it, and its length says the aim is a direction, not an
        // offset that happens to point the same way.
        const read = (v) => ({
          az: (Math.atan2(v.x, v.z) * 180) / Math.PI,
          el: (Math.asin(Math.max(-1, Math.min(1, v.y))) * 180) / Math.PI,
          len: v.length(),
        });
        const out = {
          def: read(at(-35, 55)), // the defaults harness.reset() restores
          quarter: read(at(90, 30)),
          below: read(at(180, -20)), // south, under the horizon: y must come back negative
        };
        L.setSun(-35, 55);
        return out;
      });
      const near = (got, az, el) =>
        Math.abs(got.az - az) < 1e-4 && Math.abs(got.el - el) < 1e-4 && Math.abs(got.len - 1) < 1e-6;
      return near(r.def, -35, 55) && near(r.quarter, 90, 30) && near(r.below, 180, -20) &&
        r.below.el < 0 ? true : r;
    });

    test('DEBUG.setShadows toggles sun.castShadow and stats', async () => {
      const off = await ev(() => {
        DEBUG.setShadows(false);
        return { stat: DEBUG.stats().shadows, cast: __dev.lighting.sun.castShadow };
      });
      const on = await ev(() => {
        DEBUG.setShadows(true);
        return { stat: DEBUG.stats().shadows, cast: __dev.lighting.sun.castShadow };
      });
      // The flag is inert today (no pass reads it) but it is the one the settings
      // pane persists and `light shadows` drives, so the two must move together.
      return off.stat === false && off.cast === false && on.stat === true && on.cast === true
        ? true
        : { off, on };
    });

    test('the caster wiring survives the migration, inert until a pass reads it', async () => {
      const r = await ev(async () => {
        const THREE = await import('three');
        DEBUG.clearSolids();
        __dev.solids.addBox(0, -8, 4, 2, 3);
        let boxMesh = null;
        __dev.scene.traverse((o) => {
          if (o.isMesh && o.geometry?.type === 'BoxGeometry') boxMesh = o;
        });
        const out = {
          sunCasts: __dev.lighting.sun.castShadow,
          groundReceives: __dev.world.ground.receiveShadow,
          boxCasts: boxMesh?.castShadow === true,
          // A caster must not receive: its lit face is coplanar with its own
          // caster buffer, which is what turned the old PCF disk into a woven
          // dither (src/solids.js). The rule is kept for the pass that will read
          // it, so dropping it now would be dropping work, not dead code.
          boxReceives: boxMesh?.receiveShadow === true,
          boxShadowSide: boxMesh?.material.shadowSide === THREE.DoubleSide,
        };
        DEBUG.clearSolids();
        return out;
      });
      return r.sunCasts && r.groundReceives && r.boxCasts && r.boxReceives === false &&
        r.boxShadowSide ? true : r;
    });

    test('shadow map size and penumbra radius are stored and clamped, not rendered', async () => {
      const r = await ev(() => {
        const L = __dev.lighting;
        DEBUG.setShadowMap(1024);
        const a = DEBUG.stats().shadowMap;
        DEBUG.setShadowMap(99999);
        const b = DEBUG.stats().shadowMap;
        DEBUG.setShadowMap(10);
        const c = DEBUG.stats().shadowMap;
        // The lighting API returns what it stored, because `light map` and
        // `light radius` print those numbers: superseded, but not silent.
        const ret = [L.setMapSize(1024), L.setMapSize(99999), L.setMapSize(10)];
        const radius = [L.setRadius(3), L.setRadius(99), L.setRadius(-1), L.setRadius('soft')];
        const back = [L.setMapSize(2048), L.setRadius(2)];
        return { a, b, c, ret, radius, back, stat: DEBUG.stats().shadowMap };
      });
      // 256..4096 for the size, 0..8 for the penumbra, and a non-number falls
      // back to the default rather than poisoning the stored value with NaN.
      return r.a === 1024 && r.b === 4096 && r.c === 256 &&
        r.ret.join() === '1024,4096,256' && r.radius.join() === '3,8,0,2' &&
        r.back.join() === '2048,2' && r.stat === 2048 ? true : r;
    });

    test('sun direction is settable and read back', async () => {
      const r = await ev(() => {
        DEBUG.setSun(90, 30);
        const s = DEBUG.stats().sun;
        // A null axis means "leave it alone": the settings pane and the console
        // both drive one of the two at a time.
        DEBUG.setSun(null, 10);
        const partial = DEBUG.stats().sun;
        DEBUG.setSun(-35, 55);
        return { s, partial };
      });
      return r.s.azimuth === 90 && r.s.elevation === 30 &&
        r.partial.azimuth === 90 && r.partial.elevation === 10 ? true : r;
    });

    test('console: light command group', async () => {
      await ev(() => DEBUG.openConsole());
      const line = async (text) => {
        await page.keyboard.type(text);
        await page.keyboard.press('Enter');
      };
      await line('light shadows off');
      const off = await ev(() => DEBUG.stats().shadows);
      await line('light shadows on');
      const on = await ev(() => DEBUG.stats().shadows);
      await line('light map 1024');
      const map = await ev(() => DEBUG.stats().shadowMap);
      await line('light filter pcf');
      await line('light radius 3');
      const radius = await ev(() => __dev.lighting.radius);
      await line('light sun 90 30');
      const sun = await ev(() => DEBUG.stats().sun);
      await line('light int 1.5 0.75');
      const int = await ev(() => ({
        sun: __dev.lighting.sun.intensity,
        hemi: __dev.lighting.hemi.intensity,
      }));
      await line('light panels 0');
      const panels0 = await ev(() => DEBUG.stats().interiorLight);
      await line('light panels 2');
      const panels2 = await ev(() => DEBUG.stats().interiorLight);
      const text = await ev(() => document.getElementById('console-out').textContent);
      await ev(() => {
        DEBUG.closeConsole();
        DEBUG.setShadowMap(2048);
        DEBUG.setShadowRadius(2);
        DEBUG.setSun(-35, 55);
        DEBUG.setInteriorLight(1);
        __dev.lighting.setIntensities(2.2, 1.0);
      });
      // map/filter/radius still parse and still answer — and they say out loud
      // that nothing renders from them, so a command typed against the old rig
      // gets an explanation instead of a silent no-op (src/console.js:364, :373,
      // :376). The names are matched exactly: the whole point of the line is the
      // admission.
      const superseded =
        text.includes('shadow map 1024 — superseded: stored, no pass reads it') &&
        text.includes('shadow filter pcf — superseded: nothing filters until the ray-traced pass') &&
        text.includes('shadow radius 3 — superseded: nothing blurs yet');
      return off === false && on === true && map === 1024 && radius === 3 &&
        sun.azimuth === 90 && sun.elevation === 30 &&
        int.sun === 1.5 && int.hemi === 0.75 &&
        panels0 === 0 && panels2 === 2 && superseded
        ? true
        : { off, on, map, radius, sun, int, panels0, panels2, superseded };
    });

    // Named for what it proves rather than for when it was written: the rig is
    // gone and step 13a's traced mask is not a replacement atlas. The assertions
    // are the same ones that were true before the pass landed and stay true
    // after it — a storage texture the compute pass owns is not a LightShadow,
    // so no light gains a map and the sun's viewport count stays at 1.
    test('no light holds a shadow map — the traced mask is not an atlas', async () => {
      const r = await ev(async () => {
        const THREE = await import('three');
        const sun = __dev.lighting.sun;
        const lights = [];
        __dev.scene.traverse((o) => {
          if (o.isLight) lights.push(o);
        });
        return {
          lights: lights.map((l) => l.type).sort(),
          // The one true witness that no shadow system is active: not a single
          // light holds a rendered atlas. A light either carries no shadow
          // object at all (HemisphereLight has none) or a LightShadow whose
          // `map` is only ever filled by a shadow pass — and there is none.
          // NB: this deliberately does NOT check renderer.shadowMap.enabled.
          // It is a plain config object ({enabled, transmitted, type},
          // vendor/three.webgpu.js:23039, `false` by default) that the WebGPU
          // backend reads only for the lighting cache key (:18378) — there is
          // no shadow pass to consult it — so its runtime value witnesses
          // nothing. The witnesses are the maps, the viewport count and the
          // light inventory below.
          maps: lights.map((l) => (l.shadow ? (l.shadow.map === null ? 'null' : 'set') : 'none')),
          // No cascade state. LightShadow.getViewportCount() is core API and it
          // EXISTS — three.core.js hardcodes _viewportCount = 1 in the
          // constructor (:46911) and nothing in the vendored bundle ever writes
          // it, so a plain shadow answers 1; a cascade rig would split one
          // shadow into 3-4 viewports. The absence is in the VALUE, not the API.
          viewportCount: sun.shadow.getViewportCount(),
          // What the sun does contribute: in the scene, visible, at full
          // intensity, above the horizon at the default elevation. That is all a
          // light needs to be in the frame — no claim about a shadow here.
          sunInScene: sun.parent === __dev.scene,
          sunVisible: sun.visible === true,
          sunIntensity: sun.intensity,
          sunY: sun.getWorldPosition(new THREE.Vector3()).y,
        };
      });
      const ok =
        r.lights.join() === 'DirectionalLight,HemisphereLight' &&
        r.maps.every((m) => m === 'null' || m === 'none') &&
        r.viewportCount === 1 &&
        r.sunInScene && r.sunVisible && Math.abs(r.sunIntensity - 2.2) < 1e-9 && r.sunY > 0;
      return ok ? true : r;
    });
  },
};