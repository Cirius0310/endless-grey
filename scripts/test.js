#!/usr/bin/env node
/**
 * Headless regression suite. Drives the real page in Chrome via puppeteer-core
 * and asserts behaviour through the window.DEBUG API: movement math, camera,
 * collision, UI toggles, persistence, server endpoints and perf plumbing.
 *
 *   npm test            (or: node scripts/test.js)
 *
 * Exits non-zero on any failure. Uses its own server on TEST_PORT (default
 * 8097) so it never collides with a dev server on 8080.
 */
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const shotsDir = join(root, 'shots');
const PORT = Number(process.env.TEST_PORT || 8097);
const BASE = `http://127.0.0.1:${PORT}/`;
const chromePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- server ------------------------------------------------------------------
const server = spawn(process.execPath, [resolve(here, 'serve.js')], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
process.on('exit', () => server.kill());
async function probe() {
  try {
    const res = await fetch(BASE, { method: 'HEAD', signal: AbortSignal.timeout(600) });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}
for (let i = 0; i < 60 && !(await probe()); i++) await sleep(100);
if (!(await probe())) {
  console.error('test server did not start');
  process.exit(1);
}

// --- browser -----------------------------------------------------------------
const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--hide-scrollbars', '--mute-audio'],
});
const page = await browser.newPage();
await page.setViewport({ width: 800, height: 600, deviceScaleFactor: 1 });
const pageErrors = [];
page.on('pageerror', (e) => {
  pageErrors.push(e.message);
  console.error('[pageerror]', e.message);
});

async function ready() {
  await page.waitForFunction('window.DEBUG && window.DEBUG.ready === true', { timeout: 15000 });
}
const ev = (fn, ...args) => page.evaluate(fn, ...args);

// --- harness -------------------------------------------------------------------
const results = [];
async function test(name, fn) {
  try {
    const r = await fn();
    const ok = r === true;
    results.push([ok, name, ok ? '' : JSON.stringify(r)]);
  } catch (e) {
    results.push([false, name, e.message]);
  }
}

await page.goto(BASE + '?ui=0', { waitUntil: 'load' });
await ready();

// ============================ movement ========================================
await test('walk steady speed ~2.5 m/s', async () => {
  await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); });
  await sleep(1200);
  const s = await ev(() => DEBUG.stats());
  await ev(() => { DEBUG.releaseAll(); });
  await sleep(400);
  return Math.abs(s.speed - 2.5) < 0.06 ? true : s.speed;
});

await test('run steady speed ~5.5 m/s', async () => {
  await ev(() => { DEBUG.press('KeyW'); DEBUG.press('ShiftLeft'); });
  await sleep(1400);
  const s = await ev(() => DEBUG.stats());
  await ev(() => { DEBUG.releaseAll(); });
  await sleep(500);
  return Math.abs(s.speed - 5.5) < 0.08 ? true : s.speed;
});

await test('diagonal not faster than walk', async () => {
  await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); DEBUG.press('KeyD'); });
  await sleep(1400);
  const s = await ev(() => DEBUG.stats());
  await ev(() => { DEBUG.releaseAll(); });
  await sleep(400);
  return s.speed <= 2.56 ? true : s.speed;
});

await test('axis directions at yaw 0 (W -z, S +z, D +x, A -x)', async () => {
  const dirs = [['KeyW', 'z', -1], ['KeyS', 'z', 1], ['KeyD', 'x', 1], ['KeyA', 'x', -1]];
  for (const [key, axis, sign] of dirs) {
    await ev(() => { DEBUG.teleport(0, 0); DEBUG.look(0, 0); });
    await ev((k) => DEBUG.press(k), key);
    await sleep(350);
    const p = await ev((a) => DEBUG.stats().position, axis);
    await ev(() => DEBUG.releaseAll());
    await sleep(350);
    if (!(p[axis] * sign > 0.2)) return { key, axis, p };
  }
  return true;
});

await test('movement is yaw-only (pitch -85 still walks)', async () => {
  await ev(() => { DEBUG.teleport(0, 0); DEBUG.look(0, -85); DEBUG.press('KeyW'); });
  await sleep(1000);
  const r = await ev(() => DEBUG.walkFor(0.5));
  await ev(() => { DEBUG.releaseAll(); });
  return r.distance > 1.1 ? true : r;
});

await test('braking stops within 0.6s of release', async () => {
  await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); });
  await sleep(800);
  await ev(() => DEBUG.releaseAll());
  await sleep(600);
  const s = await ev(() => DEBUG.stats());
  return s.speed < 0.05 ? true : s.speed;
});

// ============================ camera ==========================================
await test('mouse right turns right, mouse up looks up', async () => {
  const r = await ev(() => {
    DEBUG.look(0, 0);
    __dev.player.locked = true;
    document.dispatchEvent(new MouseEvent('mousemove', { movementX: 500, movementY: -500 }));
    __dev.player.locked = false;
    const s = DEBUG.stats();
    return { yaw: s.yawDeg, pitch: s.pitchDeg };
  });
  await ev(() => DEBUG.look(0, 0));
  return r.yaw < 0 && r.pitch > 0 ? true : r;
});

await test('pitch clamps at ~89.4 degrees', async () => {
  const r = await ev(() => {
    __dev.player.locked = true;
    document.dispatchEvent(new MouseEvent('mousemove', { movementY: -100000 }));
    const up = DEBUG.stats().pitchDeg;
    document.dispatchEvent(new MouseEvent('mousemove', { movementY: 200000 }));
    const down = DEBUG.stats().pitchDeg;
    __dev.player.locked = false;
    DEBUG.look(0, 0);
    return { up, down };
  });
  return r.up > 89 && r.up < 89.5 && r.down < -89 && r.down > -89.5 ? true : r;
});

await test('sens hotkeys step 1.1x and clamp [0.1, 5]', async () => {
  const r = await ev(() => {
    DEBUG.setSens(1);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'BracketRight' }));
    const up = DEBUG.stats().sensMult;
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'BracketLeft' }));
    const back = DEBUG.stats().sensMult;
    DEBUG.setSens(100);
    const hi = DEBUG.stats().sensMult;
    DEBUG.setSens(0.001);
    const lo = DEBUG.stats().sensMult;
    DEBUG.setSens(1);
    return { up, back, hi, lo };
  });
  return Math.abs(r.up - 1.1) < 0.01 && Math.abs(r.back - 1) < 0.01 && r.hi === 5 && r.lo === 0.1 ? true : r;
});

await test('sprint FOV kick eases 75 -> ~79 -> 75', async () => {
  await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); DEBUG.press('ShiftLeft'); });
  await sleep(1200);
  const running = await ev(() => DEBUG.stats().fov);
  await ev(() => DEBUG.releaseAll());
  await sleep(1600);
  const idle = await ev(() => DEBUG.stats().fov);
  return running > 78 && idle < 75.2 ? true : { running, idle };
});

// ============================ collision =======================================
await test('head-on stop lands on face + radius', async () => {
  await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(0, -8, 4, 2, 3); DEBUG.teleport(0, -3); });
  await ev(() => DEBUG.walkFor(2));
  const z = await ev(() => __dev.player.position.z);
  await ev(() => DEBUG.clearSolids());
  return Math.abs(z - -6.65) < 0.03 ? true : z;
});

await test('diagonal approach slides along the face', async () => {
  await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(0, -8, 4, 2, 3); DEBUG.teleport(-3.5, -5); DEBUG.look(0, 0); DEBUG.press('KeyW'); DEBUG.press('KeyD'); });
  await sleep(1300);
  const p = await ev(() => ({ x: __dev.player.position.x, z: __dev.player.position.z }));
  await ev(() => { DEBUG.releaseAll(); });
  await sleep(400);
  const onFace = Math.abs(p.z - -6.65) < 0.03;
  const slid = p.x > -2;
  return onFace && slid ? true : p;
});

await test('never penetrates a collider (circle invariant)', async () => {
  // start 0.2m inside the circle-inflated corner; resolve() pushes out next frame
  await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(0, -8, 4, 2, 3); DEBUG.teleport(-2.2, -7.2); });
  await sleep(150);
  const pos = await ev(() => ({ x: __dev.player.position.x, z: __dev.player.position.z }));
  await ev(() => DEBUG.clearSolids());
  const qx = Math.min(Math.max(pos.x, -2), 2);
  const qz = Math.min(Math.max(pos.z, -9), -7);
  return Math.hypot(pos.x - qx, pos.z - qz) >= 0.349 ? true : pos;
});

await test('spawning inside a box escapes to nearest face', async () => {
  await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(100, 100, 4, 4, 3); DEBUG.teleport(100, 100); });
  await sleep(150);
  const p = await ev(() => ({ x: __dev.player.position.x, z: __dev.player.position.z }));
  await ev(() => DEBUG.clearSolids());
  return Math.abs(p.x - 97.65) < 0.01 || Math.abs(p.z - 97.65) < 0.01 ? true : p;
});

await test('walk through a corridor gap between two boxes', async () => {
  await ev(() => {
    DEBUG.clearSolids();
    __dev.solids.addBox(-3, 0, 4, 2, 3); // x -5..-1
    __dev.solids.addBox(3, 0, 4, 2, 3);  // x  1..5
    DEBUG.teleport(0, 3); DEBUG.look(0, 0); DEBUG.press('KeyW');
  });
  // Wait for the crossing rather than for a fixed 2 s. The walk covers ~4.8 m
  // in 2 s, which clears the -1.5 line by about 0.1 m — less than one slow
  // batch of frames, and `dt` is clamped, so a loaded machine loses simulated
  // time rather than making up for it. This flaked ~1 run in 3 on both sides of
  // step 10, which is a property of the instrument, not of the corridor. The
  // 2-second distance itself is pinned by the empty-world baseline below, so
  // nothing is given up by not timing this one.
  let z = 99;
  for (let i = 0; i < 20 && z > -1.5; i++) {
    await sleep(300);
    z = await ev(() => __dev.player.position.z);
  }
  await ev(() => DEBUG.releaseAll());
  await sleep(400);
  await ev(() => DEBUG.clearSolids());
  return z < -1.5 ? true : z;
});

await test('empty world baseline walk ~5.0 m per 2 s', async () => {
  await ev(() => { DEBUG.clearSolids(); DEBUG.teleport(0, 0); });
  const r = await ev(() => DEBUG.walkFor(2));
  return r.distance > 4.8 && r.distance < 5.2 ? true : r;
});

// ======================= City: footprints, prisms =============================
// The spike block is real OpenStreetMap data (Midtown Manhattan), fetched
// offline by scripts/fetch-block.js and committed under assets/blocks/. These
// assertions are what stop the data path rotting: if the loader, the projection
// or the prism collider regresses, one of them fails here rather than showing
// up as "the city looks wrong" much later.

await test('block asset loads and reports its cost', async () => {
  const info = await ev(() => DEBUG.loadBlock('assets/blocks/midtown.json'));
  await ev(() => DEBUG.clearBlock());
  if (!info) return 'no info';
  return info.buildings > 100 && info.drawCalls === 1 && info.triangles > 1000 ? true : info;
});

await test('block merges to a single draw call', async () => {
  await ev(() => DEBUG.loadBlock('assets/blocks/midtown.json'));
  // Measure the main pass only: the cascaded sun adds one caster pass per
  // cascade on frames where the shadow map refits (see the moving test below).
  await ev(() => DEBUG.setShadows(false));
  const calls = await ev(() => __dev.renderer.info.render.calls);
  await ev(() => DEBUG.setShadows(true));
  await ev(() => DEBUG.clearBlock());
  // ground + sky + massing, nothing else
  return calls <= 3 ? true : calls;
});

await test('every footprint becomes a collider', async () => {
  await ev(() => DEBUG.loadBlock('assets/blocks/midtown.json'));
  const n = await ev(() => __dev.solids.count);
  await ev(() => DEBUG.clearBlock());
  return n > 100 ? true : n;
});

await test('clearBlock leaves hand-placed boxes alone', async () => {
  // NB: the box must be added in its own evaluate(). A multi-statement arrow
  // body returns undefined, so a loadBlock() inside it is fire-and-forget and
  // the mesh leaks into the scene for every test that runs afterwards.
  await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(0, -8, 4, 2, 3); });
  await ev(() => DEBUG.loadBlock('assets/blocks/midtown.json'));
  const withBlock = await ev(() => __dev.solids.count);
  await ev(() => DEBUG.clearBlock());
  const after = await ev(() => __dev.solids.count);
  await ev(() => DEBUG.clearSolids());
  return withBlock > after && after === 1 ? true : { withBlock, after };
});

await test('L-shaped footprint leaves its notch walkable (an AABB would fill it)', async () => {
  // (15,15) sits inside the bounding box of this L but outside the L itself.
  // A box collider would push the player out; a footprint collider must not.
  const r = await ev(() => {
    DEBUG.clearSolids();
    __dev.solids.addPrism([[0, 0], [20, 0], [20, 10], [10, 10], [10, 20], [0, 20], [0, 0]], 30);
    const p = { x: 15, z: 15 };
    __dev.solids.resolve(p, 0.35);
    const notchClear = Math.hypot(p.x - 15, p.z - 15) < 1e-6;
    DEBUG.clearSolids();
    return { notchClear };
  });
  return r.notchClear ? true : r;
});

await test('diagonal footprint wall stops the player at radius distance', async () => {
  // A wall rotated 45 degrees to the world axes: the case an AABB gets wrong.
  const r = await ev(() => {
    DEBUG.clearSolids();
    const s = Math.SQRT1_2 * 10;
    __dev.solids.addPrism([[0, 0], [s, -s], [s + 6, -s + 6], [6, 6], [0, 0]], 30);
    const p = { x: 4, z: -3.4 }; // just on the outside of the diagonal face
    __dev.solids.resolve(p, 0.35);
    // Distance from the line x + z = 0 must end up >= radius
    const dist = Math.abs(p.x + p.z) / Math.SQRT2;
    DEBUG.clearSolids();
    return { dist };
  });
  return r.dist >= 0.349 ? true : r;
});

await test('escape() walks a spawn inside a footprint out to the street', async () => {
  const r = await ev(() => {
    DEBUG.clearSolids();
    __dev.solids.addPrism([[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]], 30);
    const p = { x: 10, z: 10 }; // dead centre, 10 m from every wall
    const moved = __dev.solids.escape(p, 0.35);
    const outside = p.x < 0 || p.x > 20 || p.z < 0 || p.z > 20;
    DEBUG.clearSolids();
    return { moved, outside, p };
  });
  return r.moved && r.outside ? true : r;
});

await test('escape() is idempotent and leaves outside points alone', async () => {
  const r = await ev(() => {
    DEBUG.clearSolids();
    __dev.solids.addPrism([[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]], 30);
    const p = { x: 10, z: 10 };
    __dev.solids.escape(p, 0.35);
    const first = { ...p };
    __dev.solids.escape(p, 0.35);
    const stable = Math.hypot(p.x - first.x, p.z - first.z) < 1e-9;
    const q = { x: 500, z: 500 };
    const untouched = __dev.solids.escape(q, 0.35) === false && q.x === 500;
    DEBUG.clearSolids();
    return { stable, untouched };
  });
  return r.stable && r.untouched ? true : r;
});

// --- doors and interiors (src/facade.js planDoor + solids.js enterable) -------

await test('planDoor: longest edge, centred, clamped dimensions', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    // 30 x 10 rectangle: the longest edge is 30 m, so the door goes there,
    // centred, 1.9 m wide (the clamp is bestLen - 1.5, not reached here).
    const b = { id: 1, height: 12, area: 300, rings: [[[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]]] };
    const d = F.planDoor(b);
    return {
      edge: d.edge,
      width: d.width,
      t0: d.t0,
      t1: d.t1,
      height: d.height,
      normalPerp: Math.abs(d.normal[0] * (d.b[0] - d.a[0]) + d.normal[1] * (d.b[1] - d.a[1])) < 1e-9,
      unitNormal: Math.abs(Math.hypot(d.normal[0], d.normal[1]) - 1) < 1e-9,
    };
  });
  const ok =
    r.edge === 0 &&
    Math.abs(r.width - 1.9) < 1e-9 &&
    Math.abs(r.t0 - (30 - 1.9) / 2) < 1e-9 &&
    Math.abs(r.t1 - r.t0 - 1.9) < 1e-9 &&
    Math.abs(r.height - 2.6) < 1e-9 && // min(2.6, 12 - 1.1)
    r.normalPerp &&
    r.unitNormal;
  return ok ? true : r;
});

await test('planDoor: refuses buildings too small, too short or too narrow', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    const ring = (w, h) => [[[0, 0], [w, 0], [w, h], [0, h], [0, 0]]];
    return {
      tinyArea: F.planDoor({ id: 1, height: 10, area: 10, rings: ring(4, 4) }) === null,
      shortHeight: F.planDoor({ id: 2, height: 3.5, area: 300, rings: ring(30, 10) }) === null,
      shortEdges: F.planDoor({ id: 3, height: 10, area: 4, rings: ring(2, 2) }) === null,
      valid: F.planDoor({ id: 4, height: 10, area: 300, rings: ring(30, 10) }) !== null,
      noRings: F.planDoor({ id: 5, height: 10, area: 300 }) === null,
    };
  });
  return r.tinyArea && r.shortHeight && r.shortEdges && r.valid && r.noRings ? true : r;
});

await test('planDoor is deterministic and winding-safe', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    // Scalene footprint: one unique longest edge (30 m), so reversing the
    // winding cannot re-pick a different edge on a tie. A rectangle would —
    // it has two equal longest edges and first-wins flips between them.
    const b = { id: 'osm/42', height: 20, area: 400, rings: [[[0, 0], [30, 0], [34, 6], [20, 14], [0, 10], [0, 0]]] };
    const d1 = F.planDoor(b);
    const d2 = F.planDoor(b);
    const same = JSON.stringify(d1) === JSON.stringify(d2);
    // Reversed winding: the fetcher guarantees CCW-positive, but bad data
    // must not move the door. The edge is traversed the other way, so a/b
    // may swap ends — compare the door as a point set, plus the centre. The
    // normal is detected outward either way (that is what the winding check
    // in planDoor is for), so it must come out identical, not flipped.
    const rev = { ...b, rings: [[...b.rings[0]].reverse()] };
    const d3 = F.planDoor(rev);
    const posSame =
      Math.hypot(d3.a[0] - d1.b[0], d3.a[1] - d1.b[1]) < 1e-9 &&
      Math.hypot(d3.b[0] - d1.a[0], d3.b[1] - d1.a[1]) < 1e-9 &&
      Math.hypot(d3.center[0] - d1.center[0], d3.center[1] - d1.center[1]) < 1e-9;
    const normalSame =
      Math.abs(d3.normal[0] - d1.normal[0]) < 1e-9 && Math.abs(d3.normal[1] - d1.normal[1]) < 1e-9;
    return { same, posSame, normalSame };
  });
  return r.same && r.posSame && r.normalSame ? true : r;
});

await test('doorway collider: the opening is passable, the wall beside it is not', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    DEBUG.clearSolids();
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const b = { id: 7, height: 12, area: 300, rings: [ring] };
    const d = F.planDoor(b);
    __dev.solids.addPrism(ring, 12, { enterable: true, door: d });
    // Door centre: the gap must not push the player at all. Since step 6 the
    // doorway carries a header segment above the opening, so passability is
    // span-dependent: a street-level player walks under it (the span used
    // here, matching player.ySpan()); the upper-floor case is covered by the
    // "vertical resolve" test below.
    const cx = (d.a[0] + d.b[0]) / 2;
    const cz = (d.a[1] + d.b[1]) / 2;
    const atDoor = { x: cx, z: cz };
    __dev.solids.resolve(atDoor, 0.35, { yMin: 0.08, yMax: 1.86 });
    const doorClear = Math.hypot(atDoor.x - cx, atDoor.z - cz) < 1e-9;
    // Mid-wall, well away from the door: a point 0.2 m outside must end up
    // pushed out to the collision radius.
    const wx = 25; // along the south wall (y = 0 edge), far from the door
    const wallPt = { x: wx, z: -0.2 };
    __dev.solids.resolve(wallPt, 0.35, { yMin: 0.08, yMax: 1.86 });
    const wallStopped = Math.abs(wallPt.z) >= 0.349;
    DEBUG.clearSolids();
    return { doorClear, wallStopped };
  });
  return r.doorClear && r.wallStopped ? true : r;
});

await test('enterable building: the lobby is standable and escape() leaves it alone', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    DEBUG.clearSolids();
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const b = { id: 8, height: 12, area: 300, rings: [ring] };
    const d = F.planDoor(b);
    __dev.solids.addPrism(ring, 12, { enterable: true, door: d });
    // Deep inside: two-sided resolution must not eject the player.
    const inside = { x: 15, z: 5 };
    __dev.solids.resolve(inside, 0.35);
    const staysInside = Math.hypot(inside.x - 15, inside.z - 5) < 1e-9;
    // escape() is for sealed volumes; a lobby is a room, not a trap.
    const escaped = __dev.solids.escape(inside, 0.35);
    const untouched = !escaped && inside.x === 15 && inside.z === 5;
    DEBUG.clearSolids();
    return { staysInside, untouched };
  });
  return r.staysInside && r.untouched ? true : r;
});

await test('building geometry: facade detail, vertex colours, consistent winding', async () => {
  const r = await ev(async () => {
    const { buildBuildingGeometry } = await import('./src/facade.js');
    const res = await fetch('assets/blocks/midtown.json');
    const asset = await res.json();
    const b = asset.buildings.find((x) => x.rings[0].length >= 5) || asset.buildings[0];
    const g = buildBuildingGeometry(b);
    if (!g) return { built: false };
    const p = g.getAttribute('position').array;
    const n = g.getAttribute('normal').array;
    const c = g.getAttribute('color');
    let finite = c !== undefined;
    if (finite) for (let i = 0; i < c.array.length; i++) if (!Number.isFinite(c.array[i])) { finite = false; break; }
    // Every triangle's geometric normal must agree with its stored normal:
    // the culling contract that keeps facades from vanishing from inside.
    let windingOk = true;
    for (let i = 0; i < p.length && windingOk; i += 9) {
      const e1x = p[i + 3] - p[i], e1y = p[i + 4] - p[i + 1], e1z = p[i + 5] - p[i + 2];
      const e2x = p[i + 6] - p[i], e2y = p[i + 7] - p[i + 1], e2z = p[i + 8] - p[i + 2];
      const dot = (e1y * e2z - e1z * e2y) * n[i] + (e1z * e2x - e1x * e2z) * n[i + 1] + (e1x * e2y - e1y * e2x) * n[i + 2];
      if (dot <= 0) windingOk = false;
    }
    const tris = p.length / 9;
    g.dispose();
    return { built: true, finite, windingOk, tris };
  });
  // A plain prism of a 5-vertex ring is ~12 triangles; the facade version
  // carries windows, storefront, plinth, cornice, parapet and (for enterable
  // buildings) a lobby — hundreds is the floor, not the target.
  return r.built && r.finite && r.windingOk && r.tris > 100 ? true : r;
});

await test('world frame: north is -Z and a degree of latitude is ~111 km', async () => {
  const r = await ev(async () => {
    const m = await import('./src/geo.js');
    const f = m.createFrame({ lat: 40.74844, lon: -73.98566 });
    const [, zNorth] = f.toWorld(41.74844, -73.98566);
    const [xEast] = f.toWorld(40.74844, -72.98566);
    const [lat, lon] = f.toGeo(1000, -1000);
    const [bx, bz] = f.toWorld(lat, lon);
    return {
      northIsMinusZ: zNorth < 0,
      eastIsPlusX: xEast > 0,
      degLat: -zNorth,
      degLon: xEast,
      roundTrip: Math.hypot(bx - 1000, bz + 1000),
    };
  });
  const ok =
    r.northIsMinusZ &&
    r.eastIsPlusX &&
    r.degLat > 110000 && r.degLat < 112000 &&
    r.degLon > 83000 && r.degLon < 86000 &&
    r.roundTrip < 1e-6; // toWorld/toGeo must be exact inverses, not merely close
  return ok ? true : r;
});

await test('height precedence: explicit height beats building:levels', async () => {
  const r = await ev(async () => {
    const m = await import('./src/geo.js');
    return {
      both: m.resolveHeight({ height: '443.2', 'building:levels': '102' }),
      levels: m.resolveHeight({ 'building:levels': '5' }),
      junk: m.resolveHeight({ height: 'yes' }),
      missing: m.resolveHeight({}),
    };
  });
  return r.both === 443.2 && r.levels === 15 && r.junk === 10 && r.missing === 10 ? true : r;
});

// ======================= Chunk streaming ======================================
// src/stream.js loads the city as an index of chunks and keeps only the ones
// near the player resident. These assertions cover the parts that fail silently:
// a residency rule that thrashes, per-chunk colliders that leak on eviction, a
// build queue that outruns the frame budget, and a tileset whose contents stop
// matching the lattice the runtime looks them up by.
//
// The tileset under assets/blocks/midtown-tiles/ is ~4500 real buildings over
// 2.5 km, split into 128 m tiles by scripts/fetch-block.js --tile=128 using the
// same src/chunks.js the runtime reads.

const TILESET = 'assets/blocks/midtown-tiles/index.json';
const BLOCK = 'assets/blocks/midtown.json';

await test('chunk grid: keys, rects and membership are self-consistent', async () => {
  const r = await ev(async () => {
    const m = await import('./src/chunks.js');
    const g = m.createChunkGrid(128);
    const roundTrip = m.parseChunkKey(g.keyAt(-300, 900));
    const rect = g.rectOf(roundTrip.cx, roundTrip.cz);
    // A footprint whose centroid is at (130, 130) belongs to chunk (1,1), not (0,0).
    const one = m.chunkOfBuilding(
      { rings: [[[120, 120], [140, 120], [140, 140], [120, 140], [120, 120]]] },
      g
    );
    return {
      size: g.size,
      origin: g.keyAt(0, 0),
      roundTrip,
      rectSpans: rect.maxX - rect.minX === 128 && rect.maxZ - rect.minZ === 128,
      rectAligned: rect.minX % 128 === 0 && rect.minZ % 128 === 0,
      one,
      // distance to a rect is 0 inside and the gap outside
      inside: m.distanceToRect(5, 5, { minX: -10, maxX: 10, minZ: -10, maxZ: 10 }),
      outside: m.distanceToRect(30, 0, { minX: -10, maxX: 10, minZ: -10, maxZ: 10 }),
    };
  });
  return r.size === 128 &&
    r.origin === '0,0' &&
    r.roundTrip.cx === -3 &&
    r.roundTrip.cz === 7 &&
    r.rectSpans &&
    r.rectAligned &&
    r.one === '1,1' &&
    r.inside === 0 &&
    Math.abs(r.outside - 20) < 1e-9
    ? true
    : r;
});

await test('a building lands in exactly one chunk (no double extrusion)', async () => {
  const r = await ev(async () => {
    const m = await import('./src/chunks.js');
    const g = m.createChunkGrid(128);
    // A footprint straddling the x=0 and z=0 lattice lines: the case that would
    // be drawn into four chunks if membership were "every chunk it overlaps".
    const big = {
      rings: [[[-40, -40], [40, -40], [40, 40], [-40, 40], [-40, -40]]],
      height: 30,
    };
    const assigned = m.assignBuildings([big, big, big], g);
    let owners = 0;
    for (const c of assigned.values()) owners += c.buildings.length;
    return { chunks: assigned.size, owners, keys: [...assigned.keys()] };
  });
  // Three copies of one footprint, all assigned to the same single chunk.
  return r.chunks === 1 && r.owners === 3 ? true : r;
});

await test('tileset index loads and keeps only a fraction resident', async () => {
  const s = await ev((url) => DEBUG.loadCity(url), TILESET);
  await ev(() => DEBUG.clearCity());
  if (!s) return 'no stats';
  // 51 of 320 tiles is the measured resident set at the default 420 m radius;
  // the point of the assertion is that it is a minority, not the exact count.
  const frac = s.chunksBuilt / s.chunksTotal;
  return s.kind === 'tileset' &&
    s.chunksTotal > 200 &&
    s.chunksBuilt > 20 &&
    frac < 0.35 &&
    s.chunksErrored === 0 &&
    s.buildingsResident < s.buildingsTotal * 0.5
    ? true
    : s;
});

await test('streamed geometry is identical to the spike loader', async () => {
  // The two loaders share src/massing.js, so the same asset must produce the
  // same triangle count through either. This is what stops the shared extrusion
  // from drifting into "the streamed city looks slightly different".
  // NB: BLOCK is a node-side const, so it has to be passed in as an argument.
  const spike = await ev((b) => DEBUG.loadBlock(b), BLOCK);
  await ev(() => DEBUG.clearBlock());
  const streamed = await ev(async (url) => {
    await DEBUG.loadCity(url);
    DEBUG.setStreamRadii({ load: 99999, unload: 100000 });
    __dev.stream.flush();
    return __dev.stream.stats();
  }, BLOCK);
  await ev(() => DEBUG.clearCity());
  // Reset the radii: load() reads them at load time, so leaving 99999 behind
  // would make every later test stream the whole city instead of a slice.
  await ev(() => DEBUG.setStreamRadii({ load: 420, unload: 520 }));
  if (!spike || !streamed) return { spike, streamed };
  return spike.triangles === streamed.triangles &&
    spike.buildings === streamed.buildingsResident &&
    streamed.buildingsSkipped === 0
    ? true
    : { spike: spike.triangles, streamed: streamed.triangles };
});

await test('colliders follow residency and do not leak on eviction', async () => {
  const r = await ev(async (url) => {
    // Radii first: load() evaluates residency against whatever is configured,
    // so setting them afterwards would measure a different policy than intended.
    DEBUG.setStreamRadii({ load: 420, unload: 520 });
    await DEBUG.loadCity(url);
    // stats().colliders counts the per-building prisms; the global solids count
    // also carries the step-6 railing boxes, so the prism count is the figure
    // that must track the resident set exactly.
    const a = { solids: __dev.stream.stats().colliders, resident: __dev.stream.stats().buildingsResident };
    // Jump 1.2 km away: a different part of the city, so the old set is evicted
    // and a new one built. Colliders must track the resident set exactly.
    DEBUG.teleport(900, -800);
    for (let i = 0; i < 30; i++) {
      await new Promise((res) => requestAnimationFrame(res));
      __dev.stream.update(__dev.player.position);
    }
    __dev.stream.flush();
    const b = { solids: __dev.stream.stats().colliders, resident: __dev.stream.stats().buildingsResident };
    DEBUG.clearCity();
    return { a, b, cleared: __dev.solids.count, supports: __dev.supports.count };
  }, TILESET);

  // The invariant is not "the same count before and after" — it is that the
  // collider count equals the resident building count, at both ends. A leak
  // from an evicted chunk would show up as solids > resident. The cleared
  // counts must be zero for BOTH registries: prisms, railing boxes and
  // support records all ride the chunk tag.
  return r.a.solids === r.a.resident &&
    r.b.solids === r.b.resident &&
    r.a.resident > 100 &&
    r.b.resident > 100 &&
    r.cleared === 0 &&
    r.supports === 0
    ? true
    : r;
});

await test('clearCity removes every chunk mesh and collider', async () => {
  const r = await ev(async (url) => {
    await DEBUG.loadCity(url);
    const loaded = __dev.stream.stats();
    DEBUG.clearCity();
    const after = __dev.stream.stats();
    return {
      loadedChunks: loaded.chunksBuilt,
      afterChunks: after.chunksBuilt,
      meshes: __dev.stream.group.children.length,
      solids: __dev.solids.count,
      loaded: after.loaded,
    };
  }, TILESET);
  return r.afterChunks === 0 && r.meshes === 0 && r.solids === 0 && r.loaded === false
    ? true
    : r;
});

await test('walk-in: the player crosses a planned doorway into the lobby', async () => {
  // The end-to-end contract of the door feature: geometry and collider are
  // built from one plan (src/facade.js planDoor), so walking at a planned
  // doorway must actually get you inside. Stepped manually at 60 Hz — the
  // same update-then-resolve order the render loop uses — because headless
  // rAF runs at a few fps and the dt clamp would starve the walk.
  const r = await ev(async (url) => {
    const F = await import('./src/facade.js');
    const R = 0.35;
    const pip = (x, z, ring) => {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], zi = ring[i][1], xj = ring[j][0], zj = ring[j][1];
        if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
      }
      return inside;
    };
    const yawTo = (dx, dz) => Math.atan2(-dx, -dz);
    await DEBUG.loadCity(url);
    __dev.stream.flush();
    // The Empire State Building lives in the tileset; fetch the tiles near
    // the origin directly (stream.resident() only exposes summaries).
    const idx = await (await fetch('assets/blocks/midtown-tiles/index.json')).json();
    let esb = null;
    const all = [];
    for (const t of idx.tiles) {
      const b = t.bounds;
      const cx = Math.max(b.minX, Math.min(0, b.maxX));
      const cz = Math.max(b.minZ, Math.min(0, b.maxZ));
      if (Math.hypot(cx, cz) > 400) continue;
      const tile = await (await fetch('assets/blocks/midtown-tiles/' + t.url)).json();
      for (const bb of tile.buildings) {
        all.push(bb);
        if (bb.id === 34633854) esb = bb;
      }
    }
    if (!esb) { DEBUG.clearCity(); return { esb: false }; }
    const d = F.planDoor(esb);
    // Stand 7 m out along the door normal, nudged to the first angle clear of
    // every other footprint (the tileset is denser than midtown.json).
    const clearOf = (x, z) => {
      for (const o of all) {
        if (o === esb) continue;
        for (const ring of o.rings) if (pip(x, z, ring)) return false;
      }
      return true;
    };
    let stand = null;
    for (const r0 of [7, 9, 11]) {
      for (let a = -40; a <= 40; a += 10) {
        const rad = (a * Math.PI) / 180;
        const x = d.center[0] + d.normal[0] * r0 - d.normal[1] * Math.sin(rad) * r0 * 0.5;
        const z = d.center[1] + d.normal[1] * r0 + d.normal[0] * Math.sin(rad) * r0 * 0.5;
        if (clearOf(x, z)) { stand = { x, z }; break; }
      }
      if (stand) break;
    }
    if (!stand) { DEBUG.clearCity(); return { stand: false }; }
    __dev.player.teleport(stand.x, stand.z);
    __dev.player.setLook(yawTo(d.center[0] - stand.x, d.center[1] - stand.z), 0);
    __dev.player.press('KeyW', true);
    for (let i = 0; i < 240; i++) {
      __dev.player.update(1 / 60);
      __dev.solids.resolve(__dev.player.position, R);
    }
    __dev.player.press('KeyW', false);
    const p = __dev.player.position;
    const out = {
      esb: true,
      insideEsb: pip(p.x, p.z, esb.rings[0]),
      distToDoor: Math.hypot(p.x - d.center[0], p.z - d.center[1]),
    };
    DEBUG.clearCity();
    __dev.player.teleport(0, 0);
    return out;
  }, TILESET);
  return r.esb && r.insideEsb && r.distToDoor < 2.5 ? true : r;
});

// === step 6: interior verticality =============================================
// Synthetic world from here on: one 30x10 m footprint, 12 m tall, one door on
// the south face. Everything below is deterministic — planInterior scans the
// door wall in a fixed order and the stair lands at a known offset — so the
// tests can name exact coordinates instead of searching for them.

await test('planInterior: floors, stairwell and a deterministic plan', async () => {
  const r = await ev(async () => {
    const I = await import('./src/interior.js');
    const F = await import('./src/facade.js');
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const b = { id: 9001, height: 12, area: 300, rings: [ring] };
    const d = F.planDoor(b);
    const p = I.planInterior(b, d);
    if (!p) return { plan: false };
    const p2 = I.planInterior(b, F.planDoor(b));
    const t = p.treads;
    return {
      plan: true,
      K: p.K,
      slabs: p.slabYs.join(','),
      cap: +p.capY.toFixed(2),
      treads: t.length / 5,
      railings: p.railings.length,
      near: p.opening.near,
      opening: [p.opening.minX, p.opening.minZ, p.opening.maxX, p.opening.maxZ].map((v) => +v.toFixed(2)),
      landingTop: +t[54].toFixed(3),
      arrivalTop: +t[104].toFixed(3),
      deterministic:
        JSON.stringify(Array.from(p2.treads)) === JSON.stringify(Array.from(t)) &&
        p2.K === p.K &&
        JSON.stringify(p2.railings) === JSON.stringify(p.railings),
    };
  });
  return r.plan &&
    r.K === 2 &&
    r.slabs === '3.4,6.8' &&
    r.cap === 9.82 &&
    r.treads === 42 &&
    r.railings === 8 &&
    r.near === 'minZ' &&
    r.landingTop === 1.73 &&
    r.arrivalTop === 3.4 &&
    r.deterministic
    ? true
    : r;
});

await test('planInterior: refuses what cannot host a stairwell', async () => {
  const r = await ev(async () => {
    const I = await import('./src/interior.js');
    const F = await import('./src/facade.js');
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const short = { id: 1, height: 6, area: 300, rings: [ring] };
    const thin = { id: 2, height: 12, area: 25.6, rings: [[[0, 0], [8, 0], [8, 3.2], [0, 3.2], [0, 0]]] };
    const withHole = {
      id: 3,
      height: 12,
      area: 280,
      rings: [ring, [[10, 3], [20, 3], [20, 7], [10, 7], [10, 3]]],
    };
    return {
      shortNoDoor: I.planInterior(short, null),
      shortHeight: I.planInterior(short, F.planDoor(short)),
      thinFootprint: I.planInterior(thin, F.planDoor(thin)),
      courtyard: I.planInterior(withHole, F.planDoor(withHole)) !== null,
    };
  });
  // A 6 m building keeps the step-5 single-storey lobby; an 8x3.2 m footprint
  // cannot fit the stair rectangle plus margins; a courtyard building still
  // gets a plan — the scan slides the stairwell along the door wall until the
  // rect and its margins clear the hole.
  return r.shortNoDoor === null && r.shortHeight === null && r.thinFootprint === null && r.courtyard
    ? true
    : r;
});

await test('supports: lobby, slabs, treads and the street answer the query', async () => {
  const r = await ev(async () => {
    const I = await import('./src/interior.js');
    const F = await import('./src/facade.js');
    __dev.solids.clear();
    __dev.supports.clear();
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const b = { id: 9002, height: 12, area: 300, rings: [ring] };
    const d = F.planDoor(b);
    const p = I.planInterior(b, d);
    __dev.supports.addBuilding({ tag: 't', ...p.support });
    const t = p.treads;
    const laneAx = (t[0] + t[2]) / 2;
    const treadZ = t[1] + 0.14;
    const q = (x, z, y) => +__dev.supports.query(x, z, y, 0.55).toFixed(3);
    const out = {
      street: q(-5, -5, 0),
      lobby: q(15, 8, 0.1),
      slab1: q(15, 8, 3.4),
      slab2: q(15, 8, 6.8),
      aboveSlab2: q(15, 8, 7.0),
      tread0: q(laneAx, treadZ, 0.5),
      landing: q(15, 4.5, 2.0),
      voidOverLobby: q(15, 3, 3.4),
    };
    __dev.supports.removeByTag('t');
    out.afterRemoval = q(15, 8, 3.4);
    __dev.solids.clear();
    return out;
  });
  return r.street === 0 &&
    r.lobby === 0.06 &&
    r.slab1 === 3.4 &&
    r.slab2 === 6.8 &&
    // Feet at 7.0 (a drop onto slab 2): the highest surface within reach is
    // the 6.8 slab top, not the lobby below it.
    r.aboveSlab2 === 6.8 &&
    r.tread0 === 0.227 &&
    r.landing === 1.73 &&
    r.voidOverLobby === 0.06 &&
    r.afterRemoval === 0
    ? true
    : r;
});

await test('stairs: walk up the first flight and the landing holds you', async () => {
  const r = await ev(async () => {
    const I = await import('./src/interior.js');
    const F = await import('./src/facade.js');
    const P = __dev.player;
    __dev.solids.clear();
    __dev.supports.clear();
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const b = { id: 9003, height: 12, area: 300, rings: [ring] };
    const d = F.planDoor(b);
    const p = I.planInterior(b, d);
    __dev.solids.addPrism(ring, b.height, { tag: 't', enterable: true, door: d });
    __dev.supports.addBuilding({ tag: 't', ...p.support });
    // The railings are colliders like any other: the loaders (stream/block)
    // register them invisible and Y-ranged; the test mirrors that wiring.
    for (const r of p.railings) {
      __dev.solids.addBox(
        (r.minX + r.maxX) / 2,
        (r.minZ + r.maxZ) / 2,
        r.maxX - r.minX,
        r.maxZ - r.minZ,
        0,
        { y0: r.y0, y1: r.y1, invisible: true, tag: 't' }
      );
    }
    const t = p.treads;
    const laneAx = (t[0] + t[2]) / 2;
    const yawTo = (dx, dz) => Math.atan2(-dx, -dz);
    const step = (n) => {
      for (let i = 0; i < n; i++) {
        P.update(1 / 60, __dev.supports);
        __dev.solids.resolve(P.position, 0.35, P.ySpan());
      }
    };
    // Start in the lobby facing the stair, 0.95 m short of the near edge.
    P.teleport(laneAx, 0.2);
    P.setLook(yawTo(0, 1), 0);
    P.press('KeyW', true);
    step(130);
    P.press('KeyW', false);
    P.velocity.set(0, 0, 0);
    const out = {
      groundY: +P.groundY.toFixed(3),
      z: +P.position.z.toFixed(3),
      x: +P.position.x.toFixed(3),
      laneAx: +laneAx.toFixed(3),
    };
    __dev.solids.clear();
    __dev.supports.clear();
    P.teleport(0, 0);
    P.setLook(0, 0);
    return out;
  });
  // The first flight tops out at the landing (1.73 m); the landing's back
  // railing (0.9 m above it) stops the walk at z ~ 4.7. The feet must have
  // ridden the treads all the way up — no teleport, no snap.
  return Math.abs(r.groundY - 1.73) < 0.15 && r.z > 4.3 && r.z < 4.75 && Math.abs(r.x - r.laneAx) < 0.1
    ? true
    : r;
});

await test('stairs: complete the U-turn onto the first slab', async () => {
  const r = await ev(async () => {
    const I = await import('./src/interior.js');
    const F = await import('./src/facade.js');
    const P = __dev.player;
    __dev.solids.clear();
    __dev.supports.clear();
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const b = { id: 9004, height: 12, area: 300, rings: [ring] };
    const d = F.planDoor(b);
    const p = I.planInterior(b, d);
    __dev.solids.addPrism(ring, b.height, { tag: 't', enterable: true, door: d });
    __dev.supports.addBuilding({ tag: 't', ...p.support });
    for (const r of p.railings) {
      __dev.solids.addBox(
        (r.minX + r.maxX) / 2,
        (r.minZ + r.maxZ) / 2,
        r.maxX - r.minX,
        r.maxZ - r.minZ,
        0,
        { y0: r.y0, y1: r.y1, invisible: true, tag: 't' }
      );
    }
    const t = p.treads;
    const laneAx = (t[0] + t[2]) / 2;
    const laneBx = (t[100] + t[102]) / 2;
    const yawTo = (dx, dz) => Math.atan2(-dx, -dz);
    const step = (n) => {
      for (let i = 0; i < n; i++) {
        P.update(1 / 60, __dev.supports);
        __dev.solids.resolve(P.position, 0.35, P.ySpan());
      }
    };
    P.teleport(laneAx, 0.2);
    P.setLook(yawTo(0, 1), 0);
    P.press('KeyW', true);
    step(130); // up flight 1, stopped by the landing railing
    P.press('KeyW', false);
    P.velocity.set(0, 0, 0);
    const atLanding = { groundY: +P.groundY.toFixed(3), z: +P.position.z.toFixed(3) };
    // Cross the landing to the second lane and walk back toward the door wall:
    // flight 2 climbs from the landing to slab 1, whose doorway header is the
    // only thing between the player and the open air above the street.
    P.setLook(yawTo(-1, 0), 0);
    P.press('KeyW', true);
    step(38);
    P.setLook(yawTo(0, -1), 0);
    step(140);
    P.press('KeyW', false);
    P.velocity.set(0, 0, 0);
    const out = {
      atLanding,
      groundY: +P.groundY.toFixed(3),
      z: +P.position.z.toFixed(3),
      x: +P.position.x.toFixed(3),
      laneBx: +laneBx.toFixed(3),
      support: +__dev.supports.query(P.position.x, P.position.z, P.groundY, 0.55).toFixed(3),
    };
    __dev.solids.clear();
    __dev.supports.clear();
    P.teleport(0, 0);
    P.setLook(0, 0);
    return out;
  });
  return r.atLanding.groundY > 1.6 &&
    Math.abs(r.groundY - 3.4) < 0.15 &&
    Math.abs(r.x - r.laneBx) < 0.5 && // still on lane B: the climb proves it
    r.z > 0.2 &&
    r.z < 1.1 &&
    Math.abs(r.support - 3.4) < 0.15
    ? true
    : r;
});

await test('gravity: a jump rises, peaks and lands back on the same floor', async () => {
  const r = await ev(async () => {
    const P = __dev.player;
    const S = __dev.supports;
    __dev.solids.clear();
    S.clear();
    S.addBuilding({
      tag: 'g',
      outer: [[-20, -20], [20, -20], [20, 20], [-20, 20], [-20, -20]],
      lobbyY: 0.06,
    });
    P.teleport(0, 0);
    P.setGround(0.06);
    P.press('Space', true);
    let peak = 0.06;
    let airFrames = 0;
    let maxVy = 0;
    for (let i = 0; i < 180; i++) {
      P.update(1 / 60, S);
      if (P.groundY > peak) peak = P.groundY;
      if (P.vy > maxVy) maxVy = P.vy;
      if (!P.grounded) airFrames++;
    }
    P.press('Space', false);
    P.releaseAll();
    const out = {
      rise: +(peak - 0.06).toFixed(3),
      airSeconds: +(airFrames / 60).toFixed(3),
      launchVy: +maxVy.toFixed(2),
      landed: P.grounded,
      endY: +P.groundY.toFixed(3),
      vy: P.vy,
    };
    P.teleport(0, 0);
    P.setLook(0, 0);
    return out;
  });
  // v^2/2g and 2v/g for v = 4.6, g = 18: 0.589 m and 0.511 s. Asserting both is
  // the point — they are the tuning, and a latched jump key (Space held through
  // the landing bouncing again) or a forgotten gravity shows up here first.
  return Math.abs(r.rise - 0.589) < 0.07 && r.airSeconds > 0.42 && r.airSeconds < 0.62 &&
    Math.abs(r.launchVy - 4.6) < 0.4 && r.landed && r.endY === 0.06 && r.vy === 0 ? true : r;
});

await test('gravity: an edge is a fall, a landing is exact, and a fast one does not tunnel', async () => {
  const r = await ev(async () => {
    const P = __dev.player;
    const S = __dev.supports;
    __dev.solids.clear();
    S.clear();
    // A 10 x 10 deck at 3.4 m over a street-level apron. The apron is the floor
    // of last resort, so the deck's edge is the only thing that can end.
    S.addBuilding({
      tag: 'apron',
      outer: [[-40, -40], [40, -40], [40, 40], [-40, 40], [-40, -40]],
      lobbyY: 0,
    });
    S.addBuilding({
      tag: 'deck',
      outer: [[-5, -5], [5, -5], [5, 5], [-5, 5], [-5, -5]],
      lobbyY: 3.4,
    });

    // Walk off the deck at walking pace.
    P.teleport(0, 0);
    P.setGround(3.4);
    P.setLook(Math.atan2(-1, 0), 0); // +X
    P.press('KeyW', true);
    let leftX = null;
    let minVy = 0;
    for (let i = 0; i < 400; i++) {
      P.update(1 / 60, S);
      if (P.vy < minVy) minVy = P.vy;
      if (!P.grounded && leftX === null) leftX = P.position.x;
      if (leftX !== null && P.grounded) break;
    }
    P.press('KeyW', false);
    const walkOff = {
      leftX: leftX === null ? null : +leftX.toFixed(3),
      landY: +P.groundY.toFixed(3),
      grounded: P.grounded,
      impact: +(-minVy).toFixed(2),
    };

    // Drop from 30 m: far past terminal, so this also pins the clamp and the
    // fact that a 1.4 m worst-case frame still cannot step over the apron.
    P.teleport(20, 20);
    P.setGround(30);
    P.grounded = false;
    let floorVy = 0;
    for (let i = 0; i < 600; i++) {
      P.update(1 / 60, S);
      if (P.vy < floorVy) floorVy = P.vy;
      if (P.grounded && i > 5) break;
    }
    const drop = {
      landY: +P.groundY.toFixed(3),
      grounded: P.grounded,
      terminal: P.cfg.terminalFall,
      reachedTerminal: -floorVy >= P.cfg.terminalFall - 0.01,
    };
    P.releaseAll();
    P.teleport(0, 0);
    P.setLook(0, 0);
    return { walkOff, drop };
  });
  // sqrt(2*18*3.4) = 11.06 m/s off the deck — clearly a fall, where step 6
  // would have eased the same 3.4 m down in half a second without ever being
  // airborne. And the 30 m drop must clamp and still land exactly on 0.
  return Math.abs(r.walkOff.leftX - 5) < 0.15 && r.walkOff.landY === 0 && r.walkOff.grounded &&
    r.walkOff.impact > 9 && r.drop.landY === 0 && r.drop.grounded && r.drop.reachedTerminal
    ? true
    : r;
});

await test('gravity: a descending flight is steps, not a run of falls', async () => {
  const r = await ev(async () => {
    const P = __dev.player;
    const S = __dev.supports;
    __dev.solids.clear();
    S.clear();
    // Ten 0.17 m risers descending along -X, 1 m going each. STEP_DOWN must
    // exceed the riser, or every step of a descent reads as walking off an edge
    // and the player stutter-falls down their own staircase.
    const t = [];
    for (let i = 0; i < 10; i++) t.push(-(i + 1), -1.5, -i, 1.5, (10 - i) * 0.17);
    S.addBuilding({
      tag: 'stair',
      outer: [[-13, -4], [2, -4], [2, 4], [-13, 4], [-13, -4]],
      lobbyY: 0,
      treads: new Float64Array(t),
    });
    P.teleport(-0.5, 0);
    P.setGround(1.7);
    P.setLook(Math.atan2(1, 0), 0); // -X, downhill
    P.press('KeyW', true);
    let fell = 0;
    for (let i = 0; i < 300; i++) {
      P.update(1 / 60, S);
      if (!P.grounded) fell++;
    }
    P.press('KeyW', false);
    const out = { fell, endY: +P.groundY.toFixed(3), grounded: P.grounded, x: +P.position.x.toFixed(2) };
    P.releaseAll();
    P.teleport(0, 0);
    P.setLook(0, 0);
    return out;
  });
  // Never airborne, and down at the bottom: 1.7 m of risers over 10 m of going,
  // walked at 2.5 m/s, is four seconds.
  return r.fell === 0 && r.grounded && r.endY < 0.05 && r.x < -9 ? true : r;
});

await test('vertical resolve: the door header and railings ignore the wrong floor', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    __dev.solids.clear();
    __dev.supports.clear();
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const b = { id: 9005, height: 12, area: 300, rings: [ring] };
    const d = F.planDoor(b);
    __dev.solids.addPrism(ring, b.height, { tag: 't', enterable: true, door: d });
    // A railing on slab 1, in the middle of the floor plate.
    __dev.solids.addBox(15, 6, 2.4, 0.1, 0, { y0: 3.4, y1: 4.3, invisible: true, tag: 't' });
    const doorCx = d.center[0];
    const street = { yMin: 0.08, yMax: 1.86 };
    const upper = { yMin: 3.42, yMax: 5.22 };
    const pos = (x, z) => ({ x, y: 0, z });
    const out = {};
    // Doorway, street level: the header is above the span — nothing to stop at.
    let p = pos(doorCx, 0.2);
    __dev.solids.resolve(p, 0.35, street);
    out.streetAtDoor = +p.z.toFixed(3);
    // Doorway, slab level: the header is wall — pushed back inside (the exit
    // is closed from this floor; the stair is the way down).
    p = pos(doorCx, 0.2);
    __dev.solids.resolve(p, 0.35, upper);
    out.upperAtDoor = +p.z.toFixed(3);
    // Railing: street level passes under it, slab level is stopped by it.
    // The player stands 0.25 m south of the railing's face (inside the push
    // distance) so the response is a clean push to +z, not an inside-box
    // least-penetration escape.
    p = pos(15, 6.3);
    __dev.solids.resolve(p, 0.35, street);
    out.streetAtRail = +p.z.toFixed(3);
    p = pos(15, 6.3);
    __dev.solids.resolve(p, 0.35, upper);
    out.upperAtRail = +p.z.toFixed(3);
    __dev.solids.clear();
    return out;
  });
  return Math.abs(r.streetAtDoor - 0.2) < 0.01 &&
    r.upperAtDoor > 0.34 &&
    Math.abs(r.streetAtRail - 6.3) < 0.01 &&
    r.upperAtRail > 6.34
    ? true
    : r;
});

await test('step 6 geometry: slabs, stair and railings draw with correct winding', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const tall = F.buildBuildingGeometry({ id: 9006, height: 12, area: 300, rings: [ring] });
    const short = F.buildBuildingGeometry({ id: 9006, height: 6, area: 300, rings: [ring] });
    const check = (g) => {
      const p = g.getAttribute('position').array;
      const n = g.getAttribute('normal').array;
      const c = g.getAttribute('color').array;
      let winding = true;
      let finite = true;
      for (let i = 0; i < c.length; i++) if (!Number.isFinite(c[i])) finite = false;
      for (let i = 0; i < p.length; i += 9) {
        const e1x = p[i + 3] - p[i], e1y = p[i + 4] - p[i + 1], e1z = p[i + 5] - p[i + 2];
        const e2x = p[i + 6] - p[i], e2y = p[i + 7] - p[i + 1], e2z = p[i + 8] - p[i + 2];
        const dot = (e1y * e2z - e1z * e2y) * n[i] + (e1z * e2x - e1x * e2z) * n[i + 1] + (e1x * e2y - e1y * e2x) * n[i + 2];
        if (dot <= 0) winding = false;
      }
      return { winding, finite };
    };
    const a = check(tall);
    const bchk = check(short);
    const out = {
      tallTris: tall.getAttribute('position').count / 3,
      shortTris: short.getAttribute('position').count / 3,
      tallWinding: a.winding,
      tallFinite: a.finite,
      shortWinding: bchk.winding,
      shortFinite: bchk.finite,
    };
    tall.dispose();
    short.dispose();
    return out;
  });
  // The interior adds slabs, treads, railings and rims: several hundred
  // triangles per small building, all one merged geometry (one draw call).
  return r.tallWinding && r.tallFinite && r.shortWinding && r.shortFinite && r.tallTris > r.shortTris + 400
    ? true
    : r;
});

// ==================== interior lighting (step 7) ==============================

await test('planLights: fixtures spread over the plate, clear of walls and the shaft', async () => {
  const r = await ev(async () => {
    const I = await import('./src/interior.js');
    const F = await import('./src/facade.js');
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const b = { id: 9101, height: 12, area: 300, rings: [ring] };
    const d = F.planDoor(b);
    const p = I.planInterior(b, d);
    // A constant feed: the storey's orientation is the planner's only draw, so
    // pinning it makes the whole plan reproducible without a PRNG of our own.
    const feed = () => 0.5;
    const lobby = I.planLights([ring], p.opening, 0.06, 3.4 - 0.25, feed);
    const cap = I.planLights([ring], null, 2 * 3.4, p.capY, feed);
    const again = I.planLights([ring], p.opening, 0.06, 3.4 - 0.25, feed);
    const overlaps = (L, rect) =>
      L.x + L.w / 2 > rect.minX && L.x - L.w / 2 < rect.maxX &&
      L.z + L.d / 2 > rect.minZ && L.z - L.d / 2 < rect.maxZ;
    const court = [[[0, 0], [40, 0], [40, 20], [0, 20], [0, 0]],
      [[14, 6], [26, 6], [26, 14], [14, 14], [14, 6]]];
    const courtLights = I.planLights(court, null, 0.06, 3.02, feed);
    return {
      lobby: lobby.length,
      cap: cap.length,
      deterministic: JSON.stringify(again) === JSON.stringify(lobby),
      inside: lobby.every((L) => I.pointInRing(L.x, L.z, ring)),
      offShaft: lobby.every((L) => !overlaps(L, p.opening)),
      offPool: lobby.every((L) => !overlaps({ x: L.x, z: L.z, w: L.poolW, d: L.poolD }, p.opening)),
      courtyard: courtLights.length > 0 && courtLights.every((L) => !I.pointInRing(L.x, L.z, court[1])),
      // A tight room refuses the full keep-out and lands on a lower rung, and a
      // storey with no headroom is not worth lighting at all.
      tight: I.planLights([[[0, 0], [8, 0], [8, 4.5], [0, 4.5], [0, 0]]], null, 0.06, 3.02, feed).length,
      noHeadroom: I.planLights([ring], null, 0.06, 1.2, feed).length,
    };
  });
  return r.lobby >= 8 && r.cap >= 8 && r.deterministic && r.inside && r.offShaft &&
    r.offPool && r.courtyard && r.tight >= 1 && r.noHeadroom === 0 ? true : r;
});

// Step 7's own test checks that a storey has *a* light. That is the wrong
// metric: the AABB lattice that passed it kept only 17.8% of the candidates it
// generated, so a 16,306 m² floor plate got three fixtures (5,435 m² each) and
// a diagonal slab got one. This pins the density instead of the presence.
await test('light density: every storey is lit and none is a cave', async () => {
  const r = await ev(async () => {
    const I = await import('./src/interior.js');
    const F = await import('./src/facade.js');
    const asset = await (await fetch('assets/blocks/midtown.json')).json();
    // The storey's orientation is the planner's only draw, so one constant feed
    // stands in for the per-building PRNG; the property is checked to hold for
    // every orientation, so pinning one cannot mask a hole in another.
    const feed = () => 0.5;
    let storeys = 0;
    let unlit = 0;
    let lights = 0;
    let area = 0;
    let worst = 0;
    for (const b of asset.buildings) {
      const p = I.planInterior(b, F.planDoor(b));
      if (!p) continue;
      for (let k = 0; k <= p.K; k++) {
        const top = k === p.K;
        const L = I.planLights(b.rings, top ? null : p.opening, k === 0 ? 0.06 : k * I.FLOOR_H,
          top ? p.capY : (k + 1) * I.FLOOR_H - 0.25, feed);
        storeys++;
        lights += L.length;
        area += b.area;
        if (!L.length) unlit++;
        else if (b.area / L.length > worst) worst = b.area / L.length;
      }
    }
    // b.area is the true shoelace area of rings[0], not a bounding box.
    // A 40 x 9 m slab rotated 30 deg fills 0.33 of its own box — the shape
    // class that a box lattice lights at one end and leaves dark at the other.
    const co = Math.cos(Math.PI / 6);
    const si = Math.sin(Math.PI / 6);
    const slab = [[-20, -4.5], [20, -4.5], [20, 4.5], [-20, 4.5], [-20, -4.5]]
      .map(([x, z]) => [x * co - z * si, x * si + z * co]);
    const lit = I.planLights([slab], null, 0.06, 3.15, feed);
    const along = lit.map((L) => L.x * co + L.z * si);
    return {
      storeys,
      unlit,
      lights,
      m2PerFixture: Math.round(area / lights),
      worst,
      slabFixtures: lit.length,
      // Projected on the slab's long axis, which is 40 m end to end.
      slabSpread: Math.round(Math.max(...along) - Math.min(...along)),
    };
  });
  // 400 m2 is the old worst case's neighbourhood rounded down; the fix brought
  // it to 245. 20 m is half the slab, which is what "lit along its length"
  // means — the box lattice's fixtures all fell in the middle third.
  return r.storeys > 500 && r.unlit === 0 && r.worst <= 400 && r.m2PerFixture <= 80 &&
    r.slabFixtures >= 3 && r.slabSpread >= 20 ? true : r;
});

await test('step 7 geometry: the emissive channel rides every building, only fixtures emit', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    const I = await import('./src/interior.js');
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const tall = F.buildBuildingGeometry({ id: 9102, height: 12, area: 300, rings: [ring] });
    // Under DOOR_MIN_HEIGHT there is no door, so no interior and no fixtures.
    const sealed = F.buildBuildingGeometry({ id: 9103, height: 3, area: 300, rings: [ring] });
    const scan = (g) => {
      const e = g.getAttribute('emis');
      const n = g.getAttribute('normal').array;
      const p = g.getAttribute('position').array;
      let emissive = 0;
      let max = 0;
      let panels = 0;
      let winding = true;
      for (let i = 0; i < e.count; i++) {
        const v = e.getX(i);
        if (v > 0) emissive++;
        if (v > max) max = v;
        if (Math.round(v * 1000) / 1000 === 1) panels++;
      }
      for (let i = 0; i < p.length; i += 9) {
        const e1x = p[i + 3] - p[i], e1y = p[i + 4] - p[i + 1], e1z = p[i + 5] - p[i + 2];
        const e2x = p[i + 6] - p[i], e2y = p[i + 7] - p[i + 1], e2z = p[i + 8] - p[i + 2];
        const dot = (e1y * e2z - e1z * e2y) * n[i] + (e1z * e2x - e1x * e2z) * n[i + 1] + (e1x * e2y - e1y * e2x) * n[i + 2];
        if (dot <= 0) winding = false;
      }
      return {
        attrs: Object.keys(g.attributes).sort().join(','),
        perVertex: e.count === g.getAttribute('position').count,
        itemSize: e.itemSize,
        emissive,
        max,
        // The fixture face is still a quad — 6 vertices apiece. The pool stopped
        // being one in step 8, so the emissive total is no longer a multiple of
        // 6 and this is the count that still has to be.
        panels,
        // Rounded: the buffer is Float32, so 0.34 lands on 0.34000000357...
        levels: [...new Set(Array.from({ length: e.count }, (_, i) => e.getX(i))
          .filter((v) => v > 0)
          .map((v) => Math.round(v * 1000) / 1000))].sort((a, b) => a - b),
        winding,
      };
    };
    const a = scan(tall);
    const s = scan(sealed);
    tall.dispose();
    sealed.dispose();
    return { tall: a, sealed: s, PANEL: I.EMIS_PANEL, POOL: I.EMIS_POOL };
  });
  return r.tall.attrs === 'color,emis,normal,position' &&
    r.tall.perVertex && r.tall.itemSize === 1 && r.tall.emissive > 0 &&
    r.tall.panels > 0 && r.tall.panels % 6 === 0 && r.tall.winding &&
    r.tall.max === r.PANEL &&
    r.tall.levels.length === 2 && r.tall.levels[0] === r.POOL && r.tall.levels[1] === r.PANEL &&
    r.sealed.emissive === 0 && r.sealed.winding ? true : r;
});

await test('step 8 geometry: every pool is a fan whose rim vanishes into its floor', async () => {
  const r = await ev(async () => {
    const F = await import('./src/facade.js');
    const I = await import('./src/interior.js');
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const g = F.buildBuildingGeometry({ id: 9108, height: 12, area: 300, rings: [ring] });
    const p = g.getAttribute('position').array;
    const nr = g.getAttribute('normal').array;
    const c = g.getAttribute('color').array;
    const e = g.getAttribute('emis').array;
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const P = r3(I.EMIS_POOL);

    // Winding and area across the whole buffer: a fan that repeated a rim point
    // would collapse a triangle to zero, and a rim written out of order would
    // flip half of them.
    let badWinding = 0;
    let degenerate = 0;
    for (let i = 0; i < p.length; i += 9) {
      const ax = p[i + 3] - p[i], ay = p[i + 4] - p[i + 1], az = p[i + 5] - p[i + 2];
      const bx = p[i + 6] - p[i], by = p[i + 7] - p[i + 1], bz = p[i + 8] - p[i + 2];
      const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
      if (cx * nr[i] + cy * nr[i + 1] + cz * nr[i + 2] <= 0) badWinding++;
      if (Math.hypot(cx, cy, cz) < 1e-9) degenerate++;
    }

    // A fan is unmistakable in the buffer: 24 emissive values laid down as
    // (peak, 0, 0) eight times. Nothing else in the city produces that run, so
    // finding it is a structural fact rather than a guess.
    let fans = 0;
    let rimBad = 0;
    const rimColors = new Set();
    for (let j = 0; j + 24 <= e.length; j += 3) {
      let ok = true;
      for (let k = 0; k < 24; k += 3) {
        if (r3(e[j + k]) !== P || r3(e[j + k + 1]) !== 0 || r3(e[j + k + 2]) !== 0) { ok = false; break; }
      }
      if (!ok) continue;
      fans++;
      rimColors.add(`${c[3 * (j + 1)]},${c[3 * (j + 1) + 1]}`);
      j += 21;
    }

    // The rim has to land on the floor's own color, or "vanishes into it" is a
    // claim about emission only and the pool still ends on a visible seam. Read
    // the floor's color out of the geometry rather than out of a constant, so
    // the two cannot drift apart without this test noticing. Every storey has
    // its own floor: the lobby tint below, the slab tint on each upper level.
    const floorYs = [I.FLOOR_Y, I.FLOOR_H, 2 * I.FLOOR_H];
    const floorColors = new Set();
    for (let i = 0; i < p.length; i += 3) {
      if (!floorYs.some((y) => Math.abs(p[i + 1] - y) < 1e-6)) continue;
      if (nr[i + 1] < 0.9 || r3(e[i / 3]) !== 0) continue;
      floorColors.add(`${c[i]},${c[i + 1]}`);
    }
    const rimOnFloor = [...rimColors].every((k) => floorColors.has(k));

    const panels = e.reduce((a, v) => a + (r3(v) === r3(I.EMIS_PANEL) ? 1 : 0), 0) / 6;
    g.dispose();
    return { badWinding, degenerate, fans, panels, rimBad, rimOnFloor, rimColors: rimColors.size };
  });
  // Two rim colors, not one: the lobby's pools ramp into the lobby tint and the
  // upper storeys' into the slab tint. A single color would mean the ramp had
  // been pinned to one floor and every upper pool ended on a seam.
  return r.badWinding === 0 && r.degenerate === 0 && r.fans > 0 &&
    r.fans === r.panels && r.rimOnFloor && r.rimColors === 2 ? true : r;
});

await test('step 7 merge: the chunk buffer keeps the channel and stays one draw call', async () => {
  const r = await ev(async () => {
    const M = await import('./src/massing.js');
    const F = await import('./src/facade.js');
    const ring = [[0, 0], [30, 0], [30, 10], [0, 10], [0, 0]];
    const material = M.createMassingMaterial();
    const built = M.buildChunkMesh(
      [
        { id: 9105, height: 12, area: 300, rings: [ring] },
        { id: 9106, height: 20, area: 300, rings: [ring] },
      ],
      material
    );
    const g = built.mesh.geometry;
    const merged = g.getAttribute('emis');
    let emissive = 0;
    for (let i = 0; i < merged.count; i++) if (merged.getX(i) > 0) emissive++;
    const out = {
      skipped: built.skipped,
      attrs: Object.keys(g.attributes).sort().join(','),
      meshes: 1,
      perVertex: merged.count === g.getAttribute('position').count,
      emissive,
    };
    built.mesh.geometry.dispose();
    return out;
  });
  return r.skipped === 0 && r.attrs === 'color,emis,normal,position' && r.perVertex && r.emissive > 0
    ? true
    : r;
});

await test('interior light: the fixtures light the room, and 0 puts it out', async () => {
  const r = await ev(async () => {
    const THREE = await import('three');
    const F = await import('./src/facade.js');
    const M = await import('./src/massing.js');
    // A scene of its own: one synthetic room, hemisphere fill and nothing else,
    // so the only difference between the two renders is the emissive channel.
    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight(0xbdbdbd, 0x8f8f8f, 1.0));
    const ring = [[-15, -5], [15, -5], [15, 5], [-15, 5], [-15, -5]];
    scene.add(
      new THREE.Mesh(
        F.buildBuildingGeometry({ id: 9107, height: 12, area: 300, rings: [ring] }),
        M.createMassingMaterial()
      )
    );
    const cam = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
    cam.position.set(-13, 1.7, 0);
    cam.lookAt(15, 2.8, 0); // down the long axis, tipped up at the ceiling
    const rt = new THREE.WebGLRenderTarget(64, 64);
    const lum = (level) => {
      M.setEmisLevel(level);
      __dev.renderer.setRenderTarget(rt);
      __dev.renderer.render(scene, cam);
      const buf = new Uint8Array(64 * 64 * 4);
      __dev.renderer.readRenderTargetPixels(rt, 0, 0, 64, 64, buf);
      __dev.renderer.setRenderTarget(null);
      let s = 0;
      for (let i = 0; i < buf.length; i += 4) s += buf[i] + buf[i + 1] + buf[i + 2];
      return +(s / (64 * 64 * 3)).toFixed(2);
    };
    const off = lum(0);
    const on = lum(1);
    const clamped = [M.setEmisLevel(-3), M.setEmisLevel(99)];
    const viaApi = [DEBUG.setInteriorLight(0), DEBUG.stats().interiorLight, DEBUG.setInteriorLight(1)];
    rt.dispose();
    return { off, on, clamped, viaApi };
  });
  return r.on > r.off * 1.05 && r.clamped[0] === 0 && r.clamped[1] === 4 &&
    r.viaApi[0] === 0 && r.viaApi[1] === 0 && r.viaApi[2] === 1 ? true : r;
});

await test('hysteresis: a chunk survives past the load radius', async () => {
  // load 420 / unload 520. Walk steadily outward from the chunk containing the
  // origin and record how far it stays resident. With a band, it survives past
  // 420 up to ~520; with unload == load it would be dropped the instant it
  // crossed 420, and pacing across the line would thrash the resident set.
  const r = await ev(async (url) => {
    await DEBUG.loadCity(url);
    const KEY = '0,0';
    const trace = [];
    for (let x = 0; x <= 700; x += 20) {
      DEBUG.teleport(x, 64);
      await new Promise((res) => requestAnimationFrame(res));
      __dev.stream.update(__dev.player.position);
      const c = __dev.stream.resident().find((k) => k.key === KEY);
      trace.push({ x, present: !!c, distance: c ? c.distance : null });
    }
    const s = __dev.stream.stats();
    DEBUG.clearCity();
    const present = trace.filter((t) => t.present);
    return {
      load: s.loadRadius,
      unload: s.unloadRadius,
      everPresent: trace.some((t) => t.present),
      maxSurvived: present.length ? Math.max(...present.map((t) => t.distance)) : 0,
      // The last step at which it was still resident.
      lastPresentX: present.length ? present[present.length - 1].x : 0,
    };
  }, TILESET);

  // The band is only real if the chunk outlives the load radius by a wide margin.
  return r.everPresent && r.maxSurvived > r.load + 40 ? true : r;
});

await test('build budget is honoured: no single frame does all the work', async () => {
  const r = await ev(async (url) => {
    DEBUG.setStreamBudget(1); // 1 ms/frame: forces the queue across frames
    await DEBUG.loadCity(url);
    const s = __dev.stream.stats();
    DEBUG.setStreamBudget(6);
    DEBUG.clearCity();
    return s;
  }, TILESET);
  // A 1 ms budget cannot build 50 chunks in one frame, so the first load must
  // have spent more than that in aggregate while still finishing.
  return r.chunksBuilt > 20 && r.totalBuildMs > 1 ? true : r;
});

await test('grid size re-chunks a monolithic asset but refuses a tileset', async () => {
  const r = await ev(async (block, tiles) => {
    await DEBUG.loadCity(block);
    const a = __dev.stream.stats();
    DEBUG.setStreamGridSize(64);
    const b = __dev.stream.stats();
    let threw = false;
    DEBUG.clearCity();
    await DEBUG.loadCity(tiles);
    try {
      DEBUG.setStreamGridSize(64);
    } catch {
      threw = true;
    }
    const s = __dev.stream.stats();
    DEBUG.clearCity();
    return { a: a.chunksTotal, b: b.chunksTotal, threw, gridSize: s.gridSize };
  }, BLOCK, TILESET);
  // Halving the chunk edge multiplies the chunk count, but not by exactly four:
  // a 128 m chunk becomes four 64 m cells and only the ones holding a building
  // exist. So the bound is "more than double, at most quadruple".
  return r.a > 0 && r.b > r.a * 2 && r.b <= r.a * 4 && r.threw ? true : r;
});

await test('console: chunk and city command group', async () => {
  // Driven by real keystrokes, like the other console tests: this exercises the
  // command table and argument parsing, not just the handlers.
  await ev(() => DEBUG.openConsole());
  await page.keyboard.type(`city ${TILESET}`);
  await page.keyboard.press('Enter');
  // The city command is async AND budgeted: tiles fetch, then chunks build a
  // few milliseconds per frame, so wall-clock time depends on machine speed —
  // a fixed sleep races the build (step 6's interiors made builds heavier and
  // exposed it). Wait for the command's own completion line instead.
  await page.waitForFunction(
    () => / resident, \d+\/\d+ buildings/.test(document.getElementById('console-out')?.textContent || ''),
    { timeout: 20000 }
  );
  await sleep(100);
  const loaded = await ev(() => DEBUG.streamStats());

  await page.keyboard.type('chunk list');
  await page.keyboard.press('Enter');
  await sleep(150);

  await page.keyboard.type('chunk unload 700');
  await page.keyboard.press('Enter');
  await sleep(150);
  const radii = await ev(() => {
    const s = DEBUG.streamStats();
    return { load: s.loadRadius, unload: s.unloadRadius };
  });

  await page.keyboard.type('chunk budget 4');
  await page.keyboard.press('Enter');
  await sleep(150);
  const budget = await ev(() => DEBUG.streamStats().buildBudgetMs);

  await page.keyboard.type('chunk grid 64');
  await page.keyboard.press('Enter');
  await sleep(150);
  const gridMsg = await ev(() => {
    // A tileset refuses a new grid size, so the console must have said so.
    return document.getElementById('console-out')?.textContent || '';
  });

  await ev(() => {
    DEBUG.closeConsole();
    DEBUG.clearCity();
  });

  return loaded.chunksBuilt > 20 &&
    radii.unload === 700 &&
    budget === 4 &&
    /grid size is fixed|fixed by the asset/.test(gridMsg)
    ? true
    : { loaded: loaded.chunksBuilt, radii, budget, gridMsg: gridMsg.slice(-200) };
});

await test('missing tile file is reported, not fatal', async () => {
  const r = await ev(async () => {
    DEBUG.setStreamRadii({ load: 420, unload: 520 });
    // Residency is evaluated at the *player*, not the world origin, and earlier
    // tests leave the player somewhere else entirely. Move home first or the
    // tile filter below picks tiles the player cannot see.
    DEBUG.teleport(0, 0);
    // A tileset whose tiles 404: the rest must still load and the error must
    // surface in stats rather than throwing out of the frame loop. Only tiles
    // near the player are ever fetched, so point the *resident* ones at a file
    // that does not exist — renaming the whole index would prove nothing.
    const idx = await (await fetch('assets/blocks/midtown-tiles/index.json')).json();
    const near = idx.tiles.filter((t) => {
      const b = t.bounds;
      const dx = Math.max(b.minX, 0, -b.maxX);
      const dz = Math.max(b.minZ, 0, -b.maxZ);
      return Math.hypot(dx, dz) <= 420;
    });
    for (const t of near) t.url = 'tile_missing.json';
    idx.tiles = near;
    const blob = new Blob([JSON.stringify(idx)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const s = await DEBUG.loadCity(url);
    URL.revokeObjectURL(url);
    DEBUG.clearCity();
    return {
      expected: near.length,
      built: s.chunksBuilt,
      errored: s.chunksErrored,
      idle: s.chunksIdle,
      fetching: s.chunksFetching,
      ready: s.chunksReady,
      total: s.chunksTotal,
    };
  });
  // Every wanted tile failed, none built, and the failure is visible in stats.
  return r.expected > 20 && r.errored === r.expected && r.built === 0 ? true : r;
});

// ============================ UI / toggles ====================================
await test('F3 toggles the HUD', async () => {
  const r = await ev(() => {
    const hud = document.getElementById('hud');
    const before = hud.hidden;
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F3' }));
    const on = hud.hidden;
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'F3' }));
    return { before, on, after: hud.hidden };
  });
  return r.before === true && r.on === false && r.after === true ? true : r;
});

await test('G toggles the grid', async () => {
  const r = await ev(() => {
    const a = DEBUG.stats().grid;
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyG' }));
    const b = DEBUG.stats().grid;
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyG' }));
    const c = DEBUG.stats().grid;
    return { a, b, c };
  });
  return r.a === false && r.b === true && r.c === false ? true : r;
});

await test('footstep counter advances only while moving', async () => {
  await ev(() => DEBUG.teleport(0, 0));
  const before = await ev(() => DEBUG.stats().steps);
  await ev(() => DEBUG.walkFor(1));
  const during = await ev(() => DEBUG.stats().steps);
  await sleep(900);
  const after = await ev(() => DEBUG.stats().steps);
  return during > before && after === during ? true : { before, during, after };
});

await test('draw calls stay minimal (<=2 plain, <=3 boxed, <=6 while moving)', async () => {
  const plain = await ev(() => DEBUG.stats().drawCalls);
  const boxed = await ev(async () => {
    __dev.solids.addBox(0, -8, 4, 2, 3);
    await new Promise((r) => setTimeout(r, 300)); // let the shadow map settle
    const d = DEBUG.stats().drawCalls;
    return d;
  });
  // while walking the shadow map refits every frame: the box casts once per
  // cascade (3), on top of the three main-pass draws
  const moving = await ev(async () => {
    DEBUG.teleport(0, 20); // open ground, so the shadow map actually updates
    DEBUG.press('KeyW');
    await new Promise((r) => setTimeout(r, 700));
    const d = DEBUG.stats().drawCalls;
    DEBUG.releaseAll();
    await new Promise((r) => setTimeout(r, 300));
    DEBUG.clearSolids();
    return d;
  });
  return plain <= 2 && boxed <= 3 && moving <= 6 ? true : { plain, boxed, moving };
});

// ============================ lighting / shadows ==============================
await test('shadow rig: sun casts, ground receives/casts, box casts but does not receive', async () => {
  const r = await ev(() => {
    DEBUG.clearSolids();
    const c = __dev.solids.addBox(0, -8, 4, 2, 3);
    const ground = __dev.world.ground;
    // find the box mesh in the scene
    let boxMesh = null;
    __dev.scene.traverse((o) => { if (o.isMesh && o.geometry?.type === 'BoxGeometry') boxMesh = o; });
    return {
      sunCasts: __dev.lighting.sun.castShadow,
      groundReceives: ground.receiveShadow,
      boxCasts: boxMesh?.castShadow === true,
      // solids cast but must not receive: a caster's lit face is coplanar with
      // its own shadow-map texels, and PCF's rotated Vogel disk turns that
      // self-comparison into a woven dither (see solids.js).
      boxReceives: boxMesh?.receiveShadow === true,
      hemi: __dev.lighting.hemi.isHemisphereLight === true,
      autoUpdate: __dev.renderer.shadowMap.autoUpdate,
    };
  });
  await ev(() => DEBUG.clearSolids());
  return r.sunCasts && r.groundReceives && r.boxCasts && r.boxReceives === false && r.hemi && r.autoUpdate === false ? true : r;
});

await test('sun is a 3-cascade SunLight with a 3-wide atlas and bias 0', async () => {
  const r = await ev(() => {
    const sun = __dev.lighting.sun;
    const sh = sun.shadow;
    return {
      isSun: sun.isSunLight === true,
      cascades: sh.getViewportCount(),
      mapWH: sh.map ? [sh.map.width, sh.map.height] : null,
      mapSize: sh.mapSize.x,
      bias: sh.bias,
      normalBias: sh.normalBias,
      extents: [0, 1, 2].map((i) => sh.cascadeExtent(i)),
      farSplit: sh._cascadeData[2].y,
    };
  });
  return r.isSun && r.cascades === 3 &&
    r.mapWH && r.mapWH[0] === 3 * r.mapSize && r.mapWH[1] === r.mapSize &&
    r.bias === 0 && r.normalBias === 0 &&
    r.extents[0] < r.extents[1] && r.extents[1] < r.extents[2] &&
    r.farSplit === 450 ? true : r;
});

await test('DEBUG.setShadows toggles sun.castShadow and stats', async () => {
  const on = await ev(() => { DEBUG.setShadows(false); return { stat: DEBUG.stats().shadows, cast: __dev.lighting.sun.castShadow }; });
  const off = await ev(() => { DEBUG.setShadows(true); return { stat: DEBUG.stats().shadows, cast: __dev.lighting.sun.castShadow }; });
  return on.stat === false && on.cast === false && off.stat === true && off.cast === true ? true : { on, off };
});

await test('shadow map size changes (clamped 256..4096)', async () => {
  const r = await ev(() => {
    DEBUG.setShadowMap(1024);
    const a = DEBUG.stats().shadowMap;
    DEBUG.setShadowMap(99999);
    const b = DEBUG.stats().shadowMap;
    DEBUG.setShadowMap(10);
    const c = DEBUG.stats().shadowMap;
    DEBUG.setShadowMap(2048);
    return { a, b, c };
  });
  return r.a === 1024 && r.b === 4096 && r.c === 256 ? true : r;
});

await test('sun direction is settable and read back', async () => {
  const r = await ev(() => {
    DEBUG.setSun(90, 30);
    const s = DEBUG.stats().sun;
    DEBUG.setSun(-35, 55);
    return s;
  });
  return r.azimuth === 90 && r.elevation === 30 ? true : r;
});

await test('console: light command group', async () => {
  await ev(() => DEBUG.openConsole());
  await page.keyboard.type('light shadows off');
  await page.keyboard.press('Enter');
  const off = await ev(() => DEBUG.stats().shadows);
  await page.keyboard.type('light shadows on');
  await page.keyboard.press('Enter');
  const on = await ev(() => DEBUG.stats().shadows);
  await page.keyboard.type('light map 1024');
  await page.keyboard.press('Enter');
  const map = await ev(() => DEBUG.stats().shadowMap);
  await page.keyboard.type('light sun 90 30');
  await page.keyboard.press('Enter');
  const sun = await ev(() => DEBUG.stats().sun);
  await page.keyboard.type('light panels 0');
  await page.keyboard.press('Enter');
  const panels0 = await ev(() => DEBUG.stats().interiorLight);
  await page.keyboard.type('light panels 2');
  await page.keyboard.press('Enter');
  const panels2 = await ev(() => DEBUG.stats().interiorLight);
  await ev(() => {
    DEBUG.closeConsole();
    DEBUG.setShadowMap(2048);
    DEBUG.setSun(-35, 55);
    DEBUG.setInteriorLight(1);
  });
  return off === false && on === true && map === 1024 && sun.azimuth === 90 &&
    sun.elevation === 30 && panels0 === 0 && panels2 === 2 ? true : { off, on, map, sun, panels0, panels2 };
});

await test('headless frame rate above 30 fps', async () => {
  const fps = await ev(() => DEBUG.stats().fps);
  return fps > 30 ? true : fps;
});

await test('window resize keeps rendering at correct size', async () => {
  await page.setViewport({ width: 1024, height: 768, deviceScaleFactor: 1 });
  await sleep(400);
  const r = await ev(() => ({
    w: __dev.renderer.domElement.width,
    h: __dev.renderer.domElement.height,
    aspect: +__dev.camera.aspect.toFixed(3),
    fps: DEBUG.stats().fps,
  }));
  await page.setViewport({ width: 800, height: 600, deviceScaleFactor: 1 });
  await sleep(300);
  return r.w === 1024 && r.h === 768 && Math.abs(r.aspect - 1024 / 768) < 0.01 && r.fps > 30 ? true : r;
});

await test('soak: 20s continuous walking stays stable and quiet', async () => {
  const before = await ev(() => ({
    steps: DEBUG.stats().steps,
    heap: performance.memory ? performance.memory.usedJSHeapSize : 0,
  }));
  await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); });
  await sleep(20000);
  const r = await ev(() => ({
    steps: DEBUG.stats().steps,
    fps: DEBUG.stats().fps,
    heap: performance.memory ? performance.memory.usedJSHeapSize : 0,
    z: __dev.player.position.z,
  }));
  await ev(() => DEBUG.releaseAll());
  await sleep(400);
  const grewMb = (r.heap - before.heap) / 1048576;
  const moved = Math.abs(r.z) > 30; // ~2.5 m/s * 20s = ~50m
  return r.fps > 30 && r.steps - before.steps > 25 && moved && grewMb < 50
    ? true
    : { ...r, grewMb: +grewMb.toFixed(1) };
});

// ============================ persistence =====================================
await test('sens + mute persist across reload', async () => {
  await ev(() => { DEBUG.setSens(1.5); DEBUG.setMuted(true); });
  await page.reload({ waitUntil: 'load' });
  await ready();
  const s = await ev(() => DEBUG.stats());
  await ev(() => { DEBUG.setSens(1); DEBUG.setMuted(false); });
  return s.sensMult === 1.5 && s.muted === true ? true : s;
});

await test('query params pos/yaw/pitch/bob/grid apply on load', async () => {
  await page.goto(BASE + '?pos=10,20&yaw=90&pitch=-30&bob=0&grid=1', { waitUntil: 'load' });
  await ready();
  const s = await ev(() => DEBUG.stats());
  return s.position.x === 10 && s.position.z === 20 && s.yawDeg === 90 && s.pitchDeg === -30 && s.headBob === false && s.grid === true ? true : s;
});

await test('?ui=0 hides panel and crosshair', async () => {
  await page.goto(BASE + '?ui=0', { waitUntil: 'load' });
  await ready();
  const hidden = await ev(() => ({
    panel: document.getElementById('panel').hidden,
    cross: document.getElementById('crosshair').hidden,
  }));
  await page.goto(BASE, { waitUntil: 'load' });
  await ready();
  const shown = await ev(() => ({
    panel: document.getElementById('panel').hidden,
    cross: document.getElementById('crosshair').hidden,
  }));
  return hidden.panel === true && hidden.cross === true && shown.panel === false && shown.cross === false ? true : { hidden, shown };
});

// ============================ server endpoints ================================
await test('static server: ok, js, 404, no traversal', async () => {
  const ok = await fetch(BASE);
  const js = await fetch(BASE + 'src/main.js');
  const missing = await fetch(BASE + 'nope.js');
  const trav = await fetch(BASE + '..%2F..%2Fetc%2Fpasswd');
  const travBody = await trav.text();
  return ok.status === 200 && js.status === 200 && missing.status === 404 && trav.status !== 200 && !travBody.includes('root:')
    ? true
    : { ok: ok.status, js: js.status, missing: missing.status, trav: trav.status };
});

await test('screenshot button writes png + debug log', async () => {
  const saved = await ev(() => DEBUG.screenshot());
  const [png, log] = saved;
  const pngPath = join(root, png);
  const logPath = join(root, log);
  const logText = await readFile(logPath, 'utf8');
  const isPng = (await readFile(pngPath)).subarray(1, 4).toString() === 'PNG';
  await rm(pngPath); await rm(logPath);
  return saved.length === 2 && isPng && logText.includes('# debug log') && logText.includes('stats') ? true : saved;
});

await test('perf recorder writes a summary with frames', async () => {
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

// ============================ menu =============================================
await test('menu shows on load, hides on Start', async () => {
  await page.goto(BASE, { waitUntil: 'load' });
  await ready();
  const r = await ev(() => ({
    visible: DEBUG.stats && !document.getElementById('menu').hidden,
    title: document.getElementById('menu-title').textContent,
  }));
  await ev(() => document.getElementById('menu-start').click());
  await sleep(200);
  const after = await ev(() => document.getElementById('menu').hidden);
  return r.visible && r.title === 'ENDLESS GREY' && after === true ? true : r;
});

await test('settings pane opens, controls apply and persist', async () => {
  await page.goto(BASE, { waitUntil: 'load' });
  await ready();
  await ev(() => document.getElementById('menu-settings').click());
  const pane = await ev(() => {
    const disp = (id) => getComputedStyle(document.getElementById(id)).display;
    return {
      main: disp('menu-main'),
      pane: disp('menu-pane'),
    };
  });
  // drag the sensitivity slider + toggle sound off through real input events
  const applied = await ev(() => {
    const sens = document.getElementById('set-sens');
    sens.value = '2';
    sens.dispatchEvent(new Event('input', { bubbles: true }));
    const sound = document.getElementById('set-sound');
    sound.checked = false;
    sound.dispatchEvent(new Event('change', { bubbles: true }));
    return { sens: DEBUG.stats().sensMult, muted: DEBUG.stats().muted, label: document.getElementById('set-sens-val').textContent };
  });
  await page.reload({ waitUntil: 'load' });
  await ready();
  const persisted = await ev(() => DEBUG.stats());
  await ev(() => { DEBUG.setSens(1); DEBUG.setMuted(false); });
  return pane.main === 'none' && pane.pane !== 'none' && applied.sens === 2 && applied.muted === true &&
    persisted.sensMult === 2 && persisted.muted === true ? true : { pane, applied, persisted };
});

await test('settings shadows + sun controls apply and persist', async () => {
  await page.goto(BASE, { waitUntil: 'load' });
  await ready();
  await ev(() => document.getElementById('menu-settings').click());
  const applied = await ev(() => {
    const sh = document.getElementById('set-shadows');
    sh.checked = false;
    sh.dispatchEvent(new Event('change', { bubbles: true }));
    const sun = document.getElementById('set-sun');
    sun.value = '20';
    sun.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      shadows: DEBUG.stats().shadows,
      sunEl: DEBUG.stats().sun.elevation,
      label: document.getElementById('set-sun-val').textContent,
    };
  });
  await page.reload({ waitUntil: 'load' });
  await ready();
  const persisted = await ev(() => DEBUG.stats());
  await ev(() => { DEBUG.setShadows(true); DEBUG.setSun(-35, 55); });
  return applied.shadows === false && applied.sunEl === 20 && applied.label === '20°' &&
    persisted.shadows === false && persisted.sun.elevation === 20 ? true : { applied, persisted };
});

await test('losing pointer lock reveals the cursor but keeps the menu down', async () => {
  await page.goto(BASE, { waitUntil: 'load' });
  await ready();
  await ev(() => {
    window.__relocks = 0;
    __dev.player.requestLock = () => { window.__relocks++; };
    document.getElementById('menu-start').click();
  });
  await sleep(100);
  const hidden = await ev(() => document.getElementById('menu').hidden);
  // simulate the browser dropping pointer lock (Esc / pause): cursor back,
  // but the menu must not pop over the panel's shot/rec buttons
  await ev(() => __dev.player.onLockChange(false));
  const shown = await ev(() => !document.getElementById('menu').hidden);
  return hidden === true && shown === false ? true : { hidden, shown };
});

await test('esc opens the menu only when the cursor is visible', async () => {
  await page.goto(BASE, { waitUntil: 'load' });
  await ready();
  await ev(() => {
    window.__relocks = 0;
    __dev.player.requestLock = () => { window.__relocks++; };
    document.getElementById('menu-start').click();
  });
  await sleep(50);
  // cursor visible (not locked): esc opens the menu
  await page.keyboard.press('Escape');
  const menuUp = await ev(() => !document.getElementById('menu').hidden);
  // hide the menu again via Start (requestLock is stubbed above)
  await ev(() => document.getElementById('menu-start').click());
  await sleep(50);
  // cursor hidden (pointer locked): esc reveals the cursor, never the menu
  await ev(() => { __dev.player.locked = true; });
  await page.keyboard.press('Escape');
  const stillDown = await ev(() => document.getElementById('menu').hidden);
  // the lock actually dropping changes nothing either
  await ev(() => __dev.player.onLockChange(false));
  const stillDown2 = await ev(() => document.getElementById('menu').hidden);
  return menuUp && stillDown && stillDown2 ? true : { menuUp, stillDown, stillDown2 };
});

await test('?ui=0 skips the menu entirely (harness path)', async () => {
  await page.goto(BASE + '?ui=0', { waitUntil: 'load' });
  await ready();
  const hidden = await ev(() => document.getElementById('menu').hidden);
  return hidden === true ? true : hidden;
});

// ============================ console ==========================================
await test('console: backquote opens; typing never moves player or fires hotkeys', async () => {
  await page.goto(BASE + '?ui=0', { waitUntil: 'load' });
  await ready();
  await ev(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Backquote' })));
  const open = await ev(() => ({
    shown: !document.getElementById('console').hidden,
    focused: document.activeElement === document.getElementById('console-in'),
  }));
  await page.keyboard.type('wg'); // 'w' must not walk, 'g' must not toggle grid
  await page.keyboard.press('Enter');
  const r = await ev(() => ({
    speed: DEBUG.stats().speed,
    grid: DEBUG.stats().grid,
    err: document.getElementById('console-out').textContent.includes('unknown command'),
  }));
  await ev(() => DEBUG.closeConsole());
  return open.shown && open.focused && r.speed === 0 && r.grid === false && r.err ? true : { open, r };
});

await test('console: box and clear commands', async () => {
  await ev(() => DEBUG.openConsole());
  await page.keyboard.type('box 0 -8 4 2 3');
  await page.keyboard.press('Enter');
  const one = await ev(() => DEBUG.stats().solids);
  await page.keyboard.type('clear');
  await page.keyboard.press('Enter');
  const zero = await ev(() => DEBUG.stats().solids);
  const printed = await ev(() => document.getElementById('console-out').textContent.includes('box x:0 z:-8'));
  await ev(() => DEBUG.closeConsole());
  return one === 1 && zero === 0 && printed ? true : { one, zero, printed };
});

await test('console: help, js, history, escape', async () => {
  await ev(() => DEBUG.openConsole());
  await page.keyboard.type('help');
  await page.keyboard.press('Enter');
  const help = await ev(() => document.getElementById('console-out').textContent.includes('box [x] [z] [w] [d] [h]'));
  await page.keyboard.type('js 6*7');
  await page.keyboard.press('Enter');
  const jsr = await ev(() => document.getElementById('console-out').textContent.includes('42'));
  await page.keyboard.press('ArrowUp');
  const hist = await ev(() => document.getElementById('console-in').value);
  await page.keyboard.press('Escape');
  const closed = await ev(() => document.getElementById('console').hidden);
  return help && jsr && hist === 'js 6*7' && closed === true ? true : { help, jsr, hist, closed };
});

await test('console: esc closes it without re-locking or opening the menu', async () => {
  await page.goto(BASE, { waitUntil: 'load' });
  await ready();
  await ev(() => {
    window.__relocks = 0;
    __dev.player.requestLock = () => { window.__relocks++; };
    document.getElementById('menu-start').click(); // menu down, "locked"
  });
  await sleep(50);
  await ev(() => {
    window.__relocks = 0;
    __dev.player.locked = true; // console "opened from a locked state"
    DEBUG.openConsole();
  });
  await page.keyboard.press('Escape');
  const r = await ev(() => ({
    consoleHidden: document.getElementById('console').hidden,
    menuHidden: document.getElementById('menu').hidden,
    relocks: window.__relocks,
  }));
  return r.consoleHidden && r.menuHidden && r.relocks === 0 ? true : r;
});

await test('console: tp and pos commands', async () => {
  await ev(() => DEBUG.openConsole());
  await page.keyboard.type('tp 12 -34 90');
  await page.keyboard.press('Enter');
  await page.keyboard.type('pos');
  await page.keyboard.press('Enter');
  const r = await ev(() => ({
    pos: DEBUG.stats().position,
    yaw: DEBUG.stats().yawDeg,
    out: document.getElementById('console-out').textContent,
  }));
  await ev(() => { DEBUG.closeConsole(); DEBUG.teleport(0, 0); });
  return r.pos.x === 12 && r.pos.z === -34 && r.yaw === 90 && r.out.includes('x 12') ? true : r;
});

await test('console: panel button opens it; Start closes it and enters world', async () => {
  await page.goto(BASE, { waitUntil: 'load' });
  await ready();
  await ev(() => document.getElementById('btn-console').click());
  const opened = await ev(() => ({
    console: !document.getElementById('console').hidden,
    menu: !document.getElementById('menu').hidden,
  }));
  await ev(() => document.getElementById('menu-start').click());
  const after = await ev(() => ({
    console: document.getElementById('console').hidden,
    menu: document.getElementById('menu').hidden,
  }));
  return opened.console && opened.menu && after.console && after.menu ? true : { opened, after };
});

// ============================ wrap up =========================================
await test('no uncaught page errors during the whole suite', async () =>
  pageErrors.length === 0 ? true : pageErrors.slice(0, 5));

await ev(() => {
  DEBUG.setSens(1); DEBUG.setMuted(false); DEBUG.setHeadBob(true);
  DEBUG.setGrid(false); DEBUG.setHud(false); DEBUG.clearSolids();
  DEBUG.setShadows(true); DEBUG.setSun(-35, 55); DEBUG.setShadowMap(2048);
  DEBUG.teleport(0, 0); DEBUG.releaseAll();
});

const pass = results.filter(([ok]) => ok).length;
const fail = results.length - pass;
for (const [ok, name, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -> ${detail}` : ''}`);
}
console.log(`\n${pass}/${results.length} passed${fail ? `, ${fail} FAILED` : ''}`);

await browser.close();
server.kill();
process.exit(fail ? 1 : 0);