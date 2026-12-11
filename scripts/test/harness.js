/**
 * Harness shared by every test group: the throwaway server, the Chrome page
 * they drive, and the reset that makes any group runnable on its own.
 *
 * A group is a module exporting `{ group, define }`. `define(t)` registers its
 * tests with `t.test(name, fn)`; it is called once to collect the list (so
 * `--list` needs neither a server nor a browser) and again, against the live
 * page, to run. Nothing happens until the runner asks for it.
 *
 * A test's `fn` returns `true` to pass, or anything else — the runner prints
 * it — to fail. Throwing also fails, with the message as the detail.
 */
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export const root = resolve(here, '../..');
export const shotsDir = join(root, 'shots');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PORT = Number(process.env.TEST_PORT || 8097);
const BASE = `http://127.0.0.1:${PORT}/`;
const chromePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const forceSoftware = process.env.TEST_GL === 'software';

// `--enable-unsafe-webgpu` is what puts navigator.gpu in headless Chrome. Without
// it the property is missing, WebGPUBackend.init() throws on
// `navigator.gpu.requestAdapter`, Renderer.init() catches that and quietly swaps
// in the WebGL2 backend (three.webgpu.js:23149) — the suite would then pass
// against the wrong renderer with nothing but a warn() to show for it. It lives
// in COMMON so both sets carry it: even the SwiftShader fallback gets a real
// (software) WebGPU device instead of a silent backend swap.
const COMMON = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--hide-scrollbars',
  '--mute-audio',
  '--enable-unsafe-webgpu',
];

/**
 * The real-GPU combination for headless Chrome, which will not pick it on its
 * own. Without the explicit ANGLE + Vulkan pair, headless WebGPU lands on a
 * SwiftShader adapter (headful on DISPLAY=:1 lands on nvidia/lovelace) — and
 * that is not only slow, it is wrong: WebGPU clamps dt per frame, so at
 * SwiftShader's few fps the player loses simulated time and the fixed-wall-time
 * walking tests read ~2.0 m/s instead of 2.5 (measured: movement's yaw-only
 * test avgSpeed 2.0, collision's baseline walk 4.002 m per 2 s, the two
 * collision-stop tests missing their face+radius landing point). With the
 * Vulkan/SkiaRenderer pair the headless adapter IS the real GPU — measured:
 * deviceAdapterInfo vendor nvidia / architecture lovelace, deviceLost none, no
 * page errors, and offscreen render-target readback pixel-identical to WebGL —
 * and those walking tests pass. What is black under this pair is the
 * *composited* page.screenshot frame — measured meanLum 9.26, only 18780 of
 * 480000 px non-zero (just the overlay UI) — not the canvas *backing store* the
 * suite reads: toDataURL measured meanLum 157.26 / stdLum 21.87 / 18 distinct
 * with every pixel non-zero. The suite never composites (pixels come through
 * readRenderTargetPixelsAsync and DEBUG.screenshot()'s toDataURL; the walking
 * tests measure CPU-side player state), so the black composite is harmless
 * here. scripts/shot.js is the one thing that needs a visible canvas and keeps
 * its own working flags (--use-angle=gl, no vulkan), under which the composite
 * IS real (measured meanLum 158.66 / 178 distinct); it carries
 * --enable-unsafe-swiftshader only as the GPU-less fallback, where angle+gl has
 * no hardware adapter to bind and Chrome would otherwise present an empty canvas.
 *
 * `--use-angle` appears twice because the measured row is kept verbatim:
 * Chrome's switch map keeps the last value, so the effective pair is
 * angle+vulkan.
 */
const HARDWARE = [
  ...COMMON,
  '--use-gl=angle',
  '--use-angle=gl',
  '--enable-features=Vulkan,UseSkiaRenderer',
  '--use-angle=vulkan',
];

/**
 * The software fallback — for a machine with no GPU, or TEST_GL=software. It is
 * HARDWARE with the ANGLE backend pointed at SwiftShader instead of the real
 * GPU, and the Vulkan feature flag is what makes that survivable. Each flag:
 *
 *   --enable-unsafe-swiftshader  allows a software context at all; without it a
 *     failed hardware init leaves `getContext('webgl2')` null and nothing in the
 *     suite can render.
 *   --use-gl=angle --use-angle=swiftshader
 *     routes ANGLE and Dawn onto the SwiftShader Vulkan backend. Without an
 *     explicit --use-angle Chrome defaults the GPU process to Vulkan and Dawn's
 *     instance is unstable: the previous set (just --enable-unsafe-swiftshader)
 *     and even --use-angle=swiftshader alone each threw four
 *     `OperationError: Instance dropped in popErrorScope` / "A valid external
 *     Instance reference no longer exists" and left the canvas backing store
 *     fully transparent (meanLum 0, 0 of 480000 px non-zero).
 *   --enable-features=Vulkan,UseSkiaRenderer
 *     is the piece that stabilises Dawn's Vulkan instance. Added to the
 *     swiftshader pair it stops the drop entirely: Dawn lands on the SwiftShader
 *     adapter (adapterInfo vendor google / architecture swiftshader), the canvas
 *     backing store renders for real (meanLum 157.23 / stdLum 21.84 / 17
 *     distinct, every pixel non-zero), and there are zero instance-drop errors.
 *
 * As under HARDWARE the *composited* page.screenshot frame is black here too
 * (meanLum 0) — harmless, because the suite reads the backing store
 * (DEBUG.screenshot / readRenderTargetPixelsAsync), never the composite. This
 * path is an order of magnitude slower (the frame-rate-bound tests take
 * seconds), but it is the right renderer, never the silent WebGL2 swap.
 */
const SOFTWARE = [
  ...COMMON,
  '--enable-unsafe-swiftshader',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-features=Vulkan,UseSkiaRenderer',
];

const SW_NAMES = /swiftshader|llvmpipe|softpipe|software/i;

async function launch(executablePath, args) {
  const browser = await puppeteer.launch({ executablePath, headless: true, args });
  return { browser, page: await browser.newPage() };
}

/** What is actually rasterising, so a slow run can be told apart from a broken one. */
async function rendererOf(page) {
  try {
    return await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      if (!gl) return null;
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      return dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : String(gl.getParameter(gl.RENDERER));
    });
  } catch {
    return null;
  }
}

const isSoftware = (r) => !r || SW_NAMES.test(r);

/** Does a test survive a filter? Filters are case-insensitive substrings. */
export function matches(test, filters) {
  if (!filters.length) return true;
  const hay = `${test.group} ${test.name}`.toLowerCase();
  return filters.some((f) => hay.includes(f.toLowerCase()));
}

/**
 * Every test the groups register, in run order, without touching the machine:
 * `define` only records, so listing costs a module load.
 */
export function collect(groups) {
  const tests = [];
  for (const g of groups) {
    g.define({ test: (name, fn) => tests.push({ group: g.group, name, fn }) });
  }
  return tests;
}

/**
 * Start the server and Chrome, collect the groups' tests against the live page
 * and hand back the context the runner drives.
 */
export async function open(groups) {
  // --- server ---------------------------------------------------------------
  // Its own port, so a dev server on 8080 is never in the way.
  const server = spawn(process.execPath, [resolve(here, '../serve.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  process.on('exit', () => server.kill());

  async function probe() {
    try {
      const res = await fetch(BASE, { method: 'HEAD', signal: AbortSignal.timeout(600) });
      return res.ok || res.status === 404;
    } catch {
      return false;
    }
  }
  for (let i = 0; i < 60 && !(await probe()); i++) await sleep(100);
  if (!(await probe())) {
    server.kill();
    throw new Error(`test server did not start on port ${PORT}`);
  }

  // --- browser --------------------------------------------------------------
  let { browser, page } = await launch(chromePath, forceSoftware ? SOFTWARE : HARDWARE);
  let used = await rendererOf(page);

  // A machine with no GPU gets no WebGL context at all under HARDWARE, and the
  // suite cannot run without one — so retry once on the software rasteriser.
  if (!forceSoftware && isSoftware(used)) {
    await browser.close();
    ({ browser, page } = await launch(chromePath, SOFTWARE));
    used = await rendererOf(page);
    console.log(`note: no hardware WebGL (${used || 'no context'}) — SwiftShader, which is an order of magnitude slower`);
  }
  console.log(`chrome: ${used || 'no WebGL context'}`);

  await page.setViewport({ width: 800, height: 600, deviceScaleFactor: 1 });

  const pageErrors = [];
  page.on('pageerror', (e) => {
    pageErrors.push(e.message);
    console.error('[pageerror]', e.message);
  });

  const ev = (fn, ...args) => page.evaluate(fn, ...args);
  const ready = () =>
    page.waitForFunction('window.DEBUG && window.DEBUG.ready === true', { timeout: 15000 });

  const ctx = {
    tests: [],
    page,
    ev,
    sleep,
    ready,
    BASE,
    pageErrors,

    /**
     * A known page: fresh load with the panel out of the way, and every setting
     * a test can disturb put back to its default. Groups run against this, so
     * the order groups are selected in does not change what any of them sees.
     *
     * The reload is what really resets: streaming, colliders, solids and the
     * light level are all in-memory. What it cannot undo is localStorage, hence
     * the DEBUG calls below — those are the settings that survive a reload.
     */
    async reset() {
      await page.goto(BASE + '?ui=0', { waitUntil: 'load' });
      await ready();
      await ev(() => {
        DEBUG.setSens(1);
        DEBUG.setMuted(false);
        DEBUG.setHeadBob(true);
        DEBUG.setGrid(false);
        DEBUG.setHud(false);
        DEBUG.setShadows(true);
        DEBUG.setSun(-35, 55);
        DEBUG.setShadowMap(2048);
        DEBUG.setInteriorLight(1);
        DEBUG.setStreamRadii({ load: 420, unload: 520 });
        DEBUG.setStreamBudget(6);
        DEBUG.clearBlock();
        DEBUG.clearCity();
        DEBUG.clearProps();
        DEBUG.clearSolids();
        DEBUG.teleport(0, 0);
        DEBUG.releaseAll();
      });
    },

    async close() {
      await browser.close();
      server.kill();
    },
  };

  for (const g of groups) {
    g.define({ ...ctx, test: (name, fn) => ctx.tests.push({ group: g.group, name, fn }) });
  }
  return ctx;
}