/**
 * Interior planning: the contract between the building geometry (src/facade.js)
 * and everything that needs to know a building is multi-storey — the collider
 * rig (src/solids.js), the walkable-surface registry (src/supports.js) and the
 * controllers that ride them.
 *
 * WHAT THIS STEP ADDED (step 6: interior verticality)
 * Step 5 made buildings enterable: one door, one lobby. That is a hole in a
 * wall, not a building. This module turns an enterable footprint into a stack
 * of floors:
 *
 *   - FLOORS. Levels stack every FLOOR_H metres up to MAX_FLOORS, or until the
 *     roof runs out of room, whichever comes first — a 443 m tower does not get
 *     130 storeys of geometry, it gets six and a cap ceiling. Every upper slab
 *     is the footprint minus a stairwell hole over the stair rectangle, so the
 *     flights keep their headroom and the shaft reads as one continuous cut
 *     from the top floor down. The top floor is sealed by an interior ceiling
 *     at its own storey height (or, once the cap is hit, under that cap).
 *
 *   - A U-TURN STAIR per floor pair: two flights of TREADS risers, lanes
 *     LANE_W wide, a landing at half height, 0.9 m railings on the open sides
 *     of every slab hole and on the landing itself. The stair is placed by
 *     scanning candidate positions relative to the door — first fit wins, so
 *     the placement is deterministic without a single call to Math.random.
 *     Buildings too short, too small or too tight for the stairwell keep the
 *     step-5 single-storey lobby; the plan is null and nothing else changes.
 *
 *   - ONE PLAN, MANY CONSUMERS. planInterior() returns everything in world
 *     coordinates: the slab heights, the stairwell hole, the treads (as
 *     axis-aligned boxes, the same records the support registry queries), the
 *     railing colliders and a ready-made support record. The facade draws
 *     treads and railings from the same arrays the player stands on, so
 *     geometry and collision can never disagree about where the stair is —
 *     the same contract planDoor established for doors in step 5.
 *
 * WHY THE STAY IS WORLD-AXIS-ALIGNED
 * The stair rectangle is snapped to one of the four world axes (run direction)
 * and its perpendicular (width direction), never to the wall's own angle. OSM
 * footprints run diagonally all the time; a diagonal stair would make every
 * tread, railing and support query a rotated-rectangle test. Axis alignment
 * costs a few degrees of "stair not quite parallel to the wall" and buys exact
 * AABB collision, exact support queries and trivial geometry, for free.
 *
 * THE WALL-NORMAL CONVENTION
 * Same as src/facade.js: outer rings are CCW-positive, holes CW-negative, and
 * (dz, -dx) along an edge points away from the building material. planDoor's
 * `normal` is outward, so the stair's run direction points along -normal.
 */

// --- interior constants --------------------------------------------------------

export const FLOOR_H = 3.4; // floor-to-floor height
export const MAX_FLOORS = 6; // interior cap; taller buildings keep the lower floors
export const FLOOR_Y = 0.06; // lobby slab, just above the street plane
export const CEIL_Y = 3.02; // single-storey lobby ceiling / top-floor ceiling height
export const SLAB_T = 0.25; // slab thickness
export const TREADS = 10; // risers per flight (two flights per floor pair)
const STAIR_RUN = 2.8; // horizontal run of one flight
const LANE_W = 1.15; // width of one flight lane
const STAIR_GAP = 0.14; // gap between the two lanes
const STAIR_LAND = 1.1; // landing depth at the turn
const STAIR_INSET = 1.15; // clearance between the stair and the door wall
const STAIR_MARGIN = 0.35; // keep-out margin around the stair rectangle
const STAIR_W = LANE_W * 2 + STAIR_GAP; // total stair width
const STAIR_D = STAIR_RUN + STAIR_LAND; // total stair depth
const RAIL_T = 0.08; // railing thickness
export const RAIL_H = 0.9; // railing height above the slab / landing

// --- ceiling light constants (step 7) ------------------------------------------
// Rooms are lit by the hemisphere fill alone (see the module header), so the
// fixtures are geometry, not lights: an emissive luminaire face plus the pool
// of light it throws on its own floor. Both are planned here and drawn by
// src/facade.js, on the same axis-aligned discipline as the stair.

export const LIGHT_CELL = 4.5; // target spacing between fixtures, metres
export const LIGHT_MARGIN = 1.9; // keep-out from walls, courtyards and the shaft
export const LIGHT_MAX = 20; // fixtures per storey, so a big floor plate stays cheap
const LUMINAIRE_W = 1.55; // linear fixture, long axis
const LUMINAIRE_D = 0.42; // ...and its short axis
const POOL_SCALE = 3; // the footprint a fixture throws onto its floor
// The margin has to cover the pool's overhang or a fixture that fits could
// still throw its light through a wall: the overhang is
// LUMINAIRE_W * (POOL_SCALE - 1) / 2 = 1.55 m, so 1.9 m leaves room to spare.
// planLights() relies on that inequality instead of testing every pool — which
// caps POOL_SCALE at 2 * LIGHT_MARGIN / LUMINAIRE_W + 1 = 3.45. Raising the
// scale past that needs LIGHT_MARGIN raised with it, not just the scale.
/** Emissive level of a fixture face — a light source. */
export const EMIS_PANEL = 1;
/**
 * Emissive level at the *centre* of the pool it throws — light landing, not a
 * source. The pool is a fan whose rim sits at 0 (step 8), so this is a peak and
 * not a plateau: most of the pool's area is well below it. Step 7's flat patch
 * used 0.16 across its whole rect and read as a decal; the same 0.16 spread over
 * a falloff read as a smudge, and the peak that matches it is ~0.34.
 */
export const EMIS_POOL = 0.34;

// --- deterministic helpers -----------------------------------------------------

/** Even-odd point-in-ring test; rings are [x, z] pairs. Exported for supports.js. */
export function pointInRing(x, z, ring) {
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

function segmentsIntersect(a0, a1, b0, b1) {
  const d = (a1[0] - a0[0]) * (b1[1] - a0[1]) - (a1[1] - a0[1]) * (b1[0] - a0[0]);
  if (Math.abs(d) < 1e-12) return false;
  const s = ((b0[0] - a0[0]) * (b1[1] - a0[1]) - (b0[1] - a0[1]) * (b1[0] - a0[0])) / d;
  const t = ((b0[0] - a0[0]) * (a1[1] - a0[1]) - (b0[1] - a0[1]) * (a1[0] - a0[0])) / d;
  return s > 1e-9 && s < 1 - 1e-9 && t > 1e-9 && t < 1 - 1e-9;
}

/**
 * Does the axis-aligned rect [x0,x1]×[z0,z1] fit strictly inside the outer
 * ring while touching no hole? Corner containment alone is not enough for
 * concave footprints (a rect can bridge a notch between corners), so ring
 * edges are tested against the rect's four edges too, and holes are tested
 * for overlap in both directions (corner-in-rect and rect-corner-in-hole).
 */
function rectFits(x0, z0, x1, z1, rings) {
  const outer = rings[0];
  const corners = [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ];
  const rectEdges = [
    [corners[0], corners[1]],
    [corners[1], corners[2]],
    [corners[2], corners[3]],
    [corners[3], corners[0]],
  ];
  for (const [x, z] of corners) {
    if (!pointInRing(x, z, outer)) return false;
  }
  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri];
    if (!Array.isArray(ring) || ring.length < 4) continue;
    for (let i = 0; i < ring.length - 1; i++) {
      const p0 = ring[i];
      const p1 = ring[i + 1];
      if (!isPt(p0) || !isPt(p1)) continue;
      for (const re of rectEdges) {
        if (segmentsIntersect(re[0], re[1], p0, p1)) return false;
      }
      if (ri > 0) {
        // Hole: reject rect corners swallowed by the hole, hole vertices
        // swallowed by the rect, and any crossing (tested above).
        for (const [x, z] of corners) {
          if (pointInRing(x, z, ring)) return false;
        }
        for (const [hx, hz] of ring) {
          if (hx > x0 && hx < x1 && hz > z0 && hz < z1) return false;
        }
      }
    }
  }
  return true;
}

function isPt(p) {
  return Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

// --- stair placement -----------------------------------------------------------

// Scan order along the door wall. The stair is searched for centred on the
// door first, then symmetrically outward — first fit wins, no randomness.
const OFFSETS = [0, 2.4, -2.4, 4.8, -4.8, 7.2, -7.2, 9.6, -9.6, 12, -12, 14.4, -14.4];

// Axis preference for the run direction. Family A points the run INTO the
// building (first axis with dot >= cos45 against the inward normal); family B
// runs the stair ALONG the wall (first axis within 45 degrees of the tangent).
const ORDER_IN = [
  [0, 1],
  [0, -1],
  [1, 0],
  [-1, 0],
];
const ORDER_ALONG = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function snapAxis(dir, order) {
  for (const ax of order) {
    const dot = dir[0] * ax[0] + dir[1] * ax[1];
    if (Math.abs(dot) >= 0.7071) return [ax[0], ax[1]];
  }
  return null;
}

/**
 * Find the stair frame for one building: {uDir, vDir, O} where the stair
 * occupies point(u, v) = O + uDir*u + vDir*v with u in [0, STAIR_D] (the run,
 * departing at u=0) and v in [0, STAIR_W] (the width). The stairwell hole is
 * the rect expanded by STAIR_MARGIN on the two side edges and the far edge,
 * flush at u=0 — the near edge is where the stair meets the floor, so the
 * slab must butt right up against it or the arrival tread would hang over a
 * gap. Returns null when no candidate fits.
 */
function placeStair(door, rings) {
  const inward = [-door.normal[0], -door.normal[1]];
  const tx = door.b[0] - door.a[0];
  const tz = door.b[1] - door.a[1];
  const tl = Math.hypot(tx, tz) || 1;
  const tangent = [tx / tl, tz / tl];

  // `scan` is the direction candidates slide along the door wall: the width
  // axis for family A, the run axis for family B.
  const tryFrame = (uDir, vDir, base, scan) => {
    for (const o of OFFSETS) {
      const O = [base[0] + scan[0] * o, base[1] + scan[1] * o];
      // Hole rect in world space: u in [0, D+margin], v in [-margin, W+margin].
      const cs = [
        pt(O, uDir, vDir, 0, -STAIR_MARGIN),
        pt(O, uDir, vDir, STAIR_D + STAIR_MARGIN, -STAIR_MARGIN),
        pt(O, uDir, vDir, STAIR_D + STAIR_MARGIN, STAIR_W + STAIR_MARGIN),
        pt(O, uDir, vDir, 0, STAIR_W + STAIR_MARGIN),
      ];
      const x0 = Math.min(cs[0][0], cs[2][0]);
      const x1 = Math.max(cs[0][0], cs[2][0]);
      const z0 = Math.min(cs[0][1], cs[2][1]);
      const z1 = Math.max(cs[0][1], cs[2][1]);
      if (rectFits(x0, z0, x1, z1, rings)) return { uDir, vDir, O };
    }
    return null;
  };

  // Family A: run perpendicular to the door wall, inset from it.
  const uA = snapAxis(inward, ORDER_IN);
  if (uA) {
    const vA = [-uA[1], uA[0]];
    const base = [
      door.center[0] + inward[0] * STAIR_INSET - vA[0] * (STAIR_W / 2),
      door.center[1] + inward[1] * STAIR_INSET - vA[1] * (STAIR_W / 2),
    ];
    const f = tryFrame(uA, vA, base, vA);
    if (f) return f;
  }

  // Family B: run parallel to the door wall, its side inset from it.
  const uB = snapAxis(tangent, ORDER_ALONG);
  const vB = snapAxis(inward, ORDER_IN);
  if (uB && vB) {
    const base = [
      door.center[0] + inward[0] * STAIR_INSET,
      door.center[1] + inward[1] * STAIR_INSET,
    ];
    const f = tryFrame(uB, vB, base, uB);
    if (f) return f;
  }
  return null;
}

function pt(O, uDir, vDir, u, v) {
  return [O[0] + uDir[0] * u + vDir[0] * v, O[1] + uDir[1] * u + vDir[1] * v];
}

// --- the plan ------------------------------------------------------------------

/** Memo: building record -> plan (or null). Records are immutable, so a WeakMap. */
const planCache = new WeakMap();

/**
 * Plan the interior of one enterable building, or null when it keeps the
 * step-5 single-storey lobby (too short, too small, or no room for the
 * stairwell). Deterministic: the same building record always yields the same
 * plan, across rebuilds and across machines.
 *
 * @param {object} b    building record {id, height, rings}
 * @param {object} door planDoor(b) — the door the interior hangs off
 * @returns {null | object} the plan (see module header for its contents)
 */
export function planInterior(b, door) {
  if (!door) return null;
  const rings = b && b.rings;
  if (!rings || !rings.length) return null;
  const outer = rings[0];
  if (!Array.isArray(outer) || outer.length < 4) return null;

  const hit = planCache.has(b);
  if (hit) return planCache.get(b);

  const plan = computePlan(b, door, rings);
  planCache.set(b, plan);
  return plan;
}

function computePlan(b, door, rings) {
  const H = Number.isFinite(b.height) && b.height > 0 ? b.height : 10;

  // Levels: k=0 is the lobby (floor at FLOOR_Y), k=1..K are slabs at
  // k*FLOOR_H. The top floor keeps CEIL_Y of headroom under its ceiling, and
  // that ceiling must clear the roof: K*FLOOR_H + CEIL_Y <= H - 0.3.
  const K = Math.min(MAX_FLOORS - 1, Math.floor((H - (CEIL_Y + 0.3)) / FLOOR_H));
  if (K < 1) return null;

  const frame = placeStair(door, rings);
  if (!frame) return null;

  const { uDir, vDir, O } = frame;
  const slabYs = [];
  for (let k = 1; k <= K; k++) slabYs.push(k * FLOOR_H);
  const capY = K * FLOOR_H + CEIL_Y;

  // Stairwell hole (world AABB): the stair rect plus margins on three sides.
  const oc = [
    pt(O, uDir, vDir, 0, -STAIR_MARGIN),
    pt(O, uDir, vDir, STAIR_D + STAIR_MARGIN, STAIR_W + STAIR_MARGIN),
  ];
  const opening = {
    minX: Math.min(oc[0][0], oc[1][0]),
    maxX: Math.max(oc[0][0], oc[1][0]),
    minZ: Math.min(oc[0][1], oc[1][1]),
    maxZ: Math.max(oc[0][1], oc[1][1]),
    // Which edge of the hole is the floor-level access (u=0): the facade
    // skips its rim band there, and no railing ever crosses it.
    near:
      uDir[0] > 0 ? 'minX' : uDir[0] < 0 ? 'maxX' : uDir[1] > 0 ? 'minZ' : 'maxZ',
  };

  // Treads: one Float64Array, stride 5 (minX, minZ, maxX, maxZ, topY), shared
  // by the geometry (it draws these boxes) and the support registry (it
  // queries these heights). Per stair the order is: 10 flight-1 treads, the
  // landing, 10 flight-2 treads — index s*21+20 is the arrival tread, whose
  // top sits flush with the next slab.
  const treads = new Float64Array(K * 21 * 5);
  for (let s = 0; s < K; s++) {
    const y0 = s === 0 ? FLOOR_Y : s * FLOOR_H;
    const rise = (s + 1) * FLOOR_H - y0;
    const riser = rise / (TREADS * 2);
    let ti = s * 21 * 5;
    const box = (u0, u1, v0, v1, top) => {
      const p0 = pt(O, uDir, vDir, u0, v0);
      const p1 = pt(O, uDir, vDir, u1, v1);
      treads[ti++] = Math.min(p0[0], p1[0]);
      treads[ti++] = Math.min(p0[1], p1[1]);
      treads[ti++] = Math.max(p0[0], p1[0]);
      treads[ti++] = Math.max(p0[1], p1[1]);
      treads[ti++] = top;
    };
    const TREAD_D = STAIR_RUN / TREADS;
    for (let i = 0; i < TREADS; i++) {
      // Flight 1 (lane A): departs at u=0, climbs toward the landing.
      box(i * TREAD_D, (i + 1) * TREAD_D, 0, LANE_W, y0 + (i + 1) * riser);
    }
    // Landing: spans both lanes at half height.
    box(STAIR_RUN, STAIR_D, 0, STAIR_W, y0 + rise / 2);
    for (let j = 0; j < TREADS; j++) {
      // Flight 2 (lane B): climbs back toward u=0; the last tread's top is
      // the next slab's walking surface.
      box(
        STAIR_RUN - (j + 1) * TREAD_D,
        STAIR_RUN - j * TREAD_D,
        LANE_W + STAIR_GAP,
        STAIR_W,
        y0 + rise / 2 + (j + 1) * riser
      );
    }
  }

  // Railings: colliders the loaders register (invisible boxes) and the facade
  // draws. Three per slab hole (both sides + far edge; the near edge is the
  // floor-level access, open by design) plus one across the back of every
  // landing.
  const railings = [];
  const rail = (u0, u1, v0, v1, y0, y1) => {
    const p0 = pt(O, uDir, vDir, u0, v0);
    const p1 = pt(O, uDir, vDir, u1, v1);
    railings.push({
      minX: Math.min(p0[0], p1[0]),
      minZ: Math.min(p0[1], p1[1]),
      maxX: Math.max(p0[0], p1[0]),
      maxZ: Math.max(p0[1], p1[1]),
      y0,
      y1,
    });
  };
  for (let s = 0; s < K; s++) {
    const y0 = s === 0 ? FLOOR_Y : s * FLOOR_H;
    const landY = y0 + ((s + 1) * FLOOR_H - y0) / 2;
    rail(STAIR_D, STAIR_D + RAIL_T, 0, STAIR_W, landY, landY + RAIL_H);
  }
  for (let k = 1; k <= K; k++) {
    const y = k * FLOOR_H;
    rail(0, STAIR_D + STAIR_MARGIN, -STAIR_MARGIN - RAIL_T, -STAIR_MARGIN, y, y + RAIL_H);
    rail(0, STAIR_D + STAIR_MARGIN, STAIR_W + STAIR_MARGIN, STAIR_W + STAIR_MARGIN + RAIL_T, y, y + RAIL_H);
    rail(STAIR_D + STAIR_MARGIN, STAIR_D + STAIR_MARGIN + RAIL_T, -STAIR_MARGIN, STAIR_W + STAIR_MARGIN, y, y + RAIL_H);
  }

  const support = {
    outer: rings[0],
    holes: rings.length > 1 ? rings.slice(1) : [],
    lobbyY: FLOOR_Y,
    slabYs,
    opening,
    treads,
  };

  return {
    K,
    slabYs,
    capY,
    lobbyY: FLOOR_Y,
    frame: { uDir, vDir, O },
    opening,
    treads,
    railings,
    support,
  };
}

/** AABB of one ring as [minX, minZ, maxX, maxZ], or null when unusable. */
function ringBounds(ring) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let n = 0;
  for (const p of ring) {
    if (!isPt(p)) continue;
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minZ) minZ = p[1];
    if (p[1] > maxZ) maxZ = p[1];
    n++;
  }
  return n ? [minX, minZ, maxX, maxZ] : null;
}

/**
 * The x-spans of one ring at a given z, as sorted [x0, x1] pairs.
 *
 * Even-odd scanline: every edge that straddles the row contributes one x
 * crossing, and sorting the crossings pairs them into inside intervals. A
 * convex ring yields exactly one span; a footprint notched at this height
 * yields more, which is why this returns a list rather than one interval.
 * Horizontal edges never straddle a row and are skipped by the test.
 */
function rowSpans(ring, z) {
  const xs = [];
  for (let i = 0; i < ring.length - 1; i++) {
    const p0 = ring[i];
    const p1 = ring[i + 1];
    if (!isPt(p0) || !isPt(p1)) continue;
    const z0 = p0[1];
    const z1 = p1[1];
    if ((z0 <= z && z1 > z) || (z1 <= z && z0 > z)) {
      xs.push(p0[0] + ((z - z0) * (p1[0] - p0[0])) / (z1 - z0));
    }
  }
  if (xs.length < 2) return [];
  xs.sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i + 1 < xs.length; i += 2) out.push([xs[i], xs[i + 1]]);
  return out;
}

/** A rect as a closed ring, so rectFits can treat it as a hole. */
function rectRing(r) {
  return [
    [r.minX, r.minZ],
    [r.maxX, r.minZ],
    [r.maxX, r.maxZ],
    [r.minX, r.maxZ],
    [r.minX, r.minZ],
  ];
}

/**
 * Plan the ceiling fixtures of one storey: emissive luminaires on a lattice,
 * each with the pool of light it throws onto the floor below it.
 *
 * WHY THIS IS PLANNED AND NOT DRAWN AD HOC
 * Same reason as the stair: the fixture grid has to respect three things the
 * caller would otherwise have to re-derive — the footprint, its courtyard
 * holes, and the stairwell shaft (an open cut through every slab below the top
 * floor, where a luminaire would hang in mid-air). rectFits already answers
 * all three, so the shaft is simply appended to the hole list.
 *
 * Fixtures run in rows parallel to X at even z spacing, and every row's
 * fixtures are spread across the x-spans the footprint actually occupies at
 * that z (see rowSpans). Axis alignment keeps each fit test an exact AABB
 * comparison (the discipline the stair already follows), and rows read as a
 * lighting plan.
 *
 * WHY ROWS ARE MEASURED, NOT LATTICED OVER THE BOUNDING BOX
 * The bounding box is a bad sampling domain: OSM footprints are heavily rotated,
 * so a median building covers 0.46 of its own box and the worst cover 0.19.
 * Laying a box-centred lattice over it spends most of the grid on the empty
 * corners — on one measured 438 m² slab, 14 of 20 candidates were off the
 * footprint and the storey kept a single light. A row span is exact, so a
 * candidate is only ever generated where floor exists.
 *
 * The budget is spent by counting, not by guessing: how many fixtures a row
 * holds depends on the footprint's shape at that z, so the row count is thinned
 * by one common factor only after counting what the rows really hold.
 *
 * A tight room can still refuse every candidate — clearance can eat a short row
 * whole — so the keep-out steps down until something lands. The pool shrinks by
 * the same factor, which is what keeps its overhang inside the margin at every
 * setting (see LIGHT_MARGIN).
 *
 * @param {number[][][]} rings  footprint rings: [outer, ...courtyards]
 * @param {{minX:number,minZ:number,maxX:number,maxZ:number}|null} blocked
 *   a rect that is not ceiling — the stairwell shaft, on every storey whose
 *   ceiling is a slab. Null for the cap ceiling (which has no hole) and for
 *   single-storey lobbies.
 * @param {number} floorY  the storey's walking surface (for the pool)
 * @param {number} ceilY   the storey's ceiling underside
 * @param {function(): number} rand  the building's deterministic PRNG
 * @returns {{x:number,z:number,w:number,d:number,poolW:number,poolD:number}[]}
 *   fixtures in lattice order, each with the rect of light it throws
 */
export function planLights(rings, blocked, floorY, ceilY, rand) {
  const outer = rings && rings[0];
  if (!Array.isArray(outer) || outer.length < 4) return [];
  const b = ringBounds(outer);
  if (!b) return [];
  // A storey needs headroom to be worth lighting, and the fixture must sit
  // below the ceiling without reaching the floor.
  if (ceilY - floorY < 1.5) return [];

  const holes = blocked ? rings.concat([rectRing(blocked)]) : rings;
  const alongX = rand() < 0.5;
  const w = alongX ? LUMINAIRE_W : LUMINAIRE_D;
  const d = alongX ? LUMINAIRE_D : LUMINAIRE_W;

  // Only the box's depth is still consulted, to pitch the rows across it. Its
  // width is not: that was the bug — see the note above.
  const D = b[3] - b[1];
  const cz = b[1] + D / 2;

  /**
   * Fixture x positions in one row at z, at a given keep-out.
   *
   * Each span is cut into LIGHT_CELL-wide cells and a fixture goes at the
   * centre of each. Cell centres rather than cell endpoints is deliberate, and
   * it is what keeps a diagonal building lit: a footprint edge is slanted, so a
   * fixture bolted to the end of a span has its expanded rect straddling the
   * slant and fails rectFits, while the same fixture one cell further in is
   * clear. It is also how a real lighting plan looks — luminaires are not fixed
   * to the wall.
   *
   * The 1 mm guard on the inset is load-bearing: without it a fixture lands
   * exactly `margin` inside a straight wall and its expanded rect lands exactly
   * *on* the boundary, where pointInRing has no defined answer.
   */
  const rowXs = (z, margin) => {
    const ins = margin + w / 2 + 1e-3;
    const out = [];
    for (const [x0, x1] of rowSpans(outer, z)) {
      const lo = x0 + ins;
      const len = x1 - ins - lo;
      if (len < 0) continue;
      const n = Math.max(1, Math.round(len / LIGHT_CELL));
      for (let ix = 0; ix < n; ix++) out.push(lo + ((ix + 0.5) * len) / n);
    }
    return out;
  };

  const rowAt = (iz, rowsN) => cz + (iz - (rowsN - 1) / 2) * (D / rowsN);

  // Target spacing first, budget second: a room is lit at LIGHT_CELL whatever
  // its size, and only a storey too big for the budget is thinned — by one
  // common factor on the row count, so rows stay evenly pitched. Whole counts
  // throughout, so every fixture lands on the same grid on every machine (no
  // randomness beyond the storey's orientation). Counting rather than deriving
  // from the bounding box is what makes the thin factor honest: the row count
  // is only thinned once the rows have been asked how much they hold.
  let rows = Math.max(1, Math.round(D / LIGHT_CELL));
  const countRows = (rowsN) => {
    let n = 0;
    for (let iz = 0; iz < rowsN; iz++) n += rowXs(rowAt(iz, rowsN), LIGHT_MARGIN).length;
    return n;
  };
  const held = countRows(rows);
  if (held > LIGHT_MAX) {
    rows = Math.max(1, Math.round(rows / Math.sqrt(held / LIGHT_MAX)));
  }

  /** One pass over the rows at a given keep-out; [] when nothing fits. */
  const pass = (margin) => {
    // The pool's overhang scales with the margin, so it always stays inside
    // the rect that was just proven clear (see LIGHT_MARGIN).
    const poolScale = 1 + (POOL_SCALE - 1) * (margin / LIGHT_MARGIN);
    const out = [];
    for (let iz = 0; iz < rows; iz++) {
      const z = rowAt(iz, rows);
      for (const x of rowXs(z, margin)) {
        // The fit test runs on the fixture expanded by the keep-out, so a
        // fixture that passes is guaranteed clearance from every wall, and its
        // pool — strictly inside that rect — needs no test of its own.
        if (!rectFits(x - w / 2 - margin, z - d / 2 - margin, x + w / 2 + margin, z + d / 2 + margin, holes)) {
          continue;
        }
        out.push({ x, z, w, d, poolW: w * poolScale, poolD: d * poolScale });
      }
    }
    return out;
  };

  // A tight room can refuse every candidate at the full keep-out, so the margin
  // steps down until something lands. The last rung only keeps the fixture
  // itself inside the footprint — a dim room with one light beats a dark one.
  for (const margin of [LIGHT_MARGIN, LIGHT_MARGIN * 0.4, LIGHT_MARGIN * 0.18]) {
    const out = pass(margin);
    if (out.length) return out;
  }
  return [];
}

/** World [x, z] of a point in one plan's stair frame: O + uDir*u + vDir*v. */
export function stairPoint(plan, u, v) {
  const { uDir, vDir, O } = plan.frame;
  return [O[0] + uDir[0] * u + vDir[0] * v, O[1] + uDir[1] * u + vDir[1] * v];
}

/**
 * Support record for an enterable building that keeps the single-storey lobby
 * (no interior plan): the lobby floor is still a surface worth standing on.
 */
export function lobbySupport(b) {
  const rings = b.rings;
  return {
    outer: rings[0],
    holes: rings.length > 1 ? rings.slice(1) : [],
    lobbyY: FLOOR_Y,
    slabYs: [],
    opening: null,
    treads: new Float64Array(0),
  };
}