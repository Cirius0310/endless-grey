/**
 * Chunk grid — the spatial unit the city streams in.
 *
 * WHY THIS FILE IS PURE DATA
 * A chunk grid is the one piece of the streaming step that two very different
 * programs have to agree on byte for byte: the runtime (which decides what to
 * load as you walk) and scripts/fetch-block.js (which decides which tile a
 * building is written into, offline). If they compute membership differently,
 * the failure is invisible and awful — a building lands in tile A, the runtime
 * puts it in chunk B, and it either never appears or appears twice. So the
 * assignment rule lives here, in one place, and the fetcher imports it
 * (exactly as it already imports geo.js for the projection).
 *
 * No three.js, no DOM: unit-testable in plain node, same as geo.js.
 *
 * THE GRID
 * An axis-aligned lattice over world XZ, anchored at the world origin — not at
 * the player, and not at the asset's bbox. Anchoring matters: a grid that
 * follows the player would re-key every chunk on every step and thrash the
 * resident set, while an asset-relative grid would slide when a second asset
 * with a different extent is loaded. The origin anchor is stable forever, and
 * because the world frame (src/geo.js) is itself origin-anchored, chunk (0,0)
 * is the chunk containing the frame origin — the Empire State Building in the
 * spike data, which is a landmark you can check by eye.
 *
 * WHICH CHUNK OWNS A BUILDING
 * The chunk containing the footprint's bounding-box **centroid**. Not "every
 * chunk it overlaps": a building drawn into four chunks would be extruded and
 * merged four times, and a courtyard building straddling a line would z-fight
 * with itself. One building, one chunk, one copy of the geometry.
 *
 * The consequence is that a chunk's geometry can stick out past its own rect
 * by up to one building. That is why residency is tested against each chunk's
 * **content bounds** (the union of its buildings' footprints) rather than its
 * lattice rect: the overhang is accounted for, so a building whose far half is
 * next to you is resident even though its owner chunk's centre is 80 m away.
 */

/** Streaming tunables. Every one of these is reachable at runtime (see console). */
export const CHUNK_DEFAULTS = {
  /** Metres per chunk edge. 128 m ≈ one and a half Manhattan city blocks. */
  size: 128,
  /**
   * Content within this distance becomes resident. 420 m sits just past the
   * fog's far plane (WORLD.fogFar = 380), so a chunk is always complete before
   * any of it is visible — the pop-in happens in fully-fogged black.
   */
  loadRadius: 420,
  /**
   * A resident chunk is only dropped beyond this. The 100 m gap to loadRadius
   * is the hysteresis band: walking back and forth across a boundary cannot
   * thrash load/unload, because the chunk you just dropped is still inside the
   * keep radius. 100 m ≈ 18 s of sprinting, so even pacing across the line is
   * safe.
   */
  unloadRadius: 520,
  /** Per-frame ceiling on extrude+merge work, so a teleport cannot stall a frame. */
  buildBudgetMs: 6,
  /** Concurrent tile fetches. Enough to fill the resident set, few enough not to saturate. */
  maxFetches: 6,
};

/** `cx,cz` -> a Map key. Strings beat packed ints here: this is debugged a lot. */
export function chunkKey(cx, cz) {
  return `${cx},${cz}`;
}

/** Inverse of chunkKey. Returns null for anything that is not a chunk key. */
export function parseChunkKey(key) {
  const i = String(key).indexOf(',');
  if (i < 0) return null;
  const cx = Number(key.slice(0, i));
  const cz = Number(key.slice(i + 1));
  return Number.isInteger(cx) && Number.isInteger(cz) ? { cx, cz } : null;
}

/**
 * Create a chunk grid.
 *
 * @param {number} [size] metres per chunk edge
 */
export function createChunkGrid(size = CHUNK_DEFAULTS.size) {
  const s = Number(size);
  if (!Number.isFinite(s) || s <= 0) {
    throw new Error(`createChunkGrid: size must be a positive number (got ${size})`);
  }

  return {
    size: s,

    /** Lattice coords of the chunk containing a world point. */
    indexAt(x, z) {
      return { cx: Math.floor(x / s), cz: Math.floor(z / s) };
    },

    /** Map key of the chunk containing a world point. */
    keyAt(x, z) {
      const { cx, cz } = this.indexAt(x, z);
      return chunkKey(cx, cz);
    },

    /** Map key of a lattice cell. */
    key(cx, cz) {
      return chunkKey(cx, cz);
    },

    /** Lattice rect of a cell, in world metres. Half-open at max (x+size). */
    rectOf(cx, cz) {
      return { minX: cx * s, maxX: (cx + 1) * s, minZ: cz * s, maxZ: (cz + 1) * s };
    },

    /** World-space centre of a cell. */
    centerOf(cx, cz) {
      return [(cx + 0.5) * s, (cz + 0.5) * s];
    },
  };
}

/**
 * Bounding box of a footprint's rings, in world metres.
 *
 * All rings, not just the outer one: holes are inside the outer contour by
 * definition, so including them cannot widen the box, and a malformed asset
 * whose "hole" is actually outside it is exactly the kind of thing that should
 * show up in a chunk's content bounds rather than vanish.
 *
 * @param {number[][][]} rings  [[x,z], ...] per ring
 * @returns {{minX:number,maxX:number,minZ:number,maxZ:number}|null}
 */
export function boundsOfRings(rings) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const ring of rings || []) {
    for (const p of ring || []) {
      if (!p) continue;
      const [x, z] = p;
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, maxX, minZ, maxZ };
}

/**
 * The one membership rule. Both the runtime and the offline tile splitter call
 * this, which is the whole reason it is a named export.
 *
 * @param {{rings: number[][][]}} building
 * @param {ReturnType<typeof createChunkGrid>} grid
 * @returns {string|null} chunk key, or null if the footprint is unusable
 */
export function chunkOfBuilding(building, grid) {
  const b = boundsOfRings(building.rings);
  if (!b) return null;
  return grid.keyAt((b.minX + b.maxX) * 0.5, (b.minZ + b.maxZ) * 0.5);
}

/** Union of two rects, or whichever one is non-null. */
export function unionBounds(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return {
    minX: Math.min(a.minX, b.minX),
    maxX: Math.max(a.maxX, b.maxX),
    minZ: Math.min(a.minZ, b.minZ),
    maxZ: Math.max(a.maxZ, b.maxZ),
  };
}

/**
 * Distance from a point to a rect: 0 when the point is inside, otherwise the
 * distance to the nearest point on the boundary.
 *
 * This is the residency metric, and "to the rect, not to the centre" is the
 * part that matters — a 128 m chunk's centre is 90 m from its own corner, so a
 * centre-distance test would load and unload chunks the player is standing
 * inside of.
 */
export function distanceToRect(px, pz, rect) {
  if (!rect) return Infinity;
  const dx = Math.max(rect.minX - px, 0, px - rect.maxX);
  const dz = Math.max(rect.minZ - pz, 0, pz - rect.maxZ);
  return Math.hypot(dx, dz);
}

/**
 * Partition buildings into chunks.
 *
 * Returns a Map keyed by chunk key. Chunks with no buildings are absent — an
 * empty cell has nothing to draw and nothing to collide with, so it should not
 * occupy a slot in the resident set. (A tileset index may still list an empty
 * tile for completeness; the loader skips those.)
 *
 * @param {object[]} buildings  asset records with `.rings`
 * @param {ReturnType<typeof createChunkGrid>} grid
 * @returns {Map<string, {key:string,cx:number,cz:number,buildings:object[],bounds:object,skipped:number}>}
 */
export function assignBuildings(buildings, grid) {
  const chunks = new Map();

  for (const b of buildings || []) {
    const key = chunkOfBuilding(b, grid);
    if (!key) continue; // unusable footprint: counted by the caller, not here

    let chunk = chunks.get(key);
    if (!chunk) {
      const { cx, cz } = parseChunkKey(key);
      chunk = { key, cx, cz, buildings: [], bounds: null, skipped: 0 };
      chunks.set(key, chunk);
    }
    chunk.buildings.push(b);
    chunk.bounds = unionBounds(chunk.bounds, boundsOfRings(b.rings));
  }

  return chunks;
}