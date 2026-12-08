/**
 * scripts/serve.js and the two save endpoints behind the in-page panel:
 * static routing, the traversal guard, and the screenshot / perf-recorder
 * writes that land in shots/.
 */
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { root, shotsDir } from './harness.js';

export default {
  group: 'server',
  define({ test, ev, sleep, BASE }) {
    test('static server: ok, js, 404, no traversal', async () => {
      const ok = await fetch(BASE);
      const js = await fetch(BASE + 'src/main.js');
      const missing = await fetch(BASE + 'nope.js');
      const trav = await fetch(BASE + '..%2F..%2Fetc%2Fpasswd');
      const travBody = await trav.text();
      return ok.status === 200 && js.status === 200 && missing.status === 404 && trav.status !== 200 && !travBody.includes('root:')
        ? true
        : { ok: ok.status, js: js.status, missing: missing.status, trav: trav.status };
    });

    test('screenshot button writes png + debug log', async () => {
      const saved = await ev(() => DEBUG.screenshot());
      const [png, log] = saved;
      const pngPath = join(root, png);
      const logPath = join(root, log);
      const logText = await readFile(logPath, 'utf8');
      const isPng = (await readFile(pngPath)).subarray(1, 4).toString() === 'PNG';
      await rm(pngPath); await rm(logPath);
      return saved.length === 2 && isPng && logText.includes('# debug log') && logText.includes('stats') ? true : saved;
    });

    test('perf recorder writes a summary with frames', async () => {
      const before = new Set(await readdir(shotsDir));
      await ev(() => DEBUG.startRec());
      await sleep(1200);
      await ev(() => DEBUG.stopRec());
      let file = null;
      for (let i = 0; i < 50 && !file; i++) {
        await sleep(100);
        file = (await readdir(shotsDir)).find((f) => f.startsWith('perf-') && !before.has(f)) ?? null;
      }
      if (!file) return 'no perf file written';
      const j = JSON.parse(await readFile(join(shotsDir, file), 'utf8'));
      await rm(join(shotsDir, file));
      return j.summary.frames > 20 && j.summary.frameMs.avg > 0 && j.samples.length > 20 ? true : j.summary;
    });
  },
};