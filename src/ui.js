/**
 * In-page control panel:
 *   📸 shot  — save a canvas screenshot + a debug log into the project's shots/
 *   ⏺ rec    — start/stop recording per-frame performance metrics into shots/
 *
 * Files are written by scripts/serve.js (POST /save-screenshot, /save-perf),
 * so they land in the project folder, not the browser's download dir.
 */

// --- console ring buffer (feeds the debug log) ------------------------------
const consoleBuf = [];

function safeArg(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function pushConsole(level, args) {
  const d = new Date();
  const ts = `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  consoleBuf.push(`[${ts}] ${level}: ${args.map(safeArg).join(' ')}`);
  if (consoleBuf.length > 300) consoleBuf.splice(0, consoleBuf.length - 300);
}

for (const level of ['log', 'info', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    pushConsole(level, args);
    orig(...args);
  };
}
window.addEventListener('error', (e) =>
  pushConsole('error', [`${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`])
);
window.addEventListener('unhandledrejection', (e) =>
  pushConsole('error', [`unhandled rejection: ${safeArg(e.reason)}`])
);

// --- panel -------------------------------------------------------------------
export function createUI({ renderer, scene, camera, debugApi }) {
  const panel = document.getElementById('panel');
  const btnShot = document.getElementById('btn-shot');
  const btnRec = document.getElementById('btn-rec');
  const statusEl = document.getElementById('panel-status');

  let hasUi = true;
  if (new URLSearchParams(location.search).get('ui') === '0') {
    hasUi = false;
    panel.hidden = true;
    document.getElementById('crosshair').hidden = true; // keep harness shots clean
  }

  let statusTimer = 0;
  function status(msg, sticky = false) {
    statusEl.textContent = msg;
    clearTimeout(statusTimer);
    if (!sticky) statusTimer = setTimeout(() => (statusEl.textContent = ''), 8000);
  }

  async function post(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} -> ${res.status} ${(await res.text()).slice(0, 120)}`);
    return res.json();
  }

  function buildLog() {
    return [
      `# debug log — ${new Date().toISOString()}`,
      `url       ${location.href}`,
      `viewport  ${innerWidth}x${innerHeight} @dpr ${devicePixelRatio}`,
      `stats     ${JSON.stringify(debugApi.stats())}`,
      ``,
      `# console buffer (last ${consoleBuf.length} entries)`,
      ...consoleBuf,
      '',
    ].join('\n');
  }

  async function screenshot() {
    status('saving screenshot…');
    // Render synchronously first: without preserveDrawingBuffer the canvas
    // buffer is only guaranteed readable inside the same task as a render.
    renderer.render(scene, camera);
    const png = renderer.domElement.toDataURL('image/png');
    const { saved } = await post('/save-screenshot', { png, log: buildLog() });
    status(`saved ${saved.join(' + ')}`);
    return saved;
  }

  // --- performance recorder ---------------------------------------------------
  const MAX_SAMPLES = 500_000;
  let rec = null; // { startedAt, t0, samples, heapAt, heapNow, lastUi }

  function startRec() {
    if (rec) return true;
    rec = { startedAt: Date.now(), t0: performance.now(), samples: [], lastUi: 0 };
    btnRec.textContent = '■ stop';
    btnRec.classList.add('rec');
    status('recording…', true);
    return true;
  }

  function stopRec() {
    if (!rec) return null;
    const r = rec;
    rec = null;
    btnRec.textContent = '● rec';
    btnRec.classList.remove('rec');

    const frameMs = r.samples.map((s) => s[1]).sort((a, b) => a - b);
    if (!frameMs.length) {
      status('rec stopped (no frames)');
      return null;
    }
    const pct = (p) => frameMs[Math.min(frameMs.length - 1, Math.floor(p * frameMs.length))];
    const sum = frameMs.reduce((a, b) => a + b, 0);
    const over = (t) => frameMs.filter((d) => d > t).length;
    const durationSec = (r.samples[r.samples.length - 1][0]) / 1000;

    const summary = {
      startedAt: new Date(r.startedAt).toISOString(),
      durationSec: +durationSec.toFixed(2),
      frames: frameMs.length,
      avgFps: +(frameMs.length / Math.max(durationSec, 1e-6)).toFixed(1),
      frameMs: {
        avg: +(sum / frameMs.length).toFixed(2),
        min: +frameMs[0].toFixed(2),
        median: +pct(0.5).toFixed(2),
        p95: +pct(0.95).toFixed(2),
        p99: +pct(0.99).toFixed(2),
        max: +frameMs[frameMs.length - 1].toFixed(2),
      },
      longFrames: { over20ms: over(20), over33_4ms: over(33.4), over100ms: over(100) },
      heapMB: {
        start: +(r.heapAt ?? 0).toFixed(1),
        end: +(r.heapNow ?? 0).toFixed(1),
      },
      viewport: `${innerWidth}x${innerHeight} @dpr ${devicePixelRatio}`,
    };

    post('/save-perf', { summary, samples: r.samples })
      .then(({ saved }) =>
        status(
          `saved ${saved[0]} — avg ${summary.frameMs.avg}ms, p99 ${summary.frameMs.p99}ms, ${summary.longFrames.over33_4ms} long frames`
        )
      )
      .catch((e) => status(`perf save failed: ${e.message}`));

    return summary;
  }

  /** Called once per rendered frame from the main loop. */
  function tick(dt) {
    if (!rec) return;
    if (rec.samples.length < MAX_SAMPLES) {
      const t = performance.now();
      rec.samples.push([+(t - rec.t0).toFixed(2), +(dt * 1000).toFixed(3)]);
      const heap = performance.memory ? performance.memory.usedJSHeapSize / 1048576 : 0;
      if (rec.heapAt === undefined) rec.heapAt = heap;
      rec.heapNow = heap;
      if (t - rec.lastUi > 500) {
        rec.lastUi = t;
        statusEl.textContent = `recording… ${((t - rec.t0) / 1000).toFixed(1)}s, ${rec.samples.length} frames`;
      }
    }
  }

  btnShot.addEventListener('click', () => {
    screenshot().catch((e) => status(`shot failed: ${e.message}`));
  });
  btnRec.addEventListener('click', () => (rec ? stopRec() : startRec()));

  return { screenshot, startRec, stopRec, tick, status, log: (...args) => pushConsole('log', args), get recRunning() { return !!rec; }, get hasUi() { return hasUi; } };
}