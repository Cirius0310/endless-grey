#!/usr/bin/env node
/**
 * Easy launcher: start the dev server and open the browser in one command.
 *
 *   npm run launch        (or: ./launch.sh)
 *
 * Set LAUNCH_NO_OPEN=1 to skip opening a browser (CI / remote boxes).
 * Set PORT=… to use a different port. Ctrl+C stops the server.
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 8080);
const url = `http://localhost:${port}/`;

async function probe() {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(600) });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

function openBrowser() {
  if (process.env.LAUNCH_NO_OPEN) return;
  const cmd =
    process.platform === 'darwin'
      ? ['open', url]
      : process.platform === 'win32'
        ? ['cmd', '/c', 'start', '', url]
        : ['xdg-open', url];
  try {
    spawn(cmd[0], cmd.slice(1), { stdio: 'ignore', detached: true }).unref();
  } catch (err) {
    console.log(`launcher: could not open a browser (${err.message}); visit ${url}`);
  }
}

if (await probe()) {
  // Server already running (e.g. `npm start` elsewhere) — just open the page.
  console.log(`launcher: server already running at ${url}`);
  openBrowser();
  process.exit(0);
}

const server = spawn(process.execPath, [resolve(here, 'serve.js')], {
  env: { ...process.env, PORT: String(port) },
  stdio: 'inherit',
});

for (let i = 0; i < 100 && !(await probe()); i++) {
  await new Promise((r) => setTimeout(r, 100));
}
if (!(await probe())) {
  console.error('launcher: server did not come up');
  server.kill();
  process.exit(1);
}

openBrowser();
console.log(`launcher: ${url} — press Ctrl+C to stop`);

const stop = () => {
  server.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', (code) => process.exit(code ?? 0));