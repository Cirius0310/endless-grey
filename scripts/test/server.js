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
      // PNG magic proves a file was written, not that anything was in it: a blank
      // capture is a perfectly valid PNG, and under WebGPU the canvas readback is
      // no longer covered by WebGL's same-task guarantee (src/ui.js). So read the
      // bytes the server actually wrote back into the page and measure them.
      // Non-uniformity is the claim, hence a floor of "more than one colour"
      // rather than a brightness threshold. The empty world after harness.reset()
      // is a sky gradient over a ground plane, and the two measurements of it are
      // of different quantities: this button's own path (PNG written by the
      // server, decoded back in the page under this group's HARDWARE flags) gives
      // meanLum 157.4 / stdLum 21.92 / 18 distinct RGB triples, while the direct
      // canvas probe harness.js:59 records the same picture at meanLum 157.26 /
      // stdLum 21.87 / 18 distinct with every pixel non-zero. 18 is a count of
      // exact colours in a smooth gradient, not of shading steps — which is why
      // the assertion is "more than one" and not a floor on either figure.
      // (The black-frame warning in harness.js is about the *composited*
      // page.screenshot frame, a third quantity: meanLum 9.26 under the Vulkan
      // pair, or meanLum 158.66 / 178 distinct under shot.js's own flags,
      // harness.js:63-65. Neither belongs here — the canvas backing store this
      // test reads is not black under these flags.)
      const frame = await ev(async (path) => {
        const res = await fetch(path, { cache: 'no-store' });
        const bmp = await createImageBitmap(await res.blob());
        const c = document.createElement('canvas');
        c.width = bmp.width;
        c.height = bmp.height;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data;
        let sum = 0;
        let sum2 = 0;
        let n = 0;
        const colors = new Set();
        for (let i = 0; i < d.length; i += 4) {
          const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
          sum += l;
          sum2 += l * l;
          n++;
          if (colors.size < 4096) colors.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
        }
        const mean = n ? sum / n : 0;
        bmp.close();
        return {
          w: c.width,
          h: c.height,
          px: n,
          meanLum: +mean.toFixed(2),
          stdLum: +Math.sqrt(Math.max(0, sum2 / Math.max(n, 1) - mean * mean)).toFixed(2),
          distinctColors: colors.size,
        };
      }, png);
      await rm(pngPath); await rm(logPath);
      const ok =
        saved.length === 2 && isPng && frame.px > 0 &&
        frame.stdLum > 0 && frame.distinctColors > 1 &&
        logText.includes('# debug log') && logText.includes('stats');
      return ok ? true : { saved, isPng, frame, log: logText.slice(0, 200) };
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
      // Shape, not speed — AGENTS.md: "No wall-clock performance assertions".
      // The recorder's value is that it writes a well-formed summary of the
      // frames that really rendered; a slow machine still owes exactly this
      // (measured on the software rasteriser: 19 frames at avgFps 16.6 wrote a
      // perfectly good file, and `frames > 20` failed on it). So frames/duration
      // prove real recording happened and the field list pins the documented
      // summary (src/ui.js stopRec). No fps floor, no frameMs ceiling — those
      // numbers are evidence for the reader, never thresholds.
      const s = j.summary ?? {};
      const fm = s.frameMs ?? {};
      const lf = s.longFrames ?? {};
      const hm = s.heapMB ?? {};
      const checks = {
        startedAt: typeof s.startedAt === 'string',
        durationSec: Number.isFinite(s.durationSec) && s.durationSec > 0,
        frames: Number.isFinite(s.frames) && s.frames > 0,
        avgFps: Number.isFinite(s.avgFps),
        frameMs: ['avg', 'min', 'median', 'p95', 'p99', 'max'].every((k) => Number.isFinite(fm[k])),
        longFrames: ['over20ms', 'over33_4ms', 'over100ms'].every((k) => Number.isFinite(lf[k])),
        heapMB: ['start', 'end'].every((k) => Number.isFinite(hm[k])),
        viewport: typeof s.viewport === 'string',
        // The summary is derived from the samples and the server writes both
        // verbatim (scripts/serve.js /save-perf), so the file carries one
        // sample per recorded frame — structure, not rate.
        samples: Array.isArray(j.samples) && j.samples.length === s.frames,
      };
      const bad = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
      return bad.length === 0 ? true : { bad, summary: s };
    });
  },
};