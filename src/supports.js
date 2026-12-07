import { pointInRing } from './interior.js';

/**
 * Supports: where the player's feet are.
 *
 * WHY THIS IS NOT MORE COLLIDERS
 * solids.js answers "can I be here?" (push out of walls). Standing is the
 * opposite question — "what am I on?" — and it has the opposite shape: a
 * surface the player is allowed to overlap. Treads, slabs and the lobby floor
 * are registered here as walkable heights and queried once per frame at the
 * player's position; the controller eases its feet toward whatever comes back
 * (see player.setGround). Walls stay walls, floors become floors.
 *
 * THE REGISTRY FOLLOWS RESIDENCY
 * Records are added by the loaders when a building's mesh is built and removed
 * by tag when the chunk is evicted — the same lifetime as the prisms in
 * solids.js, so the two can never disagree about what is resident.
 *
 * THE QUERY
 * query(x, z, feetY, stepUp) returns the highest walkable surface at (x, z)
 * that the feet could reach: at or below feetY + stepUp. The street (y = 0)
 * is the floor of last resort, so an unregistered point always answers 0.
 * stepUp (~0.55 m) is what makes stairs work without any stair-specific code
 * in the controller: a 0.17 m riser is always within reach, so walking into a
 * flight simply raises the answer, and walking off a slab edge simply lowers
 * it. The controller's easing turns that into the climb.
 *
 * Per record the query is one bounding-box test in the common case; only the
 * building the player is actually inside pays for point-in-ring tests and the
 * tread scan — a few hundred cheap operations per frame for the whole city.
 */
export function createSupports() {
  /** @type {object[]} */
  const records = [];

  const api = {
    get count() {
      return records.length;
    },

    /**
     * Register one building's walkable surfaces.
     * @param {object} rec {tag, outer, holes, lobbyY, slabYs, opening, treads}
     *   — src/interior.js plan.support (or lobbySupport), plus the tag that
     *   ties the record's lifetime to a chunk or block load.
     */
    addBuilding(rec) {
      if (!rec || !Array.isArray(rec.outer) || rec.outer.length < 4) return null;
      // Broad-phase box, computed once at registration: the query never
      // touches the rings until the player is actually inside.
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of rec.outer) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
      const record = {
        tag: rec.tag,
        minX,
        maxX,
        minZ,
        maxZ,
        outer: rec.outer,
        holes: rec.holes || [],
        lobbyY: rec.lobbyY != null ? rec.lobbyY : 0,
        slabYs: rec.slabYs || [],
        opening: rec.opening || null,
        treads: rec.treads || new Float64Array(0),
      };
      records.push(record);
      return record;
    },

    /** Drop every record with a tag (chunk eviction / block unload). */
    removeByTag(tag) {
      for (let i = records.length - 1; i >= 0; i--) {
        if (records[i].tag === tag) records.splice(i, 1);
      }
    },

    clear() {
      records.length = 0;
    },

    /**
     * Highest reachable walkable surface under (x, z).
     * @param {number} feetY  current foot height; surfaces above
     *   feetY + stepUp are out of reach and ignored.
     * @param {number} stepUp  max riser the feet can take in one step.
     * @returns {number} the support height (0 = street).
     */
    query(x, z, feetY, stepUp = 0.55) {
      let best = 0;
      const lim = feetY + stepUp;
      for (const r of records) {
        if (x < r.minX || x > r.maxX || z < r.minZ || z > r.maxZ) continue;

        if (pointInRing(x, z, r.outer)) {
          let inHole = false;
          for (const h of r.holes) {
            if (pointInRing(x, z, h)) {
              inHole = true;
              break;
            }
          }
          if (!inHole) {
            if (r.lobbyY <= lim && r.lobbyY > best) best = r.lobbyY;
            const o = r.opening;
            const inOpening =
              o != null && x >= o.minX && x <= o.maxX && z >= o.minZ && z <= o.maxZ;
            if (!inOpening) {
              for (const y of r.slabYs) {
                if (y > lim) break; // slabYs ascend
                if (y > best) best = y;
              }
            }
          }
        }

        const t = r.treads;
        for (let i = 0; i < t.length; i += 5) {
          if (x < t[i] || x > t[i + 2] || z < t[i + 1] || z > t[i + 3]) continue;
          const y = t[i + 4];
          if (y <= lim && y > best) best = y;
        }
      }
      return best;
    },
  };

  return api;
}