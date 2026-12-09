#!/usr/bin/env node
/**
 * Free-asset fetcher: CC0 models and PBR textures -> assets/models/.
 *
 * WHY THIS IS A SCRIPT AND NOT A COMMITTED FOLDER
 *   assets/models/ is gitignored, like shots/overpass-cache: ~100 MB of binary
 *   against a repo that otherwise carries text. So acquisition has to be
 *   reproducible from a URL list, which is the same bargain fetch-block.js
 *   strikes with the Overpass cache. MANIFEST.json records what landed, from
 *   where, under which licence, with a sha256 per file — so a fresh checkout can
 *   re-make the tree byte-identically and a licence question has an answer that
 *   survives the download.
 *
 * WHY CC0 ONLY
 *   Three of the README's blockers for the asset-pipeline step are "no licence
 *   policy", "no source named" and "no assets acquired". CC0 removes the first
 *   two at once: no attribution string to thread through the UI, no share-alike
 *   that would force the merged-mesh pipeline to publish geometry, no NC clause
 *   that bites the moment this is shown to anyone. Every source below is
 *   photogrammetric or hand-modelled; none is AI-generated, which is the rule
 *   step 6's limitations allude to but never state.
 *
 * USAGE
 *   node scripts/fetch-assets.js                 # everything
 *   node scripts/fetch-assets.js --only=props    # or --only=textures
 *   node scripts/fetch-assets.js --res=2k        # texture resolution (1k default)
 *   node scripts/fetch-assets.js --list          # what the URL list covers
 *   node scripts/fetch-assets.js --force         # re-download over existing files
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const OUT = join(ROOT, 'assets', 'models');
const MANIFEST = join(OUT, 'MANIFEST.json');

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) endless-grey/1.0 (+https://localhost:8080)';

/* ------------------------------------------------------------------ sources */

/**
 * Model packs. `kind` picks the download path, because none of the three hosts
 * offers the same contract: GitHub serves a tarball by tag, Kenney hands out a
 * signed one-time URL behind a session cookie, Poly Haven is a JSON API.
 */
/**
 * SCALE — the one finding here that the loader has to absorb.
 *
 * None of these packs is metric. src/geo.js fixes the world at 1 unit = 1 m, and
 * measured bounds (min/max over each mesh's POSITION accessor, no node
 * transforms in any of these files) say otherwise:
 *
 *   kit-cidade   street light 1.72, traffic cone-class props 0.2-0.5,
 *                car 0.92 long, road tile exactly 2.00 x 2.00
 *   kenney-*     street lamp 0.67, construction cone 0.09,
 *                dumpster 0.25, road tile exactly 1.00 x 1.00
 *
 * kit-cidade's own README is explicit that "vehicles, props and street
 * furniture use a 'toy' scale that matches the lots" — so the inconsistency is
 * the pack's design, not a defect: the tiles share one grid and the props are
 * shrunk for readability against it. That also means no single scale constant
 * makes a prop physically right. A street lamp wants ~8 m and a cone ~0.5 m, and
 * in these files they are 1.72 and 0.09 — a factor fitted to one is wrong for
 * the other by 4x.
 *
 * So: pick the scale from the *tile*, because that is the piece that has to line
 * up with the OSM street grid, then place props by eye against it. Do not derive
 * one global metres-per-unit and trust it.
 */
const PROPS = [
  {
    id: 'kit-cidade',
    name: 'Low Poly City Kit (Kit Cidade Low Poly)',
    licence: 'CC0-1.0',
    authors: 'Kayque Rotondo, Cláudia Dias Roxinol',
    page: 'https://github.com/kayquer/kit-cidade-lowpoly',
    kind: 'tarball',
    url: 'https://codeload.github.com/kayquer/kit-cidade-lowpoly/legacy.tar.gz/refs/heads/main',
    /** 129 GLB, <=1500 tris and <=150 KB each, Y up and front facing -Z — the
     *  frame src/geo.js already uses, so a prop drops in without a re-orient. */
    note: 'street furniture, road tiles, vehicles, buildings; flat colour, no textures',
    keep: (rel) => rel.split('/')[0] === 'models',
    docs: ['LICENSE', 'README.md', 'llms.txt'],
  },
  {
    id: 'kenney-roads',
    name: 'City Kit (Roads)',
    licence: 'CC0-1.0',
    authors: 'Kenney',
    page: 'https://kenney.nl/assets/city-kit-roads',
    kind: 'kenney',
    slug: 'city-kit-roads',
    note: 'lightposts, barriers, cones, bridges, traffic pieces',
  },
  {
    id: 'kenney-commercial',
    name: 'City Kit (Commercial)',
    licence: 'CC0-1.0',
    authors: 'Kenney',
    page: 'https://kenney.nl/assets/city-kit-commercial',
    kind: 'kenney',
    slug: 'city-kit-commercial',
    note: 'shopfronts, awnings, signage, commercial buildings',
  },
  {
    id: 'kenney-suburban',
    name: 'City Kit (Suburban)',
    licence: 'CC0-1.0',
    authors: 'Kenney',
    page: 'https://kenney.nl/assets/city-kit-suburban',
    kind: 'kenney',
    slug: 'city-kit-suburban',
    note: 'houses, gardens, low-rise dressing',
  },
];

/**
 * Ground, facade and roof surfaces for the grey city. Chosen to cover the
 * surfaces a walked street actually shows, not to be exhaustive — Poly Haven
 * carries 875 textures and most are the same material again.
 *
 * Maps per surface: Diffuse, nor_gl (OpenGL-convention normals, which is what
 * three.js expects — nor_dx is the DirectX flip and would invert every bump),
 * and arm. `arm` packs AO/roughness/metallic into R/G/B, and three.js reads
 * roughnessMap from .g and metalnessMap from .b, so one 1k jpg serves both
 * slots instead of two separate fetches.
 */
const TEXTURES = [
  'asphalt_01', //               street
  'concrete_pavement', //        sidewalk
  'checkered_pavement_tiles', // lobby floor
  'cobblestone_01', //           old paving
  'brick_wall_001', //           facade
  'concrete_wall_001', //        facade
  'metal_plate', //              shutters, industrial
  'roof_tiles', //               roofs
  'wood_planks', //              doors, joists
  'concrete_floor_worn_001', //  interiors
];
const MAPS = ['Diffuse', 'nor_gl', 'arm'];

/* --------------------------------------------------------------------- args */

function parseArgs(argv) {
  const o = { res: '1k', only: null, force: false, list: false, help: false };
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (!m) continue;
    const [, k, v] = m;
    if (k === 'res') o.res = v || '2k';
    else if (k === 'only') o.only = v;
    else if (k === 'force') o.force = true;
    else if (k === 'list') o.list = true;
    else if (k === 'help' || k === 'h') o.help = true;
  }
  return o;
}

/* ------------------------------------------------------------------- helpers */

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function md5(buf) {
  return createHash('md5').update(buf).digest('hex');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** fetch with retry; the CDNs rate-limit and Overpass-style flakiness is normal. */
async function get(url, { headers = {}, tries = 4, binary = true } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, ...headers },
        redirect: 'follow',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      if (!binary) return await res.json();
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      last = err;
      if (i < tries - 1) await sleep(1000 * 2 ** i);
    }
  }
  throw new Error(`${url}\n    ${last && last.message}`);
}

function run(cmd, args) {
  return new Promise((res, rej) => {
    execFile(cmd, args, (err, stdout, stderr) =>
      err
        ? rej(new Error(`${cmd} ${args.join(' ')}\n    ${stderr || err.message}`))
        : res(stdout),
    );
  });
}

async function writeIfNewest(path, buf, force) {
  if (!force) {
    try {
      const have = await readFile(path);
      if (have.length === buf.length && sha256(have) === sha256(buf)) {
        return { bytes: buf.length, sha256: sha256(buf), skipped: true };
      }
    } catch {
      /* absent — fall through and write */
    }
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, buf);
  return { bytes: buf.length, sha256: sha256(buf), skipped: false };
}

async function listFiles(dir) {
  const out = [];
  const walk = async (d, prefix) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(d, e.name), rel);
      else out.push(rel);
    }
  };
  await walk(dir, '');
  return out.sort();
}

/* --------------------------------------------------------------- pack: tar */

async function fetchTarball(pack, force) {
  const stage = await mkdtemp(join(tmpdir(), 'eg-assets-'));
  const tgz = join(stage, 'p.tar.gz');
  try {
    const buf = await get(pack.url);
    await writeFile(tgz, buf);
    await run('tar', ['xzf', tgz, '-C', stage]);

    const top = (await readdir(stage)).find(
      (e) => e !== 'p.tar.gz' && !e.startsWith('.'),
    );
    const src = join(stage, top);

    const dest = join(OUT, pack.id);
    await rm(dest, { recursive: true, force: true });
    await mkdir(dest, { recursive: true });

    const files = [];
    const land = async (from, to) => {
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      files.push({ path: relative(ROOT, to) });
    };
    for (const rel of await listFiles(src)) {
      if (!pack.keep(rel)) continue;
      await land(join(src, rel), join(dest, rel));
    }
    for (const doc of pack.docs || []) {
      try {
        await land(join(src, doc), join(dest, doc));
      } catch {
        /* doc absent upstream — not fatal */
      }
    }
    return files;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------- pack: kenney */

/**
 * Kenney's download is a two-hop flow with a referer gate. The asset id is the
 * hex of the path (`assets/<slug>`), /download-link/<hex> answers with a signed
 * URL, and the CDN serves that URL only when the request claims the asset page
 * as its referer — measured: 403 without, 2.85 MB zip with. It is *not* a
 * session-cookie gate; the page sets no cookie at all, so a cookie jar is
 * dead weight here and the referer is the whole trick.
 */
async function fetchKenney(pack, force) {
  const page = `https://kenney.nl/assets/${pack.slug}`;
  const id = Buffer.from(`assets/${pack.slug}`).toString('hex');
  const { url } = await get(`https://kenney.nl/download-link/${id}`, {
    headers: { Referer: page },
    binary: false,
  });
  if (!url) throw new Error(`${page} -> no signed url`);

  const zip = await get(url, { headers: { Referer: page } });

  const stage = await mkdtemp(join(tmpdir(), 'eg-assets-'));
  try {
    const zp = join(stage, 'p.zip');
    await writeFile(zp, zip);

    /**
     * Keep the GLB tree, and nothing else. The zip carries FBX and OBJ per
     * model too — 228 to 496 entries — and three.js reads neither.
     *
     * The GLBs are *not* self-contained: each references `Textures/colormap.png`
     * by relative URI (measured across all three kits: that one path is the only
     * external image any of them names). It lives beside the models at
     * `Models/GLB format/Textures/`, so it has to land at `<pack>/Textures/`
     * or every one of those 176 models loads with a broken texture reference.
     * GLB-format entries are flattened; the Textures dir keeps its name.
     */
    const listing = (await run('unzip', ['-Z1', zp])).split('\n');
    const isGlbFormat = (l) => /(^|\/)GLB format\//.test(l);
    const glbs = listing.filter((l) => isGlbFormat(l) && l.endsWith('.glb'));
    if (!glbs.length) throw new Error(`${pack.slug}: no GLB entries in zip`);

    const dest = join(OUT, pack.id);
    await rm(dest, { recursive: true, force: true });
    await mkdir(dest, { recursive: true });
    await run('unzip', ['-o', '-j', zp, ...glbs, '-d', dest]);

    /** `Models/GLB format/Textures/x` -> `<pack>/Textures/x`, so the GLBs'
     *  relative `Textures/colormap.png` resolves from where they land. */
    const tex = listing.filter(
      (l) => isGlbFormat(l) && /\/GLB format\/Textures\//.test(l) && !l.endsWith('/'),
    );
    if (tex.length) {
      await mkdir(join(dest, 'Textures'), { recursive: true });
      await run('unzip', ['-o', '-j', zp, ...tex, '-d', join(dest, 'Textures')]);
    }

    const files = [];
    for (const rel of await listFiles(dest)) {
      files.push({ path: relative(ROOT, join(dest, rel)) });
    }
    const lic = join(dest, 'License.txt');
    try {
      await run('unzip', ['-o', '-j', zp, 'License.txt', '-d', dest]);
      files.push({ path: relative(ROOT, lic) });
    } catch {
      /* no License.txt in this kit */
    }
    return files;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------- pack: poly haven */

async function fetchTextures(res, force) {
  const files = [];
  for (const id of TEXTURES) {
    const meta = await get(`https://api.polyhaven.com/files/${id}`, {
      binary: false,
    });
    for (const map of MAPS) {
      const entry = meta[map] && meta[map][res] && meta[map][res].jpg;
      if (!entry) throw new Error(`${id}: no ${map} at ${res}`);
      const buf = await get(entry.url);

      // The API publishes an md5 per file; a mismatch means a truncated CDN
      // response, which for a normal map is a surface that lights upside down.
      if (entry.md5 && md5(buf) !== entry.md5) {
        throw new Error(`${id}/${map}@${res}: md5 mismatch`);
      }

      const suffix = { Diffuse: 'diff', nor_gl: 'nor_gl', arm: 'arm' }[map];
      const name = `${id}_${suffix}_${res}.jpg`;
      const path = relative(ROOT, join(OUT, 'textures', id, name));
      const info = await writeIfNewest(join(ROOT, path), buf, force);
      files.push({
        path,
        source: `https://polyhaven.com/a/${id}`,
        licence: 'CC0',
        authors: 'Poly Haven',
        map,
        res,
        ...info,
      });
      process.stdout.write(
        `  ${path}  ${(info.bytes / 1e6).toFixed(2)} MB${info.skipped ? ' (cached)' : ''}\n`,
      );
    }
  }
  return files;
}

/* --------------------------------------------------------------------- main */

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) {
    console.log(
      [
        'node scripts/fetch-assets.js [--only=props|textures] [--res=1k|2k|4k] [--force] [--list]',
        '',
        'Model packs:',
        ...PROPS.map((p) => `  ${p.id.padEnd(18)} ${p.licence}  ${p.note}`),
        '',
        `Textures (${TEXTURES.length} x ${MAPS.length} maps):`,
        `  ${TEXTURES.join(', ')}`,
      ].join('\n'),
    );
    return;
  }

  if (opts.list) {
    console.log('props:');
    for (const p of PROPS) console.log(`  ${p.id.padEnd(18)} ${p.page}`);
    console.log(`\ntextures (Poly Haven, CC0, at --res):\n  ${TEXTURES.join('\n  ')}`);
    return;
  }

  await mkdir(OUT, { recursive: true });
  const packs = [];

  const wantProps = !opts.only || opts.only === 'props';
  const wantTex = !opts.only || opts.only === 'textures';

  if (wantProps) {
    for (const pack of PROPS) {
      process.stdout.write(`${pack.id} (${pack.licence})...\n`);
      const t0 = Date.now();
      let files;
      if (pack.kind === 'tarball') files = await fetchTarball(pack, opts.force);
      else files = await fetchKenney(pack, opts.force);

      // Hash the landed tree rather than trusting the transfer: the manifest is
      // the answer to "where did this file come from", and that is only worth
      // anything if it describes the bytes on disk.
      const dest = join(OUT, pack.id);
      for (const f of files) {
        const info = await stat(join(ROOT, f.path));
        const buf = await readFile(join(ROOT, f.path));
        Object.assign(f, {
          bytes: info.size,
          sha256: sha256(buf),
          fetched: new Date().toISOString(),
        });
      }
      packs.push({
        id: pack.id,
        name: pack.name,
        licence: pack.licence,
        authors: pack.authors,
        source: pack.page,
        note: pack.note,
        files,
      });
      const bytes = files.reduce((n, f) => n + f.bytes, 0);
      console.log(
        `  ${files.length} files, ${(bytes / 1e6).toFixed(2)} MB, ${((Date.now() - t0) / 1000).toFixed(1)} s`,
      );
    }
  }

  if (wantTex) {
    process.stdout.write(`poly haven textures @ ${opts.res} (CC0)...\n`);
    const files = await fetchTextures(opts.res, opts.force);
    const withMeta = files.map((f) => ({
      ...f,
      fetched: new Date().toISOString(),
    }));
    packs.push({
      id: 'polyhaven-textures',
      name: 'Poly Haven PBR surfaces',
      licence: 'CC0',
      authors: 'Poly Haven',
      source: 'https://polyhaven.com/textures',
      note: `${TEXTURES.length} surfaces x ${MAPS.join('/')}, OpenGL normals, arm = AO/rough/metal`,
      files: withMeta,
    });
  }

  /**
   * Merge into any existing manifest rather than replacing it. A run of
   * `--only=textures` would otherwise drop every model pack from the record —
   * the manifest is meant to describe the tree on disk, and the tree still has
   * those files in it. Packs not fetched this run are carried over untouched.
   */
  let previous = [];
  try {
    previous = JSON.parse(await readFile(MANIFEST, 'utf8')).packs || [];
  } catch {
    /* first run — nothing to carry */
  }
  const byId = new Map(previous.map((p) => [p.id, p]));
  for (const p of packs) byId.set(p.id, p);

  const manifest = {
    generator: 'scripts/fetch-assets.js',
    generated: new Date().toISOString(),
    /** Stated here because the README's asset-pipeline step names it as the
     *  missing piece: every file below is CC0 and human/scan-made. */
    policy: {
      licence: 'CC0-1.0 (public domain) only',
      aiGenerated: 'excluded',
      attribution: 'not required by licence; recorded anyway, per pack',
    },
    packs: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };

  await writeFile(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

  const total = packs.reduce(
    (n, p) => n + p.files.reduce((m, f) => m + (f.bytes || 0), 0),
    0,
  );
  const count = packs.reduce((n, p) => n + p.files.length, 0);
  console.log(
    `\n${count} files, ${(total / 1e6).toFixed(1)} MB -> assets/models/`,
  );
  console.log(`manifest: ${relative(ROOT, MANIFEST)}`);
}

main().catch((err) => {
  console.error(`\nfetch-assets: ${err.message}`);
  process.exit(1);
});