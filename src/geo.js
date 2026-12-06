/**
 * World frame — the contract every city asset, collider and shader obeys.
 *
 * WHY THIS FILE EXISTS
 * A city "based on a real city" has a real coordinate system attached to it
 * (latitude/longitude). Deciding how that maps onto the renderer's axes is a
 * one-line change now and a rewrite later, because it leaks into: every asset
 * origin, every collider, the shadow-camera fit, the streaming tile grid and
 * the fog range. So it is written down once, here, and nothing else may
 * invent its own conversion.
 *
 * THE FRAME
 *   - 1 world unit = 1 metre, everywhere. No exceptions, no "cm" fudges.
 *   - Y is up (three.js convention). Ground is the Y=0 plane.
 *   - Origin: the frame's `lat0`/`lon0`, mapped to world (0, 0, 0).
 *   - +X = geographic East.
 *   - -Z = geographic North. Chosen so that "look down -Z" is "face north",
 *     which keeps yaw intuitive: yaw 0 = north, +90° = east.
 *   - Right-handed, so +Y up with +X east and -Z north is consistent with
 *     three.js's default camera basis.
 *
 * THE PROJECTION
 * An equirectangular (lat/lon -> metres) projection about (lat0, lon0), using
 * the WGS84 ellipsoid's per-degree arc lengths evaluated at the midpoint
 * latitude (Seiner's formulas, accurate to roughly a centimetre over city
 * distances). This is deliberately NOT Web Mercator: Mercator scales distances
 * by 1/cos(latitude), so a Mercator-metre city is silently stretched — about
 * 1.28x at Lisbon, 1.32x at New York — which would make every real-world
 * distance in the game wrong and every footprint subtly non-rectangular.
 *
 * Valid over the scale of a city block or two (a few km). For anything larger
 * the correct tool is a real projection (UTM zone, or a local ENU frame per
 * tile); switch here and only here if that day comes.
 */

/** WGS84 semi-axes, metres. */
export const WGS84_A = 6378137.0;
export const WGS84_F = 1 / 298.257223563;

const DEG = Math.PI / 180;

/**
 * Metres of meridional arc per degree of latitude at latitude `latDeg`.
 * Seiner's series; error < 0.01 m pole-to-pole.
 */
export function metresPerDegLatitude(latDeg) {
  const p = latDeg * DEG;
  return (
    111132.92 -
    559.82 * Math.cos(2 * p) +
    1.175 * Math.cos(4 * p) -
    0.0023 * Math.cos(6 * p)
  );
}

/**
 * Metres of parallel arc per degree of longitude at latitude `latDeg`.
 * Shrinks to 0 at the poles, which is why the midpoint latitude matters.
 */
export function metresPerDegLongitude(latDeg) {
  const p = latDeg * DEG;
  return (
    111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p) + 0.118 * Math.cos(5 * p)
  );
}

/**
 * Create a frame. Pure data + pure functions; no three.js dependency, so this
 * is unit-testable in plain node and usable from the offline fetch scripts too.
 *
 * @param {{lat: number, lon: number}} origin geographic origin -> world (0,0,0)
 */
export function createFrame(origin) {
  if (!origin || !Number.isFinite(origin.lat) || !Number.isFinite(origin.lon)) {
    throw new Error('createFrame: origin needs finite {lat, lon}');
  }
  if (Math.abs(origin.lat) > 90) {
    throw new Error('createFrame: latitude out of range');
  }

  const lat0 = origin.lat;
  const lon0 = origin.lon;
  // Cache the scale factors at the origin latitude. Re-evaluating per point
  // would be marginally more accurate for very tall/large frames, but the
  // variation across a city block is far below the precision of OSM itself,
  // so a single pair of constants keeps the inverse exact and cheap.
  const mLat = metresPerDegLatitude(lat0);
  const mLon = metresPerDegLongitude(lat0);

  return {
    lat0,
    lon0,
    metresPerDegLatitude: mLat,
    metresPerDegLongitude: mLon,

    /** Geographic -> world XZ. Returns [x, z] in metres. */
    toWorld(lat, lon) {
      // Midpoint latitude for the parallel scale: negligible here, but free.
      const mid = (lat + lat0) * 0.5;
      const x = (lon - lon0) * metresPerDegLongitude(mid);
      const z = -(lat - lat0) * metresPerDegLatitude(mid);
      return [x, z];
    },

    /**
     * World XZ -> geographic. Returns [lat, lon] in degrees.
     *
     * `toWorld` scales the parallel by metres-per-degree at the *midpoint*
     * latitude, which is what keeps a few hundred metres of block undistorted.
     * Inverting that in closed form would mean solving a transcendental
     * equation, so instead this iterates the same expression to a fixed point:
     * the correction per pass is already ~1e-9 of a degree, so three passes
     * land at machine precision and the pair is a genuine inverse.
     *
     * Worth the ten lines. Anything that converts a collider or a streamed
     * chunk back to coordinates — a minimap, a data query, a debug overlay —
     * has to agree with the forward transform or the city drifts against
     * itself as you walk.
     */
    toGeo(x, z) {
      let lat = lat0 - z / mLat; // origin-scale seed
      let lon = lon0;
      for (let i = 0; i < 3; i++) {
        const mid = (lat + lat0) * 0.5;
        lat = lat0 - z / metresPerDegLatitude(mid);
        lon = lon0 + x / metresPerDegLongitude(mid);
      }
      return [lat, lon];
    },

    /**
     * Bounding box of a geographic rectangle, in world metres. Useful for
     * sizing a streaming tile grid from a lat/lon extent without transforming
     * every corner by hand.
     */
    boundsOf(latMin, lonMin, latMax, lonMax) {
      const [xMin, zMax] = this.toWorld(latMin, lonMin);
      const [xMax, zMin] = this.toWorld(latMax, lonMax);
      return { xMin, xMax, zMin, zMax };
    },
  };
}

/**
 * Default frame for the spike: Midtown Manhattan, with the origin on the
 * Empire State Building so the first block we render is a landmark we can
 * check by eye against reality.
 */
export const DEFAULT_ORIGIN = { lat: 40.74844, lon: -73.98566 };

/** The frame the runtime uses unless a block asset says otherwise. */
export const FRAME = createFrame(DEFAULT_ORIGIN);

// ---------------------------------------------------------------------------
// Polygon helpers — shared by the offline fetcher and (later) the loader.
// ---------------------------------------------------------------------------

/**
 * Signed area of a ring in XZ (shoelace). Positive = counter-clockwise when
 * viewed from +Y with our -Z-is-north axes. Used for winding normalisation
 * and for sanity-checking that a footprint is not degenerate.
 */
export function signedArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return a * 0.5;
}

/** Absolute footprint area in square metres. */
export function area(ring) {
  return Math.abs(signedArea(ring));
}

/**
 * Ensure the ring is closed (last point == first point) without adding a
 * duplicate when it already is. OSM ways are normally closed, but the closing
 * node is sometimes omitted in extracted data.
 *
 * @returns {boolean} true if a point was appended
 */
export function closeRing(ring) {
  if (ring.length < 3) return false;
  const [fx, fz] = ring[0];
  const [lx, lz] = ring[ring.length - 1];
  if (fx === lx && fz === lz) return false;
  ring.push([fx, fz]);
  return true;
}

/**
 * Force counter-clockwise winding (positive signed area in our axes).
 * Mutates and returns the ring. three.js expects outer contours CCW and holes
 * CW; getting this wrong yields inverted or missing faces.
 */
export function ensureCCW(ring) {
  if (signedArea(ring) < 0) ring.reverse();
  return ring;
}

/**
 * Douglas-Peucker simplification, perpendicular distance in metres.
 *
 * Buildings arrive with survey-accurate vertices; a facade does not need them.
 * Keeping the tolerance as a parameter (rather than hard-coding) lets the
 * fetch script sweep values and report the vertex/triangle saving, which is a
 * measurement the whole asset budget depends on.
 *
 * @param {number[][]} ring  open or closed ring of [x, z]
 * @param {number} tol       tolerance in metres
 * @returns {number[][]} simplified ring, still closed if the input was
 */
export function simplifyRing(ring, tol) {
  if (tol <= 0 || ring.length < 3) return ring.slice();
  const closed =
    ring.length > 1 &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1];

  // Run DP over the open polyline; the endpoints are pinned so a closed ring
  // keeps its seam, then re-close if needed.
  const pts = ring;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;

  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b <= a + 1) continue;
    const [ax, az] = pts[a];
    const [bx, bz] = pts[b];
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz;
    let worst = -1;
    let worstD = 0;
    for (let i = a + 1; i < b; i++) {
      const [px, pz] = pts[i];
      let d;
      if (len2 === 0) {
        d = Math.hypot(px - ax, pz - az);
      } else {
        // Perpendicular distance to the segment, clamped to the segment.
        const t = ((px - ax) * dx + (pz - az) * dz) / len2;
        const cx = ax + t * dx;
        const cz = az + t * dz;
        d = Math.hypot(px - cx, pz - cz);
      }
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    if (worstD > tol) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }

  const out = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
  return closed && out.length > 1 ? closeAndReturn(out) : out;
}

function closeAndReturn(out) {
  const [fx, fz] = out[0];
  const [lx, lz] = out[out.length - 1];
  if (fx !== lx || fz !== lz) out.push([fx, fz]);
  return out;
}

/**
 * Drop consecutive duplicate points. OSM sometimes repeats a node when a way
 * changes tag mid-path; duplicates make degenerate triangles.
 */
export function dedupeRing(ring) {
  const out = [];
  for (const p of ring) {
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out;
}

/**
 * Resolve a building's height in metres from OSM tags.
 *
 * Precedence, and why:
 *   1. `height`      — a measured value; trust it over a floor count.
 *   2. `building:levels` × floorHeight — a surveyor's guess, better than none.
 *   3. DEFAULT_HEIGHT — the majority of unmapped buildings are 1-3 storeys.
 *
 * Tag values are messy in practice: "443.2", "443.2 m", "yes", "102". The
 * Empire State Building in the test data carries BOTH height=443.2 and
 * building:levels=102, which is exactly the kind of thing this function has to
 * survive rather than assume.
 */
export function resolveHeight(tags, floorHeight = 3.0, defaultHeight = 10) {
  const h = parseMetres(tags && tags.height);
  if (h != null && h > 0) return h;

  const levels = parseCount(tags && tags['building:levels']);
  if (levels != null && levels > 0) return levels * floorHeight;

  return defaultHeight;
}

/** Parse "443.2", "443.2 m", "12 m"; returns null for "yes"/garbage. */
export function parseMetres(v) {
  if (v == null) return null;
  const n = Number.parseFloat(String(v).replace(',', '.').replace(/[^\d.eE+-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Parse an integer-ish count; null for "yes"/garbage. */
export function parseCount(v) {
  if (v == null) return null;
  const n = Number.parseInt(String(v), 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * Round to centimetres. Keeps the emitted asset readable and diffable without
 * pretending to more precision than a float32 vertex attribute carries.
 *
 * NOTE: deliberately text, not a binary/quantised buffer. The spike's job is
 * to measure the shape and cost of this pipeline; a compact format built
 * before that is known just hides bugs. Quantised Int16 tiles are the right
 * answer for streaming, and they land with the streaming step.
 */
export function roundCm(n) {
  return Math.round(n * 100) / 100;
}