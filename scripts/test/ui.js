/**
 * Page-level plumbing: the HUD and grid hotkeys, the footstep counter, the
 * draw-call budget (the structural half of the perf story — how many passes a
 * frame costs, not how fast the machine runs them) and the resize path.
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

    test('draw calls stay minimal (<=2 plain, <=3 boxed, <=6 while moving)', async () => {
      const plain = await ev(() => DEBUG.stats().drawCalls);
      const boxed = await ev(async () => {
        __dev.solids.addBox(0, -8, 4, 2, 3);
        await new Promise((r) => setTimeout(r, 300)); // let the shadow map settle
        const d = DEBUG.stats().drawCalls;
        return d;
      });
      // while walking the shadow map refits every frame: the box casts once per
      // cascade (3), on top of the three main-pass draws
      const moving = await ev(async () => {
        DEBUG.teleport(0, 20); // open ground, so the shadow map actually updates
        DEBUG.press('KeyW');
        await new Promise((r) => setTimeout(r, 700));
        const d = DEBUG.stats().drawCalls;
        DEBUG.releaseAll();
        await new Promise((r) => setTimeout(r, 300));
        DEBUG.clearSolids();
        return d;
      });
      return plain <= 2 && boxed <= 3 && moving <= 6 ? true : { plain, boxed, moving };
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