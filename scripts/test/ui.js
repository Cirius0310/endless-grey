/**
 * Page-level plumbing: the HUD and grid hotkeys, the footstep counter and the
 * resize path.
 *
 * The draw-call budget that used to live here is gone. It pinned the empty
 * world at <=2 / <=3 / <=6 draws, which was a real measurement of the grey city
 * — one merged chunk mesh, the ground, the sky — but it was a ceiling on the
 * scene rather than on the pipeline, and sourced props (step 11) are meshes by
 * definition: a textured prop cannot merge into the city's single material
 * (src/merge.js), so every prop is a draw call and the first one breaks the
 * test without anything having regressed. What is still worth pinning is the
 * structural claim underneath it, and that lives where it is true: the block
 * merges to one draw call (scripts/test/city.js), and a streamed chunk is one
 * mesh per chunk. Draw calls remain reported by DEBUG.stats() — measured, just
 * no longer asserted.
 */
export default {
  group: 'ui',
  define({ test, ev, sleep, page }) {
    test('F3 toggles the HUD', async () => {
      const r = await ev(() => {
        const hud = document.getElementById('hud');
        const before = hud.hidden;
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F3' }));
        const on = hud.hidden;
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F3' }));
        return { before, on, after: hud.hidden };
      });
      return r.before === true && r.on === false && r.after === true ? true : r;
    });

    test('G toggles the grid', async () => {
      const r = await ev(() => {
        const a = DEBUG.stats().grid;
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyG' }));
        const b = DEBUG.stats().grid;
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyG' }));
        const c = DEBUG.stats().grid;
        return { a, b, c };
      });
      return r.a === false && r.b === true && r.c === false ? true : r;
    });

    test('footstep counter advances only while moving', async () => {
      await ev(() => DEBUG.teleport(0, 0));
      const before = await ev(() => DEBUG.stats().steps);
      await ev(() => DEBUG.walkFor(1));
      const during = await ev(() => DEBUG.stats().steps);
      await sleep(900);
      const after = await ev(() => DEBUG.stats().steps);
      return during > before && after === during ? true : { before, during, after };
    });

    test('window resize keeps rendering at correct size', async () => {
      await page.setViewport({ width: 1024, height: 768, deviceScaleFactor: 1 });
      await sleep(400);
      const r = await ev(() => ({
        w: __dev.renderer.domElement.width,
        h: __dev.renderer.domElement.height,
        aspect: +__dev.camera.aspect.toFixed(3),
      }));
      await page.setViewport({ width: 800, height: 600, deviceScaleFactor: 1 });
      await sleep(300);
      return r.w === 1024 && r.h === 768 && Math.abs(r.aspect - 1024 / 768) < 0.01 ? true : r;
    });
  },
};