#!/usr/bin/env node
/**
 * Offline block fetcher: OpenStreetMap -> projected, cleaned, simplified JSON.
 *
 * WHY THIS RUNS OFFLINE (in node, not the browser)
 *   - Raw OSM is noisy: duplicate nodes, unclosed ways, "yes" where a number
 *     belongs, courtyards split across relations. Debugging that belongs in a
 *     script you can re-run in a second, not behind a render loop.
 *   - It lets us sweep simplification tolerance and *measure* the vertex and
 *     triangle cost before committing to an asset budget.
 *   - The browser then only ever sees a clean, already-projected, already-
 *     quantised-shaped asset. If the runtime is slow, the data is not why.
 *
 * USAGE
 *   node scripts/fetch-block.js                              # default Midtown block
 *   node scripts/fetch-block.js --tol=0.5 --out=assets/blocks/x.json
 *   node scripts/fetch-block.js --lat-min=40.74 --lon-min=-73.99 --lat-max=40.75 --lon-max=-73.98
 *
 * The emitted file is the contract src/block.js reads. Bump SCHEMA when it
 * changes incompatibly; the loader refuses unknown schemas rather than
 * guessing.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFrame,
  DEFAULT_ORIGIN,
  area,
  closeRing,
  dedupeRing,
  ensureCCW,
  resolveHeight,
  roundCm,
  simplifyRing,
} from '../src/geo.js';

const SCHEMA = 1;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/** Overpass endpoints, tried in order. The main instance is frequently full. */
const HOSTS = [
  'https://overpass-api.de',
  'https://overpass.kumi.systems',
  'https://overpass.private.coffee',
];

function parseArgs(argv) {
  const out = {
    latMin: 40.7470,
    lonMin: -73.9880,
    latMax: 40.7500,
    lonMax: -73.9830,
    tol: 0.35,
    floor: 3.0,
    out: 'assets/blocks/empire-state.json',
    originLat: DEFAULT_ORIGIN.lat,
    originLon: DEFAULT_ORIGIN.lon,
    host: null,
    timeout: 55,
    cache: 'shots/overpass-cache.json',
    refetch: false,
  };
  for (const a of argv) {
    const m = /^--([^=]+)=(.*)$/.exec(a);
    if (!m) continue;
    const [, k, v] = m;
    if (k === 'tol' || k === 'floor' || k === 'timeout') out[k] = Number(v);
    else if (k === 'lat-min') out.latMin = Number(v);
    else if (k === 'lat-max') out.latMax = Number(v);
    else if (k === 'lon-min') out.lonMin = Number(v);
    else if (k === 'lon-max') out.lonMax = Number(v);
    else if (k === 'origin-lat') out.originLat = Number(v);
    else if (k === 'origin-lon') out.originLon = Number(v);
    else if (k === 'refetch') out.refetch = v !== '0' && v !== 'false';
    else out[k] = v;
  }
  return out;
}

/**
 * Query buildings AND multipolygon relations in one round trip. Relations
 * matter: that is how courtyards (a hole inside an outer ring) are modelled,
 * and European city blocks are full of them. Querying ways alone silently
 * turns every courtyard into a solid block.
 */
function buildQuery(a) {
  const bbox = `${a.latMin},${a.lonMin},${a.latMax},${a.lonMax}`;
  return `[out:json][timeout:${a.timeout}];
(
  way["building"](${bbox});
  relation["type"="multipolygon"]["building"](${bbox});
);
out geom;`;
}

/**
 * Fetch with mirror fallback and exponential backoff. Overpass answers 429/504
 * when busy; retrying the same host a few times before moving on is what makes
 * this script usable rather than flaky.
 */
async function fetchOverpass(query, hosts) {
  const errors = [];
  for (const host of hosts) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const url = `${host}/api/interpreter`;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'endless-grey-city-spike/0.1 (local research)',
          },
          body: `data=${encodeURIComponent(query)}`,
          signal: AbortSignal.timeout((Number(query.match(/timeout:(\d+)/)?.[1]) || 55) * 1000 + 20000),
        });

        // Overpass answers 429/502/504 when busy, and some mirrors return an
        // HTML/XML error page with a 200. Both are retryable, and neither is
        // JSON, so check the content type before parsing or the failure
        // surfaces as a confusing "Unexpected token '<'".
        const ct = res.headers.get('content-type') || '';
        if (!res.ok || !ct.includes('json')) {
          const body = (await res.text().catch(() => '')).slice(0, 120).replace(/\s+/g, ' ');
          errors.push(`${host}: HTTP ${res.status} ${ct ? ct.split(';')[0] : ''} ${body}`.trim());
          await sleep(2000 * 2 ** attempt);
          continue;
        }

        const json = await res.json();
        if (json.remark && /timeout|queue|capacity|busy/i.test(json.remark)) {
          errors.push(`${host}: ${json.remark}`);
          await sleep(2000 * 2 ** attempt);
          continue;
        }
        return { json, host };
      } catch (e) {
        errors.push(`${host}: ${e.message}`);
        await sleep(2000 * 2 ** attempt);
      }
    }
  }
  throw new Error(`All Overpass hosts failed:\n  ${errors.join('\n  ')}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Raw-response cache. Overpass's public instances are publicly saturated, and
 * sweeping simplification tolerance should not mean re-downloading the same
 * block ten times. Cached under shots/ (gitignored dev artefacts) by default.
 */
async function loadRaw(query, a) {
  if (!a.cache) return fetchOverpass(query, a.host ? [a.host] : HOSTS);

  const cachePath = resolve(ROOT, a.cache);
  if (!a.refetch) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8'));
      if (cached?.elements?.length) {
        console.log(`  using cache ${a.cache} (${cached.elements.length} elements)`);
        return { json: cached, host: 'cache' };
      }
    } catch {
      /* missing or corrupt: fall through to the network */
    }
  }

  const result = await fetchOverpass(query, a.host ? [a.host] : HOSTS);
  await mkdir(dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify(result.json));
  console.log(`  cached raw response -> ${a.cache}`);
  return result;
}

/**
 * Turn raw Overpass elements into clean buildings.
 *
 * Returns { buildings, warnings }. Warnings are surfaced rather than swallowed:
 * a silently-dropped courtyard or a building with no usable height is exactly
 * the kind of thing that would otherwise show up as "the city looks wrong"
 * three steps later.
 */
function convert(json, a, frame) {
  const warnings = [];
  const elements = json.elements || [];

  const wayGeo = new Map(); // id -> raw [{lat,lon},...] from `out geom`
  const relations = [];
  const standaloneWays = [];

  for (const el of elements) {
    if (el.type === 'way') {
      if (Array.isArray(el.geometry)) wayGeo.set(el.id, el.geometry);
      standaloneWays.push(el);
    } else if (el.type === 'relation') {
      relations.push(el);
    }
  }

  // Ways consumed as members of a multipolygon must not also become their own
  // building, or the courtyard building gets drawn twice.
  const consumed = new Set();

  const buildings = [];

  for (const rel of relations) {
    const tags = rel.tags || {};
    const members = rel.members || [];
    const outer = [];
    const holes = [];
    let sawPart = false;

    for (const mem of members) {
      if (mem.type !== 'way') continue;
      const role = mem.role || '';
      // `out geom` inlines each member's geometry, which is what makes
      // multipolygons work: the member ways usually carry no `building` tag of
      // their own, so a `way["building"]` query never returns them. Without
      // the inline geometry every courtyard relation resolves to "no outer
      // ring" and is dropped.
      const geo = Array.isArray(mem.geometry) ? mem.geometry : wayGeo.get(mem.ref);
      if (!geo) continue;
      wayGeo.set(mem.ref, geo);
      consumed.add(mem.ref);
      if (role === 'inner') holes.push(geo);
      else if (role === 'outer') outer.push(geo);
      // "label" and unroledded members are not building outline.
    }

    // building:part means the relation describes facade parts of one building,
    // not a footprint. Out of scope for the spike; report it.
    if (tags['building:part']) sawPart = true;
    if (sawPart) {
      warnings.push(`relation ${rel.id}: building:part ignored (facade parts not supported yet)`);
      continue;
    }

    if (!outer.length) {
      warnings.push(`relation ${rel.id}: no outer ring, skipped`);
      continue;
    }

    const rings = outer.map((g) => projectRing(g, frame, a));
    const holeRings = holes.map((g) => projectRing(g, frame, a));

    buildings.push({
      id: rel.id,
      name: tags.name || null,
      kind: tags.building || null,
      height: resolveHeight(tags, a.floor),
      heightSource: heightSource(tags),
      levels: tags['building:levels'] ? Number(tags['building:levels']) : null,
      // rings[0] is the outer contour; the rest are holes (courtyards).
      rings: [rings[0], ...holeRings],
      area: roundCm(area(rings[0])),
    });
  }

  for (const way of standaloneWays) {
    if (consumed.has(way.id)) continue;
    const tags = way.tags || {};
    const geo = wayGeo.get(way.id);
    if (!geo || geo.length < 4) {
      warnings.push(`way ${way.id}: too few nodes, skipped`);
      continue;
    }
    const ring = projectRing(geo, frame, a);
    buildings.push({
      id: way.id,
      name: tags.name || null,
      kind: tags.building || null,
      height: resolveHeight(tags, a.floor),
      heightSource: heightSource(tags),
      levels: tags['building:levels'] ? Number(tags['building:levels']) : null,
      rings: [ring],
      area: roundCm(area(ring)),
    });
  }

  return { buildings, warnings };
}

function heightSource(tags) {
  if (tags.height) return 'tag:height';
  if (tags['building:levels']) return 'tag:building:levels';
  return 'default';
}

/** Geographic ring -> projected, deduped, closed, simplified, wound world ring. */
function projectRing(geo, frame, a) {
  let ring = [];
  for (const p of geo) {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    ring.push(frame.toWorld(p.lat, p.lon));
  }
  if (ring.length < 3) return ring;
  ring = dedupeRing(ring);
  closeRing(ring);
  ring = simplifyRing(ring, a.tol);
  // Re-close: simplification can leave the seam open if it dropped the last
  // point, and an unclosed ring extrudes as a broken tube.
  closeRing(ring);
  return ring.map(([x, z]) => [roundCm(x), roundCm(z)]);
}

/** Winding: outer CCW, holes CW. three.js needs this or faces invert. */
function windBuildings(buildings) {
  for (const b of buildings) {
    b.rings = b.rings.map((r, i) => {
      const copy = r.slice();
      if (i === 0) ensureCCW(copy);
      else if (copy.length > 2 && signedAreaLocal(copy) > 0) copy.reverse();
      return copy;
    });
  }
}

function signedAreaLocal(ring) {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    s += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return s * 0.5;
}

function stats(buildings) {
  const verts = buildings.reduce((n, b) => n + b.rings.reduce((m, r) => m + r.length, 0), 0);
  const holes = buildings.reduce((n, b) => n + Math.max(0, b.rings.length - 1), 0);
  const heights = buildings.map((b) => b.height);
  const bySource = {};
  for (const b of buildings) bySource[b.heightSource] = (bySource[b.heightSource] || 0) + 1;
  return {
    buildings: buildings.length,
    vertices: verts,
    holes,
    avgVertices: buildings.length ? roundCm(verts / buildings.length) : 0,
    tallest: heights.length ? roundCm(Math.max(...heights)) : 0,
    shortest: heights.length ? roundCm(Math.min(...heights)) : 0,
    footprintAreaTotal: roundCm(buildings.reduce((s, b) => s + (b.area || 0), 0)),
    heightSourceCounts: bySource,
  };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const frame = createFrame({ lat: a.originLat, lon: a.originLon });

  console.log(`Fetching buildings in [${a.latMin},${a.lonMin} -> ${a.latMax},${a.lonMax}]`);
  console.log(`  origin  ${a.originLat}, ${a.originLon}`);
  console.log(`  tolerance ${a.tol} m, floor height ${a.floor} m`);

  const { json, host } = await loadRaw(buildQuery(a), a);
  console.log(`  got ${json.elements?.length ?? 0} elements from ${host}`);

  const { buildings, warnings } = convert(json, a, frame);
  windBuildings(buildings);

  const st = stats(buildings);

  const payload = {
    schema: SCHEMA,
    meta: {
      source: 'openstreetmap',
      fetchedAt: new Date().toISOString(),
      host,
      origin: { lat: frame.lat0, lon: frame.lon0 },
      bbox: { latMin: a.latMin, lonMin: a.lonMin, latMax: a.latMax, lonMax: a.lonMax },
      tolerance: a.tol,
      floorHeight: a.floor,
      frame: 'equirectangular about origin, 1 unit = 1 m, +X east, -Z north, Y up',
      warnings,
    },
    buildings,
    stats: st,
  };

  const outPath = resolve(ROOT, a.out);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(payload, null, 1) + '\n');

  console.log(`\nWrote ${a.out}`);
  console.log(`  buildings ${st.buildings}  vertices ${st.vertices}  holes ${st.holes}`);
  console.log(`  avg vertices/building ${st.avgVertices}  tallest ${st.tallest} m`);
  console.log(`  height sources ${JSON.stringify(st.heightSourceCounts)}`);
  if (warnings.length) {
    console.log(`\n${warnings.length} warning(s):`);
    for (const w of warnings.slice(0, 12)) console.log(`  - ${w}`);
    if (warnings.length > 12) console.log(`  ... and ${warnings.length - 12} more`);
  }

  // Non-zero exit if we got nothing usable: the spike should fail loudly.
  if (!buildings.length) {
    console.error('\nNo buildings returned. Widen the bbox or check the Overpass hosts.');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});