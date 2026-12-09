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

const COMMON = ['--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars', '--mute-audio'];

/**
 * Hardware WebGL, which headless Chrome will not pick on its own: without an
 * explicit ANGLE backend it falls back to SwiftShader even on a machine with a
 * GPU. That matters more here than it sounds — the streaming tests are
 * frame-rate bound (the build queue drains one chunk per frame), and a city load
 * measured 1.1 s on a GPU against 20.5 s on the software rasteriser.
 */
const HARDWARE = [...COMMON, '--use-gl=angle', '--use-angle=gl'];

/**
 * The fallback. `--enable-unsafe-swiftshader` is what allows a software context
 * at all: without it a failed hardware init leaves `getContext('webgl2')` null
 * and nothing in the suite can render.
 */
const SOFTWARE = [...COMMON, '--enable-unsafe-swiftshader'];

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