#!/usr/bin/env node
/**
 * Measure GLB bounds straight off the binary, without a browser.
 *
 * WHY: scripts/fetch-assets.js records that none of the packs is metric, and
 * that no single scale constant makes a prop physically right — but "by eye"
 * is not a number, and the loader needs one per model family. This reads the
 * POSITION accessor min/max out of each GLB's JSON chunk (the same numbers a
 * THREE.Box3 would report for an untransformed node, which none of these files
 * have) and prints them in file units, so a real-world height can be divided
 * into the file's height to get the factor.
 *
 * USAGE
 *   node scripts/measure-props.js [name-substring...]
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const MODELS = join(ROOT, 'assets', 'models');

async function glbs(dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await glbs(p, out);
    else if (e.name.endsWith('.glb')) out.push(p);
  }
  return out;
}

function parseGLB(buf) {
  const jsonLen = buf.readUInt32LE(12);
  return JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
}

/** Bounds over every primitive's POSITION accessor, in file units. */
function bounds(json) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let tris = 0;
  for (const mesh of json.meshes || []) {
    for (const prim of mesh.primitives || []) {
      const acc = json.accessors[prim.attributes.POSITION];
      if (!acc) continue;
      for (let i = 0; i < 3; i++) {
        if (acc.min[i] < min[i]) min[i] = acc.min[i];
        if (acc.max[i] > max[i]) max[i] = acc.max[i];
      }
      const count = prim.indices !== undefined ? json.accessors[prim.indices].count : acc.count;
      tris += count / 3;
    }
  }
  return { min, max, tris };
}

const filters = process.argv.slice(2).map((s) => s.toLowerCase());
const files = (await glbs(MODELS)).filter(
  (f) => !filters.length || filters.some((s) => f.toLowerCase().includes(s)),
);

const rows = [];
for (const f of files.sort()) {
  const { min, max, tris } = bounds(parseGLB(await readFile(f)));
  const size = max.map((v, i) => v - min[i]);
  rows.push({
    file: f.slice(MODELS.length + 1),
    size,
    // Sit on the ground and centre on the origin: what placement needs.
    y0: min[1],
    tris,
  });
}

rows.sort((a, b) => a.size[1] - b.size[1]);
console.log('file'.padEnd(52), 'W x H x D (file units)'.padEnd(26), 'yMin'.padEnd(8), 'tris');
for (const r of rows) {
  console.log(
    r.file.padEnd(52),
    r.size.map((v) => v.toFixed(3).padStart(7)).join(''),
    r.y0.toFixed(3).padStart(8),
    String(Math.round(r.tris)).padStart(7),
  );
}
console.log(`\n${rows.length} files`);