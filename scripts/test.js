#!/usr/bin/env node
/**
 * Headless regression suite. Drives the real page in Chrome via puppeteer-core
 * and asserts behaviour through the window.DEBUG API: movement math, camera,
 * collision, city data, streaming, interiors, lighting, UI, persistence,
 * server endpoints and the console.
 *
 * The tests live in scripts/test/, one module per area. Run the whole suite, or
 * only the part you just touched:
 *
 *   npm test                       everything
 *   npm test -- collision          every test in the collision group
 *   npm test -- planDoor gravity   anything matching any of several filters
 *   npm test -- --list             what exists, and what the filters match
 *
 * Filters are case-insensitive substrings of a group name or a test name. Each
 * group starts from a fresh page with default settings (see harness.reset), so
 * a filtered run sees exactly what a full run would — no test depends on the
 * one before it having run.
 *
 * Exits non-zero on any failure. Uses its own server on TEST_PORT (default
 * 8097) so it never collides with a dev server on 8080.
 */
import { collect, matches, open } from './test/harness.js';
import movement from './test/movement.js';
import camera from './test/camera.js';
import collision from './test/collision.js';
import city from './test/city.js';
import stream from './test/stream.js';
import interior from './test/interior.js';
import interiorLight from './test/interior-light.js';
import props from './test/props.js';
import shadows from './test/shadows.js';
import raytrace from './test/raytrace.js';
import ui from './test/ui.js';
import persistence from './test/persistence.js';
import server from './test/server.js';
import menu from './test/menu.js';
import devConsole from './test/console.js';

// Run order. Groups are independent, so this is presentation, not dependency —
// it just keeps the reading order the same as the one the suite has always had.
const GROUPS = [
  movement,
  camera,
  collision,
  city,
  stream,
  interior,
  interiorLight,
  props,
  shadows,
  raytrace,
  ui,
  persistence,
  server,
  menu,
  devConsole,
];

const USAGE = `usage: npm test -- [filters] [options]

  filters   case-insensitive substrings of a group or test name (OR'd)
  -l, --list    list the tests instead of running them
  -h, --help    this text

groups: ${GROUPS.map((g) => g.group).join(', ')}

examples:
  npm test -- collision
  npm test -- planDoor
  npm test -- stream interior
`;

const argv = process.argv.slice(2);
const filters = [];
let list = false;
for (const a of argv) {
  if (a === '-l' || a === '--list') list = true;
  else if (a === '-h' || a === '--help') {
    console.log(USAGE);
    process.exit(0);
  } else if (a.startsWith('-')) {
    console.error(`unknown option: ${a}\n\n${USAGE}`);
    process.exit(2);
  } else filters.push(a);
}

if (list) {
  const tests = collect(GROUPS).filter((t) => matches(t, filters));
  let group = null;
  for (const t of tests) {
    if (t.group !== group) {
      group = t.group;
      console.log(`\n${group}`);
    }
    console.log(`  ${t.name}`);
  }
  console.log(`\n${tests.length} test${tests.length === 1 ? '' : 's'}`);
  process.exit(tests.length ? 0 : 1);
}

const ctx = await open(GROUPS);
const selected = ctx.tests.filter((t) => matches(t, filters));
if (!selected.length) {
  console.error(`no test matches ${filters.map((f) => `"${f}"`).join(' or ')}`);
  console.error(`\ngroups: ${GROUPS.map((g) => g.group).join(', ')}`);
  console.error('try: npm test -- --list');
  await ctx.close();
  process.exit(1);
}

const started = Date.now();
const results = [];
let group = null;
for (const t of selected) {
  if (t.group !== group) {
    group = t.group;
    await ctx.reset(); // a known page per group, so groups run in any selection
    console.log(`\n${group}`);
  }
  const t0 = Date.now();
  let ok = false;
  let detail = '';
  try {
    const r = await t.fn();
    ok = r === true;
    if (!ok) detail = JSON.stringify(r);
  } catch (e) {
    detail = e.message;
  }
  const ms = ((Date.now() - t0) / 1000).toFixed(1);
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${t.name}  (${ms}s)${detail ? `  -> ${detail}` : ''}`);
}

// The one assertion that is not anyone's test: anything the page threw on the
// way here. Cheap, and it catches the failures that would otherwise show up as
// an unrelated assertion going quiet.
const pageOk = ctx.pageErrors.length === 0;
results.push(pageOk);
console.log(
  `${pageOk ? 'PASS' : 'FAIL'}  no uncaught page errors${pageOk ? '' : `  -> ${ctx.pageErrors.slice(0, 5).join(' | ')}`}`
);

const pass = results.filter(Boolean).length;
const fail = results.length - pass;
const secs = ((Date.now() - started) / 1000).toFixed(0);
console.log(`\n${pass}/${results.length} passed${fail ? `, ${fail} FAILED` : ''}  (${secs}s)`);

await ctx.close();
process.exit(fail ? 1 : 0);