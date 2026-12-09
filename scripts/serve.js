import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const shotsDir = join(root, 'shots');
const port = Number(process.env.PORT || 8080);

function stamp() {
  // 20261205-193412
  return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
};

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // POST /save-screenshot | /save-perf — the in-page panel buttons write
  // their artifacts straight into the project's shots/ folder.
  if (req.method === 'POST') {
    try {
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 64e6) {
          res.writeHead(413);
          return res.end('payload too large');
        }
        chunks.push(c);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (url.pathname !== '/save-screenshot' && url.pathname !== '/save-perf') {
        res.writeHead(404);
        return res.end('not found');
      }
      await mkdir(shotsDir, { recursive: true });
      const ts = stamp();
      let saved;
      if (url.pathname === '/save-screenshot') {
        const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(body.png ?? '');
        if (!m) {
          res.writeHead(400);
          return res.end('body.png must be a data:image/png;base64 URL');
        }
        const pngName = `screenshot-${ts}.png`;
        const logName = `debug-${ts}.log`;
        await writeFile(join(shotsDir, pngName), Buffer.from(m[1], 'base64'));
        await writeFile(join(shotsDir, logName), String(body.log ?? ''));
        saved = [`shots/${pngName}`, `shots/${logName}`];
      } else {
        const name = `perf-${ts}.json`;
        await writeFile(
          join(shotsDir, name),
          JSON.stringify({ summary: body.summary ?? {}, samples: body.samples ?? [] }, null, 2)
        );
        saved = [`shots/${name}`];
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saved }));
    } catch (err) {
      res.writeHead(500);
      res.end(String(err.message || err));
    }
    return;
  }

  try {
    let path = normalize(decodeURIComponent(url.pathname));
    if (path === sep || path === '/') path = '/index.html';
    const file = join(root, path);
    if (file !== root && !file.startsWith(root)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch (err) {
    const code = err.code === 'ENOENT' || err.code === 'EISDIR' ? 404 : 500;
    res.writeHead(code);
    res.end(String(err.message || err));
  }
}).listen(port, () => {
  console.log(`serving ${root} at http://localhost:${port}/`);
});