import * as THREE from 'three';
import { signedArea } from './geo.js';
import {
  FLOOR_H,
  SLAB_T,
  TREADS,
  FLOOR_Y,
  CEIL_Y,
  planInterior,
  planLights,
  stairPoint,
  EMIS_PANEL,
  EMIS_POOL,
} from './interior.js';

/**
 * Facades and entrances: turning footprint data into buildings you can walk
 * into.
 *
 * WHAT THIS STEP ADDED
 * src/massing.js used to extrude every footprint into a plain prism: flat
 * walls, a roof, no openings. That was the right shape for measuring cost,
 * but "a city whose buildings you can enter" needs two things a prism
 * cannot give:
 *
 *   1. DETAIL — a facade reads as a building because of its rhythm: bays,
 *      window rows, a heavier base, a cornice and a parapet. All of it is
 *      generated here from the footprint alone plus a per-building hash, so
 *      the asset format does not change and every building in the city gets
 *      a facade without one extra byte of data.
 *
 *   2. AN OPENING — a door. planDoor() picks one exterior wall edge per
 *      building and cuts a walkable gap in it. solids.js turns the same plan
 *      into a collider with that gap (and, for enterable buildings, courtyard
 *      walls), so geometry and collision can never disagree about where the
 *      door is: one plan, two consumers, one source of truth.
 *
 * DETERMINISM IS A CONTRACT
 * Every random choice — facade hue, window jitter, furniture — comes from a
 * hash of the building's OSM id (mulberry32). The same building always gets
 * the same facade: across reloads, across chunk evict/rebuild cycles, across
 * machines. A facade that re-rolled on every rebuild would shimmer across the
 * city and make "the streamed city differs from the spike" impossible to
 * debug.
 *
 * WHY VERTEX COLORS, NOT A TEXTURE ATLAS
 * The project's look is flat grey massing; what a facade needs is per-surface
 * tint — glass darker than stone, base darker than crown — not per-pixel
 * detail. Vertex colors ride the existing single-material, single-draw-call
 * pipeline for free: no texture fetches, no atlas bookkeeping, no second
 * material to keep in sync with the sun cascades.
 *
 * WHAT A BUILDING IS MADE OF (one BufferGeometry, position/normal/color)
 *   walls        per-edge bands, darker at the street, lighter at the crown
 *   storefront   ground-floor glass bays, some left as piers
 *   windows      a per-bay grid above the storefront; occasional sky
 *                reflections; clipped around the door opening
 *   plinth       a darker base band grounding the building to the street
 *   cornice      a light band under the parapet (buildings over 6.5 m)
 *   parapet      the upstand above the roof line — every ring, holes included
 *   roof         the footprint triangulated at height H (courtyards open)
 *   floor/ceiling  enterable buildings only: a lobby slab and a ceiling at
 *                3.02 m, so walking in shows a room, not a void
 *   floors       enterable buildings only (step 6): upper slabs stacking
 *                every 3.4 m, minus the stairwell hole, with rim bands at
 *                every cut edge and a cap ceiling sealing the top floor
 *   stair        the U-turn flight pair per floor pair — treads, landing,
 *                railings — drawn from the same plan arrays the support
 *                registry and the collider rig read (src/interior.js)
 *   door frame   jambs and a soffit lining the reveal
 *   bulkhead     a rooftop box on some tall buildings (skyline interest)
 *   furniture    a few boxes in large lobbies (indoor scale reference)
 *
 * THE WALL-NORMAL CONVENTION (used by planDoor and by solids.js alike)
 * The fetcher stores outer rings CCW-positive and hole rings CW-negative in
 * the (x, z) plane (see scripts/fetch-block.js). For a ring with that
 * winding, "right of travel" — (dz, -dx) along an edge — points away from
 * the building material: outward on the outer ring, into the courtyard on a
 * hole. A ring with unexpected winding is detected via signedArea and
 * flipped, so bad data degrades gracefully instead of inverting facades.
 */

// --- door planning constants -------------------------------------------------

/** Below this height there is no headroom for a door + header. */
export const DOOR_MIN_HEIGHT = 4.0;
/** Tiny footprints (shed-sized) are not entered. */
export const DOOR_MIN_AREA = 24;
/** The door plus jambs needs an edge at least this long. */
export const DOOR_MIN_EDGE = 3.4;
const DOOR_W = 1.9;
const DOOR_HEADER = 1.1; // wall kept above the opening
const DOOR_MIN_H = 2.05; // nothing shorter is a door

// --- facade detail constants -------------------------------------------------

const BAND_TARGET = 4.0; // wall band height target (vertical shade gradient)
const BAND_MIN = 2;
const BAND_MAX = 8;
const BAY_W = 3.6; // window bay target width
const COLS_MAX = 22;
const WIN_W = 1.55;
const WIN_H = 1.65;
const WIN_SILL0 = 3.3; // first window sill above the storefront
const WIN_STEP = 3.05; // floor-to-floor rhythm
const WIN_ROWS_MAX = 28; // supertalls stop windows far below the crown
const STORE_TOP_MAX = 2.95;
const PLINTH_H = 0.42;
const CORNICE_H = 0.5;
const CORNICE_MIN_H = 6.5;
const PARAPET_H = 0.55;
// Detail quads sit slightly proud of the wall plane. 5 cm clears depth-buffer
// precision at street distances and reads as relief without any z-fighting.
const DETAIL_OFF = 0.05;
const CORNICE_OFF = 0.07;

const REVEAL = 0.34; // door frame depth into the wall

// Step 6 moved the interior constants (FLOOR_Y, CEIL_Y, FLOOR_H, SLAB_T,
// TREADS, …) and the interior planner (planInterior) into src/interior.js,
// imported above: one plan, many consumers — the geometry below, the collider
// rig and the support registry all read the same arrays.

// --- deterministic randomness ------------------------------------------------

function hash32(s) {
  // FNV-1a. Cheap, stable across runs and machines (unlike Math.random or
  // object-iteration-order-dependent seeds).
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- door planning -----------------------------------------------------------

/**
 * Plan the door for one building, or null when it should stay sealed.
 *
 * The plan is the contract between the facade geometry (this file) and the
 * collider (src/solids.js): both read `edge`, `a`, `b`, `t0`, `t1` and the
 * `normal`, so the opening in the wall and the gap in the collision are the
 * same rectangle by construction.
 *
 * Choice: the longest exterior edge that fits a door, centred on it. The
 * longest edge is the most "street-facing" face a footprint offers without
 * any street data, and it is deterministic — no randomness, no ties broken
 * by iteration order beyond first-longest-wins.
 *
 * @returns {null | {edge:number, a:number[], b:number[], t0:number, t1:number,
 *   width:number, height:number, normal:number[], center:number[]}}
 */
export function planDoor(b) {
  const rings = b && b.rings;
  if (!rings || !rings.length) return null;
  const outer = rings[0];
  if (!Array.isArray(outer) || outer.length < 4) return null;

  const H = Number.isFinite(b.height) && b.height > 0 ? b.height : 10;
  if (H < DOOR_MIN_HEIGHT) return null;
  if (Number.isFinite(b.area) && b.area < DOOR_MIN_AREA) return null;

  const doorH = Math.min(2.6, H - DOOR_HEADER);
  if (doorH < DOOR_MIN_H) return null;

  let best = -1;
  let bestLen = 0;
  for (let i = 0; i < outer.length - 1; i++) {
    const p0 = outer[i];
    const p1 = outer[i + 1];
    if (!isPt(p0) || !isPt(p1)) continue;
    const L = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    if (L > bestLen + 1e-9) {
      bestLen = L;
      best = i;
    }
  }
  if (best < 0 || bestLen < DOOR_MIN_EDGE) return null;

  const p0 = outer[best];
  const p1 = outer[best + 1];
  const ux = (p1[0] - p0[0]) / bestLen;
  const uz = (p1[1] - p0[1]) / bestLen;
  const doorW = Math.min(DOOR_W, bestLen - 1.5);
  const t0 = (bestLen - doorW) / 2;
  const t1 = t0 + doorW;

  // Outward normal, same convention as the wall builder (see header).
  const area = signedArea(outer);
  const good = Number.isFinite(area) && area > 0;
  const s = good ? 1 : -1;

  return {
    edge: best,
    a: [p0[0] + ux * t0, p0[1] + uz * t0],
    b: [p0[0] + ux * t1, p0[1] + uz * t1],
    t0,
    t1,
    width: doorW,
    height: doorH,
    normal: [s * uz, -s * ux],
    center: [p0[0] + ux * (t0 + t1) * 0.5, p0[1] + uz * (t0 + t1) * 0.5],
  };
}

// --- small geometry helpers --------------------------------------------------

function isPt(p) {
  return Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

/** Even-odd point-in-ring test; rings are [x, z] pairs. */
function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Normalise a ring for ShapeGeometry: drop invalid/duplicate points, ensure
 * closure, and force the requested winding (positive area = CCW in the
 * fetcher's convention). Returns null when too few points remain.
 */
function normRing(ring, wantPositive) {
  if (!Array.isArray(ring)) return null;
  const pts = [];
  for (const p of ring) {
    if (!isPt(p)) continue;
    const last = pts[pts.length - 1];
    if (last && last[0] === p[0] && last[1] === p[1]) continue;
    pts.push([p[0], p[1]]);
  }
  if (pts.length > 1) {
    const f = pts[0];
    const l = pts[pts.length - 1];
    if (f[0] !== l[0] || f[1] !== l[1]) pts.push([f[0], f[1]]);
  }
  if (pts.length < 4) return null; // need >= 3 distinct points + closure
  const area = signedArea(pts);
  if (!Number.isFinite(area) || Math.abs(area) < 1e-6) return null;
  if (wantPositive ? area < 0 : area > 0) pts.reverse();
  return pts;
}

function createBuf() {
  const pos = [];
  const nrm = [];
  const col = [];
  // One float per vertex: how much light this surface emits itself (step 7).
  // Everything except the interior fixtures leaves it at 0, but the channel is
  // always emitted, because merge.js refuses geometries whose attribute sets
  // disagree and a chunk is only as mergeable as its plainest building.
  const emis = [];
  return {
    /**
     * One quad as two triangles, flat normal and flat color.
     *
     * Winding-agnostic on purpose: the triangle order (a,b,c)+(a,c,d) is only
     * front-facing when the vertices happen to run counter-clockwise as seen
     * from the normal, and this builder has a dozen call sites (walls, boxes,
     * door frames) whose edges run in both directions. Rather than audit each
     * one, the geometric normal of the first triangle is checked here and the
     * order reversed when it disagrees with the intended normal. One cross
     * product per quad at build time buys immunity to the whole class of
     * "the city renders as nothing but backface culling" bugs.
     */
    quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, nx, ny, nz, r, g, bl, e = 0) {
      const e1x = bx - ax;
      const e1y = by - ay;
      const e1z = bz - az;
      const e2x = cx - ax;
      const e2y = cy - ay;
      const e2z = cz - az;
      const flip =
        (e1y * e2z - e1z * e2y) * nx + (e1z * e2x - e1x * e2z) * ny + (e1x * e2y - e1y * e2x) * nz < 0;
      if (!flip) {
        pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, ax, ay, az, cx, cy, cz, dx, dy, dz);
      } else {
        pos.push(ax, ay, az, cx, cy, cz, bx, by, bz, ax, ay, az, dx, dy, dz, cx, cy, cz);
      }
      for (let i = 0; i < 6; i++) nrm.push(nx, ny, nz);
      for (let i = 0; i < 6; i++) col.push(r, g, bl);
      for (let i = 0; i < 6; i++) emis.push(e);
    },
    /**
     * A triangle fan: one centre vertex, a ring of rim vertices in order, and a
     * color and emissive level that ramp from the centre out to the rim.
     *
     * This is what makes a pool of light soft (step 8). `emis` is per-vertex and
     * the shader interpolates it, so a fan whose rim sits at 0 fades to nothing
     * instead of ending on the hard edge a flat quad gives. Ramping the color to
     * the *same* value as the surface underneath does the other half: the rim is
     * not merely dim there, it is indistinguishable from the floor.
     *
     * Winding is settled the same way `quad` settles it — one cross product on
     * the first triangle against the intended normal. That is sound here because
     * the rim is a convex ring written in order, so every triangle of the fan
     * shares one orientation; a rim that crossed over itself would need per
     * triangle checks, and nothing in this file builds one.
     *
     * @param {number[][]} rim  rim vertices in order, [x, y, z] each
     * @param {number[]} c0     centre color
     * @param {number[]} c1     rim color
     */
    fan(cx, cy, cz, rim, nx, ny, nz, c0, e0, c1, e1) {
      const a = rim[0];
      const b = rim[1];
      const e1x = a[0] - cx;
      const e1y = a[1] - cy;
      const e1z = a[2] - cz;
      const e2x = b[0] - cx;
      const e2y = b[1] - cy;
      const e2z = b[2] - cz;
      const flip =
        (e1y * e2z - e1z * e2y) * nx + (e1z * e2x - e1x * e2z) * ny + (e1x * e2y - e1y * e2x) * nz < 0;
      for (let i = 0; i < rim.length; i++) {
        const p = rim[i];
        const q = rim[(i + 1) % rim.length];
        if (!flip) {
          pos.push(cx, cy, cz, p[0], p[1], p[2], q[0], q[1], q[2]);
        } else {
          pos.push(cx, cy, cz, q[0], q[1], q[2], p[0], p[1], p[2]);
        }
        for (let k = 0; k < 3; k++) nrm.push(nx, ny, nz);
        col.push(c0[0], c0[1], c0[2], c1[0], c1[1], c1[2], c1[0], c1[1], c1[2]);
        emis.push(e0, e1, e1);
      }
    },
    /**
     * Absorb a generated geometry (ShapeGeometry) with a flat color and an
     * intended world normal. Indexed inputs are de-indexed first — copying the
     * indexed vertex array verbatim would drop every triangle. Each triangle's
     * winding is checked against the intended normal and reversed on
     * mismatch: the horizontal mapping mirrors the footprint on one axis, and
     * a mirrored contour triangulates the other way round.
     */
    surface(geom, r, g, b, nx, ny, nz) {
      const flat = geom.index ? geom.toNonIndexed() : geom;
      const p = flat.getAttribute('position').array;
      const n = flat.getAttribute('normal').array;
      for (let i = 0; i < p.length; i += 9) {
        const ax = p[i];
        const ay = p[i + 1];
        const az = p[i + 2];
        const bx = p[i + 3];
        const by = p[i + 4];
        const bz = p[i + 5];
        const cx = p[i + 6];
        const cy = p[i + 7];
        const cz = p[i + 8];
        const e1x = bx - ax;
        const e1y = by - ay;
        const e1z = bz - az;
        const e2x = cx - ax;
        const e2y = cy - ay;
        const e2z = cz - az;
        const flip =
          (e1y * e2z - e1z * e2y) * nx + (e1z * e2x - e1x * e2z) * ny + (e1x * e2y - e1y * e2x) * nz < 0;
        if (!flip) {
          pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
        } else {
          pos.push(ax, ay, az, cx, cy, cz, bx, by, bz);
        }
        for (let k = 0; k < 3; k++) {
          nrm.push(n[i + 3 * k], n[i + 3 * k + 1], n[i + 3 * k + 2]);
          col.push(r, g, b);
          emis.push(0);
        }
      }
      if (flat !== geom) flat.dispose();
      geom.dispose();
    },
    geometry() {
      if (!pos.length) return null;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setAttribute('emis', new THREE.Float32BufferAttribute(emis, 1));
      g.computeBoundingSphere();
      return g;
    },
  };
}

const _c = new THREE.Color();

// Interior floor tints, HSL. Both the surface that draws a floor and the light
// pool that lands on it read these (step 8): a pool's rim is only invisible if
// it settles on the exact color of the surface underneath, so the two must not
// be free to drift apart.
const FLOOR_LOBBY = [0.07, 0.05, 0.4];
const FLOOR_SLAB = [0.08, 0.03, 0.5];

/** Resolve an HSL triple to linear working-space rgb through the shared scratch. */
function tint(hsl) {
  _c.setHSL(hsl[0], hsl[1], hsl[2]);
  return [_c.r, _c.g, _c.b];
}

/** Horizontal footprint surface (roof / floor / ceiling) at height y. */
function addHorizontal(buf, ringList, y, negateZ, faceDown, r, g, b) {
  const outer = normRing(ringList[0], true);
  if (!outer) return;
  const toV = (ring) => ring.map(([x, z]) => new THREE.Vector2(x, negateZ ? -z : z));
  const shape = new THREE.Shape(toV(outer));
  for (let i = 1; i < ringList.length; i++) {
    const hole = normRing(ringList[i], false);
    if (hole) shape.holes.push(new THREE.Path(toV(hole)));
  }
  const geo = new THREE.ShapeGeometry(shape);
  // Shape space (x, -z) rotated -90 deg about X lands the plane on XZ with
  // the normal up; the +z variant mirrors back for the downward ceiling.
  geo.rotateX(faceDown ? Math.PI / 2 : -Math.PI / 2);
  geo.translate(0, y, 0);
  buf.surface(geo, r, g, b, 0, faceDown ? -1 : 1, 0);
}

/** An axis-aligned box: four sides plus a top (no bottom — it never shows). */
function addBox(buf, cx, cz, w, d, y0, y1, r, g, b, topShade) {
  const hx = w / 2;
  const hz = d / 2;
  const x0 = cx - hx;
  const x1 = cx + hx;
  const z0 = cz - hz;
  const z1 = cz + hz;
  // South (+z) face
  buf.quad(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, 1, r, g, b);
  // North (-z)
  buf.quad(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0, 0, -1, r, g, b);
  // East (+x)
  buf.quad(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, 1, 0, 0, r, g, b);
  // West (-x)
  buf.quad(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, -1, 0, 0, r, g, b);
  // Top
  buf.quad(x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0, 0, 1, 0, r * topShade, g * topShade, b * topShade);
}

// --- the interior builder (step 6) ----------------------------------------------

/**
 * Rim bands closing the 0.25 m cut edge of a slab hole, facing into the hole.
 * The near edge (the floor-level stair access, opening.near) gets no rim: the
 * arrival tread butts up against it there, and a rim would z-fight with the
 * tread's end face.
 */
function addHoleRims(buf, opening, y0, y1, c) {
  const { minX, maxX, minZ, maxZ, near } = opening;
  if (near !== 'minX') {
    buf.quad(minX, y0, minZ, minX, y0, maxZ, minX, y1, maxZ, minX, y1, minZ, 1, 0, 0, c[0], c[1], c[2]);
  }
  if (near !== 'maxX') {
    buf.quad(maxX, y0, maxZ, maxX, y0, minZ, maxX, y1, minZ, maxX, y1, maxZ, -1, 0, 0, c[0], c[1], c[2]);
  }
  if (near !== 'minZ') {
    buf.quad(minX, y0, minZ, maxX, y0, minZ, maxX, y1, minZ, minX, y1, minZ, 0, 0, 1, c[0], c[1], c[2]);
  }
  if (near !== 'maxZ') {
    buf.quad(maxX, y0, maxZ, minX, y0, maxZ, minX, y1, maxZ, maxX, y1, maxZ, 0, 0, -1, c[0], c[1], c[2]);
  }
}

/**
 * Rim bands at courtyard edges for one slab level: the hole's own edges,
 * facing into the courtyard (the same away-from-material convention the
 * facade ring loop uses, hole rings being CW-negative).
 */
function addCourtyardRims(buf, rings, y0, y1, c) {
  for (let ri = 1; ri < rings.length; ri++) {
    const ring = rings[ri];
    if (!Array.isArray(ring) || ring.length < 4) continue;
    const area = signedArea(ring);
    if (!Number.isFinite(area) || Math.abs(area) < 1e-6) continue;
    const flip = area < 0 ? 1 : -1;
    for (let i = 0; i < ring.length - 1; i++) {
      const p0 = ring[i];
      const p1 = ring[i + 1];
      if (!isPt(p0) || !isPt(p1)) continue;
      const dx = p1[0] - p0[0];
      const dz = p1[1] - p0[1];
      const L = Math.hypot(dx, dz);
      if (L < 0.05) continue;
      const ux = dx / L;
      const uz = dz / L;
      buf.quad(
        p0[0], y0, p0[1], p1[0], y0, p1[1], p1[0], y1, p1[1], p0[0], y1, p0[1],
        flip * uz, 0, -flip * ux, c[0], c[1], c[2]
      );
    }
  }
}

/**
 * The multi-storey interior of one enterable building: upper slabs with the
 * stairwell hole, rim bands at every cut edge, the cap ceiling sealing the
 * top floor, and the U-turn stair with its railings. Everything is drawn from
 * the plan's own arrays — the same treads the support registry queries and
 * the same railing rects the loaders register as colliders — so what the eye
 * sees and what the feet feel are one source of truth.
 *
 * Z-FIGHTING DISCIPLINE
 * Consecutive tread boxes are exactly one riser thick, so neighbouring boxes
 * share an edge line and never a coplanar face; the landing is inset 4 mm
 * from the first flight's top tread for the same reason (its support rect in
 * the plan is untouched — the inset is geometry-only).
 */
function buildInterior(buf, rings, interior) {
  const opening = interior.opening;

  // --- slabs -------------------------------------------------------------------
  // The footprint minus the stairwell hole at every upper level: a walkable
  // top and a bright underside (storeys are lit by hemisphere fill only — the
  // same reasoning that boosts the step-5 lobby ceiling). addHorizontal
  // normalises the hole ring's winding, so the ring can be written either way.
  const holeRing = [
    [opening.minX, opening.minZ],
    [opening.maxX, opening.minZ],
    [opening.maxX, opening.maxZ],
    [opening.minX, opening.maxZ],
    [opening.minX, opening.minZ],
  ];
  const slabRings = rings.concat([holeRing]);

  const topC = tint(FLOOR_SLAB);
  _c.setHSL(0.6, 0.02, 0.74);
  const underC = [_c.r * 1.3, _c.g * 1.3, _c.b * 1.3];
  _c.setHSL(0.08, 0.03, 0.62);
  const rimC = [_c.r, _c.g, _c.b];

  for (const y of interior.slabYs) {
    addHorizontal(buf, slabRings, y, true, false, topC[0], topC[1], topC[2]);
    addHorizontal(buf, slabRings, y - SLAB_T, false, true, underC[0], underC[1], underC[2]);
    addHoleRims(buf, opening, y - SLAB_T, y, rimC);
    addCourtyardRims(buf, rings, y - SLAB_T, y, rimC);
  }

  // --- cap ceiling: seals the top floor. No hole — the shaft ends here, and
  // from the top floor the stair reads as a hole in the floor with the shaft
  // dropping away beneath it.
  _c.setHSL(0.6, 0.02, 0.74);
  addHorizontal(buf, rings, interior.capY, false, true, _c.r * 1.3, _c.g * 1.3, _c.b * 1.3);

  // --- stair -------------------------------------------------------------------
  const t = interior.treads;
  const PER_STAIR = TREADS * 2 + 1;
  _c.setHSL(0.08, 0.03, 0.56);
  const treadC = [_c.r, _c.g, _c.b];
  for (let i = 0; i < t.length; i += 5) {
    const idx = i / 5;
    const s = Math.floor(idx / PER_STAIR);
    const j = idx - s * PER_STAIR;
    const riser = s === 0 ? (FLOOR_H - FLOOR_Y) / (TREADS * 2) : FLOOR_H / (TREADS * 2);
    let x0 = t[i];
    let z0 = t[i + 1];
    let x1 = t[i + 2];
    let z1 = t[i + 3];
    if (j === TREADS) {
      // Landing: inset the edge shared with the first flight's top tread.
      const prev = (s * PER_STAIR + TREADS - 1) * 5;
      const eps = 0.004;
      if (Math.abs(t[prev + 3] - z0) < 1e-9) z0 += eps;
      else if (Math.abs(t[prev + 1] - z1) < 1e-9) z1 -= eps;
      else if (Math.abs(t[prev + 2] - x0) < 1e-9) x0 += eps;
      else if (Math.abs(t[prev] - x1) < 1e-9) x1 -= eps;
    }
    addBox(buf, (x0 + x1) / 2, (z0 + z1) / 2, x1 - x0, z1 - z0, t[i + 4] - riser, t[i + 4], treadC[0], treadC[1], treadC[2], 1.06);
  }

  // --- railings ------------------------------------------------------------------
  _c.setHSL(0.6, 0.02, 0.34);
  for (const r of interior.railings) {
    addBox(
      buf,
      (r.minX + r.maxX) / 2,
      (r.minZ + r.maxZ) / 2,
      r.maxX - r.minX,
      r.maxZ - r.minZ,
      r.y0,
      r.y1,
      _c.r,
      _c.g,
      _c.b,
      1.0
    );
  }
}

// --- the ceiling lights (step 7) -----------------------------------------------

/**
 * One storey's ceiling fixtures and the pools they throw on its floor.
 *
 * Both are offset off the surface they sit on rather than sharing its plane —
 * the fixture 3 cm into the room below the ceiling, the pool 2 cm above the
 * floor — because a coplanar quad is a z-fighting pair, and this project has
 * already paid for that bug once (see the winding-agnostic emitters).
 *
 * @param {object} buf      the building's geometry buffer
 * @param {number[][][]} rings  footprint rings
 * @param {object|null} blocked  a rect that is not ceiling (the stair shaft)
 * @param {number} floorY   the storey's walking surface
 * @param {number} ceilY    the storey's ceiling underside
 * @param {number[]} floorC the floor's own color — the pool fades into it
 * @param {function(): number} rand  the building's deterministic PRNG
 */
function addStoreyLights(buf, rings, blocked, floorY, ceilY, floorC, rand) {
  const lights = planLights(rings, blocked, floorY, ceilY, rand);
  // Fixture face and floor pool, in linear working space. The face is nearly
  // white — it is a light source, and the emissive channel does the rest —
  // while the pool is a warm, clearly brighter-than-floor surface: light
  // landing is not a source, so it stays a lit surface rather than glowing.
  _c.setHex(0xf4f1ea);
  const lum = [_c.r, _c.g, _c.b];
  _c.setHSL(0.09, 0.1, 0.62);
  const pool = [_c.r, _c.g, _c.b];
  const py = floorY + 0.02;
  const ly = ceilY - 0.03;
  for (const L of lights) {
    const x0 = L.x - L.w / 2;
    const x1 = L.x + L.w / 2;
    const z0 = L.z - L.d / 2;
    const z1 = L.z + L.d / 2;
    // The face points down into the room; a down-facing quad is visible from
    // anywhere below it, so the fixture reads from every spot in the storey.
    buf.quad(x0, ly, z1, x1, ly, z1, x1, ly, z0, x0, ly, z0, 0, -1, 0,
      lum[0], lum[1], lum[2], EMIS_PANEL);
    // The pool is a fan, not a quad (step 8). Eight points on the rectangle's
    // perimeter — corners and edge midpoints, in order — give the whole rect as
    // coverage while every boundary vertex lands at zero emission and the
    // floor's own color, so the pool has no edge to see. The falloff runs 2 m
    // along the fixture's long axis and 0.55 m across it, which stretches the
    // iso-brightness contours the way a linear luminaire's light actually
    // spreads; a single-point radial fan would round it off into a blob.
    const hx = L.poolW / 2;
    const hz = L.poolD / 2;
    buf.fan(L.x, py, L.z, [
      [L.x + hx, py, L.z],
      [L.x + hx, py, L.z + hz],
      [L.x, py, L.z + hz],
      [L.x - hx, py, L.z + hz],
      [L.x - hx, py, L.z],
      [L.x - hx, py, L.z - hz],
      [L.x, py, L.z - hz],
      [L.x + hx, py, L.z - hz],
    ], 0, 1, 0, pool, EMIS_POOL, floorC, 0);
  }
}

// --- the builder ---------------------------------------------------------------

/**
 * Build one building's geometry: facade detail, roof, and (when the building
 * gets a door) a walk-in lobby. Returns null for anything unusable rather
 * than throwing — one bad record in a chunk must not cost the whole chunk.
 *
 * @param {object} b  a building record: {id, height, area, rings}
 * @returns {THREE.BufferGeometry|null}  position/normal/color, non-indexed
 */
export function buildBuildingGeometry(b) {
  const rings = b && b.rings;
  if (!rings || !rings.length) return null;
  const outer = rings[0];
  if (!Array.isArray(outer) || outer.length < 4) return null;
  const H = Number.isFinite(b.height) && b.height > 0 ? b.height : 10;

  const door = planDoor(b);
  // Step 6: when the building is tall enough and the footprint can host the
  // stairwell, the lobby becomes a stack of floors with a U-turn stair. The
  // plan is null for single-storey enterables and for sealed buildings; both
  // keep the step-5 behaviour exactly.
  const interior = door ? planInterior(b, door) : null;
  const rand = mulberry32(hash32(String(b.id == null ? '' : b.id) + '|' + H));

  // Per-building facade tint: greys with a whisper of warm or cool cast, so
  // the city stays "endless grey" but individual buildings are distinguishable.
  const warm = rand() < 0.5;
  _c.setHSL(warm ? 0.06 + rand() * 0.04 : 0.55 + rand() * 0.08, 0.03 + rand() * 0.05, 0.44 + rand() * 0.2);
  const baseR = _c.r;
  const baseG = _c.g;
  const baseB = _c.b;

  const buf = createBuf();

  // Shared detail colors (linear working space — Color.setHex/setHSL convert
  // from sRGB, which is exactly what vertex-color attributes expect).
  _c.setHex(0x272c31);
  const gl = [_c.r, _c.g, _c.b]; // window glass
  _c.setHex(0x22262a);
  const st = [_c.r, _c.g, _c.b]; // storefront glass, darker still
  _c.setHex(0x3d3a36);
  const fr = [_c.r, _c.g, _c.b]; // door frame
  const furniture = [0x6e675e, 0x565b60, 0x7a746a].map((h) => {
    _c.setHex(h);
    return [_c.r, _c.g, _c.b];
  });

  /** Wall-plane quad at distance `off` along the normal, span t0..t1 × y0..y1. */
  function wallQuad(px, pz, ux, uz, nx, nz, t0, t1, y0, y1, off, c) {
    const ox = nx * off;
    const oz = nz * off;
    buf.quad(
      px + ux * t0 + ox, y0, pz + uz * t0 + oz,
      px + ux * t1 + ox, y0, pz + uz * t1 + oz,
      px + ux * t1 + ox, y1, pz + uz * t1 + oz,
      px + ux * t0 + ox, y1, pz + uz * t0 + oz,
      nx, 0, nz, c[0], c[1], c[2]
    );
  }

  const scratch = [0, 0, 0];
  function shade(f, jitter) {
    const j = jitter ? 0.97 + 0.06 * rand() : 1;
    scratch[0] = baseR * f * j;
    scratch[1] = baseG * f * j;
    scratch[2] = baseB * f * j;
    return scratch;
  }

  // --- per-edge facade -------------------------------------------------------

  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri];
    if (!Array.isArray(ring) || ring.length < 4) continue;
    const area = signedArea(ring);
    if (!Number.isFinite(area) || Math.abs(area) < 1e-6) continue;
    // See the header: (uz, -ux) points away from the material for correctly
    // wound rings; unexpected winding flips it.
    const good = ri === 0 ? area > 0 : area < 0;
    const flip = good ? 1 : -1;

    for (let i = 0; i < ring.length - 1; i++) {
      const p0 = ring[i];
      const p1 = ring[i + 1];
      if (!isPt(p0) || !isPt(p1)) continue;
      const dx = p1[0] - p0[0];
      const dz = p1[1] - p0[1];
      const L = Math.hypot(dx, dz);
      if (L < 0.05) continue;
      const ux = dx / L;
      const uz = dz / L;
      const nx = flip * uz;
      const nz = -flip * ux;
      const isDoor = door != null && ri === 0 && i === door.edge;

      // -- wall bands: vertical shade gradient (dark street -> light crown) --
      const bands = Math.max(BAND_MIN, Math.min(BAND_MAX, Math.ceil(H / BAND_TARGET)));
      const bandH = H / bands;
      for (let bi = 0; bi < bands; bi++) {
        const y0 = bi * bandH;
        const y1 = y0 + bandH;
        const t = (y0 + bandH * 0.5) / H;
        const c = shade(0.85 + 0.24 * t, true);
        if (!isDoor || y0 >= door.height - 1e-9) {
          wallQuad(p0[0], p0[1], ux, uz, nx, nz, 0, L, y0, y1, 0, c);
        } else if (y1 <= door.height + 1e-9) {
          // Band fully inside the opening's height: leave the gap.
          if (door.t0 > 1e-6) wallQuad(p0[0], p0[1], ux, uz, nx, nz, 0, door.t0, y0, y1, 0, c);
          if (L - door.t1 > 1e-6) wallQuad(p0[0], p0[1], ux, uz, nx, nz, door.t1, L, y0, y1, 0, c);
        } else {
          // Band straddles the door head: sides below, full width above.
          if (door.t0 > 1e-6) wallQuad(p0[0], p0[1], ux, uz, nx, nz, 0, door.t0, y0, door.height, 0, c);
          if (L - door.t1 > 1e-6) wallQuad(p0[0], p0[1], ux, uz, nx, nz, door.t1, L, y0, door.height, 0, c);
          wallQuad(p0[0], p0[1], ux, uz, nx, nz, 0, L, door.height, y1, 0, c);
        }
      }

      // -- bay grid shared by storefront and windows --
      const cols = Math.max(1, Math.min(COLS_MAX, Math.round(L / BAY_W)));
      const bayW = L / cols;
      const winW = Math.min(WIN_W, bayW - 0.95);

      // -- storefront: ground-floor glass, some bays left as piers ----------
      const storeTop = Math.min(STORE_TOP_MAX, H * 0.45);
      if (storeTop > 1.0 && winW > 0.4) {
        for (let cIdx = 0; cIdx < cols; cIdx++) {
          if (rand() >= 0.72) continue; // pier
          const cx = (cIdx + 0.5) * bayW;
          const wx0 = cx - bayW * 0.38;
          const wx1 = cx + bayW * 0.38;
          if (wx0 < 0.3 || wx1 > L - 0.3) continue;
          if (isDoor && wx1 > door.t0 && wx0 < door.t1) continue; // the entrance
          const j = 0.85 + 0.3 * rand();
          wallQuad(p0[0], p0[1], ux, uz, nx, nz, wx0, wx1, PLINTH_H + 0.08, storeTop, DETAIL_OFF, [st[0] * j, st[1] * j, st[2] * j]);
        }
      }

      // -- windows ------------------------------------------------------------
      if (winW > 0.4) {
        const rows = Math.max(0, Math.min(WIN_ROWS_MAX, Math.floor((H - 1.0 - WIN_SILL0 - WIN_H) / WIN_STEP) + 1));
        for (let r = 0; r < rows; r++) {
          const sy = WIN_SILL0 + r * WIN_STEP;
          for (let cIdx = 0; cIdx < cols; cIdx++) {
            const cx = (cIdx + 0.5) * bayW;
            const wx0 = cx - winW / 2;
            const wx1 = cx + winW / 2;
            if (wx0 < 0.35 || wx1 > L - 0.35) continue;
            if (isDoor && sy < door.height && wx1 > door.t0 && wx0 < door.t1) continue;
            // Dark glass with per-window jitter; every ~9th window catches the
            // sky and reads brighter and bluer.
            let jr = 0.8 + 0.5 * rand();
            let jg = jr;
            let jb = jr;
            if (rand() < 0.11) {
              jr *= 1.7;
              jg *= 1.8;
              jb *= 2.1;
            }
            wallQuad(p0[0], p0[1], ux, uz, nx, nz, wx0, wx1, sy, sy + WIN_H, DETAIL_OFF, [gl[0] * jr, gl[1] * jg, gl[2] * jb]);
          }
        }
      }

      // -- plinth: darker base band, split around the entrance ---------------
      {
        const c = shade(0.52, false);
        if (!isDoor) {
          wallQuad(p0[0], p0[1], ux, uz, nx, nz, 0, L, 0, PLINTH_H, DETAIL_OFF, c);
        } else {
          if (door.t0 > 1e-6) wallQuad(p0[0], p0[1], ux, uz, nx, nz, 0, door.t0, 0, PLINTH_H, DETAIL_OFF, c);
          if (L - door.t1 > 1e-6) wallQuad(p0[0], p0[1], ux, uz, nx, nz, door.t1, L, 0, PLINTH_H, DETAIL_OFF, c);
        }
      }

      // -- interior liner (enterable buildings) --------------------------------
      // Exterior walls are one-sided: front faces point away from the building,
      // which is right for the street and wrong from inside — stand in a room
      // and the far wall backface-culls away and the city shows through it.
      // Enterable buildings therefore get a liner: a plain two-sided-free
      // surface 3 cm inside the wall plane, facing the room, split around the
      // door opening exactly like the exterior bands. One band per storey:
      // floor surface to the underside of the ceiling above. A single-storey
      // lobby lines 0..CEIL_Y+0.08 as before; a multi-storey building lines
      // every level, and only the ground level splits around the door.
      if (door) {
        const lin = [0.62, 0.6, 0.57]; // warm interior grey
        const inx = -nx;
        const inz = -nz;
        const seg = (t0, t1, y0, y1) => {
          if (t1 - t0 < 1e-6 || y1 - y0 < 1e-6) return;
          buf.quad(
            p0[0] + ux * t0 + inx * 0.03, y0, p0[1] + uz * t0 + inz * 0.03,
            p0[0] + ux * t1 + inx * 0.03, y0, p0[1] + uz * t1 + inz * 0.03,
            p0[0] + ux * t1 + inx * 0.03, y1, p0[1] + uz * t1 + inz * 0.03,
            p0[0] + ux * t0 + inx * 0.03, y1, p0[1] + uz * t0 + inz * 0.03,
            inx, 0, inz, lin[0], lin[1], lin[2]
          );
        };
        const levels = [];
        if (interior) {
          for (let k = 0; k <= interior.K; k++) {
            const y0 = k === 0 ? 0 : k * FLOOR_H;
            const y1 = k < interior.K ? (k + 1) * FLOOR_H - SLAB_T : interior.capY;
            levels.push([y0, y1, k === 0]);
          }
        } else {
          levels.push([0, CEIL_Y + 0.08, true]);
        }
        for (const [y0, y1, splitDoor] of levels) {
          if (isDoor && splitDoor) {
            seg(0, door.t0, y0, y1);
            seg(door.t1, L, y0, y1);
            if (y1 > door.height + 1e-9) seg(0, L, door.height, y1); // above the head
          } else {
            seg(0, L, y0, y1);
          }
        }
      }

      // -- cornice: light band under the parapet ------------------------------
      if (H > CORNICE_MIN_H) {
        const c = shade(1.18, false);
        wallQuad(p0[0], p0[1], ux, uz, nx, nz, 0, L, H - CORNICE_H, H, CORNICE_OFF, c);
      }

      // -- parapet: the upstand above the roof line ---------------------------
      {
        const c = shade(0.85, false);
        wallQuad(p0[0], p0[1], ux, uz, nx, nz, 0, L, H, H + PARAPET_H, DETAIL_OFF, c);
      }
    }
  }

  // --- roof --------------------------------------------------------------------
  _c.setHSL(0.6, 0.02, 0.3);
  addHorizontal(buf, rings, H, true, false, _c.r, _c.g, _c.b);

  // --- lobby (enterable buildings only) ---------------------------------------
  if (door) {
    // Floor: warm interior slab. Single-storey buildings keep the step-5
    // ceiling; multi-storey ones get the full interior instead (slabs, stair,
    // railings — see buildInterior), the first slab replacing this ceiling.
    const lobbyC = tint(FLOOR_LOBBY);
    addHorizontal(buf, rings, FLOOR_Y, true, false, lobbyC[0], lobbyC[1], lobbyC[2]);
    if (interior) {
      buildInterior(buf, rings, interior);
    } else {
      // Ceiling: bright, boosted. The fixtures below hang under this ceiling on
      // multi-storey plans, but a single-storey lobby has no slab to hang from,
      // so the ceiling itself carries the room.
      _c.setHSL(0.6, 0.02, 0.74);
      addHorizontal(buf, rings, CEIL_Y, false, true, _c.r * 1.3, _c.g * 1.3, _c.b * 1.3);
    }

    // Ceiling fixtures for every storey (step 7). The storey list mirrors the
    // interior liner's exactly: floor at FLOOR_Y (or the slab top), ceiling at
    // the next slab's underside — or the cap ceiling on the top floor, which is
    // the one ceiling with no stairwell hole in it, so only there does the
    // shaft stop being an obstruction.
    if (interior) {
      const slabC = tint(FLOOR_SLAB);
      for (let k = 0; k <= interior.K; k++) {
        const top = k === interior.K;
        addStoreyLights(
          buf,
          rings,
          top ? null : interior.opening,
          k === 0 ? FLOOR_Y : k * FLOOR_H,
          top ? interior.capY : (k + 1) * FLOOR_H - SLAB_T,
          k === 0 ? lobbyC : slabC,
          rand
        );
      }
    } else {
      addStoreyLights(buf, rings, null, FLOOR_Y, CEIL_Y, lobbyC, rand);
    }

    // Door frame: two jambs and a soffit lining the reveal.
    const [ax, az] = door.a;
    const [bx, bz] = door.b;
    const nx = door.normal[0];
    const nz = door.normal[1];
    const ex = (bx - ax) / door.width;
    const ez = (bz - az) / door.width;
    const inx = -nx * REVEAL;
    const inz = -nz * REVEAL;
    const fy = door.height;
    buf.quad(ax, 0, az, ax + inx, 0, az + inz, ax + inx, fy, az + inz, ax, fy, az, ex, 0, ez, fr[0], fr[1], fr[2]);
    buf.quad(bx, 0, bz, bx + inx, 0, bz + inz, bx + inx, fy, bz + inz, bx, fy, bz, -ex, 0, -ez, fr[0], fr[1], fr[2]);
    buf.quad(ax, fy, az, bx, fy, bz, bx + inx, fy, bz + inz, ax + inx, fy, az + inz, 0, -1, 0, fr[0] * 0.7, fr[1] * 0.7, fr[2] * 0.7);

    // Furniture: a few boxes deep inside the lobby, never near the door.
    const outerArea = Math.abs(signedArea(outer));
    if (outerArea >= 50) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of outer) {
        if (!isPt(p)) continue;
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
      const fits = (cx, cz, w, d) => {
        const corners = [
          [cx - w / 2, cz - d / 2],
          [cx + w / 2, cz - d / 2],
          [cx + w / 2, cz + d / 2],
          [cx - w / 2, cz + d / 2],
        ];
        for (const [x, z] of corners) {
          if (!pointInRing(x, z, outer)) return false;
          for (let ri = 1; ri < rings.length; ri++) {
            if (Array.isArray(rings[ri]) && pointInRing(x, z, rings[ri])) return false;
          }
        }
        return true;
      };
      const n = 1 + Math.floor(rand() * 3);
      for (let k = 0; k < n; k++) {
        for (let tries = 0; tries < 12; tries++) {
          const x = minX + rand() * (maxX - minX);
          const z = minZ + rand() * (maxZ - minZ);
          if (Math.hypot(x - door.center[0], z - door.center[1]) < 2.5) continue;
          let w = 1.2 + rand() * 0.9;
          let d = 0.7 + rand() * 0.4;
          if (rand() < 0.5) {
            const t = w;
            w = d;
            d = t;
          }
          if (!fits(x, z, w + 0.3, d + 0.3)) continue;
          // Keep clear of the stairwell (and a margin around it) on the ground
          // floor: furniture in the shaft would be a surprise on every flight.
          if (interior) {
            const o = interior.opening;
            if (
              x + w / 2 + 0.4 > o.minX &&
              x - w / 2 - 0.4 < o.maxX &&
              z + d / 2 + 0.4 > o.minZ &&
              z - d / 2 - 0.4 < o.maxZ
            ) {
              continue;
            }
          }
          const c = furniture[Math.floor(rand() * furniture.length)];
          addBox(buf, x, z, w, d, FLOOR_Y, FLOOR_Y + 0.72 + rand() * 0.35, c[0], c[1], c[2], 0.85);
          break;
        }
      }
    }
  }

  // --- bulkhead: a rooftop box on some tall buildings --------------------------
  if (H >= 12 && rand() < 0.4) {
    // Centre: the outer ring's vertex centroid. For strongly concave
    // footprints that can land outside the building, so fall back to the
    // longest edge's midpoint pushed 3 m inward; give up if neither works.
    let cx = 0;
    let cz = 0;
    let n = 0;
    for (const p of outer) {
      if (!isPt(p)) continue;
      cx += p[0];
      cz += p[1];
      n++;
    }
    if (n) {
      cx /= n;
      cz /= n;
    }
    if (!pointInRing(cx, cz, outer)) {
      cx = door ? door.center[0] - door.normal[0] * 3 : cx;
      cz = door ? door.center[1] - door.normal[1] * 3 : cz;
      if (!pointInRing(cx, cz, outer)) {
        cx = NaN;
      }
    }
    if (Number.isFinite(cx)) {
      const fits = (w, d) => {
        const corners = [
          [cx - w / 2, cz - d / 2],
          [cx + w / 2, cz - d / 2],
          [cx + w / 2, cz + d / 2],
          [cx - w / 2, cz + d / 2],
        ];
        for (const [x, z] of corners) {
          if (!pointInRing(x, z, outer)) return false;
          for (let ri = 1; ri < rings.length; ri++) {
            if (Array.isArray(rings[ri]) && pointInRing(x, z, rings[ri])) return false;
          }
        }
        return true;
      };
      let w = 3.5 + rand() * 3;
      let d = 3.5 + rand() * 3;
      const h = 2.2 + rand() * 1.3;
      for (let tries = 0; tries < 4 && !fits(w, d); tries++) {
        w *= 0.75;
        d *= 0.75;
      }
      if (fits(w, d)) {
        const c = shade(0.92, false);
        addBox(buf, cx, cz, w, d, H, H + h, c[0], c[1], c[2], 0.78);
      }
    }
  }

  return buf.geometry();
}