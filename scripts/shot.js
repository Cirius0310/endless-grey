#!/usr/bin/env node
/**
 * Headless screenshot + action harness for the window.DEBUG API.
 *
 * Usage:
 *   node scripts/shot.js <out.png> [options]
 *
 * Options:
 *   --url <url>          page URL                (default http://127.0.0.1:8080/)
 *   --w <px>             viewport width          (default 1280)
 *   --h <px>             viewport height         (default 720)
 *   --tp <x,z>           teleport before shooting
 *   --look <yaw,pitch>   set view angles (degrees)
 *   --walk <seconds>     hold W for N seconds (reports measured speed)
 *   --run                combine with --walk to sprint
 *   --wait <ms>          settle time before the screenshot (default 400)
 *   --eval "<js>"        arbitrary JS run in the page before the shot
 *   --hud                show the F3 debug overlay in the shot
 *   --chrome <path>      Chrome binary           (default $CHROME_PATH or /usr/bin/google-chrome)
 *
 * Auto-starts scripts/serve.js if the URL isn't reachable, and kills it after.
 * Prints page stats (and any --walk / --eval results) as JSON on stdout.
 */
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const positional = [];
const flags = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const key = a.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags[key] = argv[++i];
    else flags[key] = true;
  } else positional.push(a);
}

const out = positional[0];
if (!out) {
  console.error('usage: node scripts/shot.js <out.png> [--tp x,z] [--look yaw,pitch] [--walk s] [--run] [--eval js] [--hud] [--w 1280] [--h 720]');
  process.exit(1);
}

const url0 = new URL(flags.url || 'http://127.0.0.1:8080/');
if (flags.hud) url0.searchParams.set('hud', '1');
if (!flags.ui) url0.searchParams.set('ui', '0'); // keep the panel out of harness shots
const chromePath = flags.chrome || process.env.CHROME_PATH || '/usr/bin/google-chrome';

// --- make sure the server is up (start our own if needed) -------------------
async function probe(u) {
  try {
    const res = await fetch(u, { method: 'HEAD', signal: AbortSignal.timeout(700) });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

let server = null;
if (!(await probe(url0.origin + '/'))) {
  server = spawn(process.execPath, [resolve(dirname(fileURLToPath(import.meta.url)), 'serve.js')], {
    env: { ...process.env, PORT: String(url0.port || 8080) },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50 && !(await probe(url0.origin + '/')); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  process.on('exit', () => server?.kill());
}

// --- drive the page ----------------------------------------------------------
const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--enable-unsafe-swiftshader', // software WebGL in headless/no-GPU environments
    '--hide-scrollbars',
    '--mute-audio',
  ],
});

try {
  const page = await browser.newPage();
  await page.setViewport({
    width: Number(flags.w || 1280),
    height: Number(flags.h || 720),
    deviceScaleFactor: 1,
  });
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  page.on('console', (m) => m.type() === 'error' && console.error('[console]', m.text()));

  await page.goto(url0.href, { waitUntil: 'load', timeout: 15000 });
  await page.waitForFunction('window.DEBUG && window.DEBUG.ready === true', { timeout: 15000 });

  const results = {};

  if (flags.tp) {
    const [x, z] = String(flags.tp).split(',').map(Number);
    await page.evaluate((x, z) => window.DEBUG.teleport(x, z), x, z);
  }
  if (flags.look) {
    const [yaw, pitch] = String(flags.look).split(',').map(Number);
    await page.evaluate((yaw, pitch) => window.DEBUG.look(yaw, pitch), yaw, pitch);
  }
  if (flags.walk) {
    results.walk = await page.evaluate(
      (s, run) => window.DEBUG.walkFor(s, { run }),
      Number(flags.walk),
      flags.run === true
    );
  }
  if (typeof flags.eval === 'string') {
    results.eval = await page.evaluate(`(async () => { ${flags.eval} })()`);
  }
  if (flags.wait) await new Promise((r) => setTimeout(r, Number(flags.wait)));

  await mkdir(dirname(resolve(out)), { recursive: true });
  await page.screenshot({ path: resolve(out) });
  results.stats = await page.evaluate(() => window.DEBUG.stats());
  results.screenshot = resolve(out);

  console.log(JSON.stringify(results, null, 2));
} finally {
  await browser.close();
  server?.kill();
}