/**
 * The sun and its shadows: src/lighting.js and src/sunlight.js. The rig is a
 * cascaded SunLight, so the assertions are about the wiring that is easy to
 * break silently — who casts, who receives, the atlas layout, the bias, and the
 * console surface that drives all of it.
 */
export default {
  group: 'shadows',
  define({ test, ev, page }) {
    test('shadow rig: sun casts, ground receives/casts, box casts but does not receive', async () => {
      const r = await ev(() => {
        DEBUG.clearSolids();
        const c = __dev.solids.addBox(0, -8, 4, 2, 3);
        const ground = __dev.world.ground;
        // find the box mesh in the scene
        let boxMesh = null;
        __dev.scene.traverse((o) => { if (o.isMesh && o.geometry?.type === 'BoxGeometry') boxMesh = o; });
        return {
          sunCasts: __dev.lighting.sun.castShadow,
          groundReceives: ground.receiveShadow,
          boxCasts: boxMesh?.castShadow === true,
          // solids cast but must not receive: a caster's lit face is coplanar with
          // its own shadow-map texels, and PCF's rotated Vogel disk turns that
          // self-comparison into a woven dither (see solids.js).
          boxReceives: boxMesh?.receiveShadow === true,
          hemi: __dev.lighting.hemi.isHemisphereLight === true,
          autoUpdate: __dev.renderer.shadowMap.autoUpdate,
        };
      });
      await ev(() => DEBUG.clearSolids());
      return r.sunCasts && r.groundReceives && r.boxCasts && r.boxReceives === false && r.hemi && r.autoUpdate === false ? true : r;
    });

    test('sun is a 3-cascade SunLight with a 3-wide atlas and bias 0', async () => {
      const r = await ev(() => {
        const sun = __dev.lighting.sun;
        const sh = sun.shadow;
        return {
          isSun: sun.isSunLight === true,
          cascades: sh.getViewportCount(),
          mapWH: sh.map ? [sh.map.width, sh.map.height] : null,
          mapSize: sh.mapSize.x,
          bias: sh.bias,
          normalBias: sh.normalBias,
          extents: [0, 1, 2].map((i) => sh.cascadeExtent(i)),
          farSplit: sh._cascadeData[2].y,
        };
      });
      return r.isSun && r.cascades === 3 &&
        r.mapWH && r.mapWH[0] === 3 * r.mapSize && r.mapWH[1] === r.mapSize &&
        r.bias === 0 && r.normalBias === 0 &&
        r.extents[0] < r.extents[1] && r.extents[1] < r.extents[2] &&
        r.farSplit === 450 ? true : r;
    });

    test('DEBUG.setShadows toggles sun.castShadow and stats', async () => {
      const on = await ev(() => { DEBUG.setShadows(false); return { stat: DEBUG.stats().shadows, cast: __dev.lighting.sun.castShadow }; });
      const off = await ev(() => { DEBUG.setShadows(true); return { stat: DEBUG.stats().shadows, cast: __dev.lighting.sun.castShadow }; });
      return on.stat === false && on.cast === false && off.stat === true && off.cast === true ? true : { on, off };
    });

    test('shadow map size changes (clamped 256..4096)', async () => {
      const r = await ev(() => {
        DEBUG.setShadowMap(1024);
        const a = DEBUG.stats().shadowMap;
        DEBUG.setShadowMap(99999);
        const b = DEBUG.stats().shadowMap;
        DEBUG.setShadowMap(10);
        const c = DEBUG.stats().shadowMap;
        DEBUG.setShadowMap(2048);
        return { a, b, c };
      });
      return r.a === 1024 && r.b === 4096 && r.c === 256 ? true : r;
    });

    test('sun direction is settable and read back', async () => {
      const r = await ev(() => {
        DEBUG.setSun(90, 30);
        const s = DEBUG.stats().sun;
        DEBUG.setSun(-35, 55);
        return s;
      });
      return r.azimuth === 90 && r.elevation === 30 ? true : r;
    });

    test('console: light command group', async () => {
      await ev(() => DEBUG.openConsole());
      await page.keyboard.type('light shadows off');
      await page.keyboard.press('Enter');
      const off = await ev(() => DEBUG.stats().shadows);
      await page.keyboard.type('light shadows on');
      await page.keyboard.press('Enter');
      const on = await ev(() => DEBUG.stats().shadows);
      await page.keyboard.type('light map 1024');
      await page.keyboard.press('Enter');
      const map = await ev(() => DEBUG.stats().shadowMap);
      await page.keyboard.type('light sun 90 30');
      await page.keyboard.press('Enter');
      const sun = await ev(() => DEBUG.stats().sun);
      await page.keyboard.type('light panels 0');
      await page.keyboard.press('Enter');
      const panels0 = await ev(() => DEBUG.stats().interiorLight);
      await page.keyboard.type('light panels 2');
      await page.keyboard.press('Enter');
      const panels2 = await ev(() => DEBUG.stats().interiorLight);
      await ev(() => {
        DEBUG.closeConsole();
        DEBUG.setShadowMap(2048);
        DEBUG.setSun(-35, 55);
        DEBUG.setInteriorLight(1);
      });
      return off === false && on === true && map === 1024 && sun.azimuth === 90 &&
        sun.elevation === 30 && panels0 === 0 && panels2 === 2 ? true : { off, on, map, sun, panels0, panels2 };
    });
  },
};