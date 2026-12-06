import * as THREE from 'three';

/**
 * Static solids: the controller's idea of a wall.
 *
 * Two collider kinds share one broad phase:
 *
 *   box   — an XZ AABB, resolved circle-vs-AABB. Cheap, exact for the test
 *           boxes and for anything genuinely axis-aligned.
 *   prism — an arbitrary polygon footprint extruded over a Y range, resolved
 *           circle-vs-edge-segment against every side of the ring.
 *
 * WHY PRISMS AND NOT ONE AABB PER BUILDING
 * Real city footprints are not rectangles: L-shapes, courtyards, diagonals.
 * Wrapping one in an AABB makes the player collide with *empty air* at the
 * notch of an L, and lets them clip into the real wall wherever a facade runs
 * diagonally to the grid. Resolving against the footprint's own edges is
 * correct for any shape — convex or concave — because a building is only ever
 * approached from outside, so its boundary is the whole collision surface.
 *
 * The footprint's bounding box is still computed and stored, and it runs first
 * as a broad phase: 145 buildings cost one box test each, and only the handful
 * the player is actually touching pay for edge iteration.
 *
 * VERTICALITY IS REPRESENTED BUT NOT YET USED
 * Every collider carries yMin/yMax, and `resolve` accepts an optional player
 * Y span. Today the controller has no gravity, so the span defaults to
 * "everything", which reproduces the old behaviour exactly. When floors,
 * stairs and jumping land, the controller passes its real span and upper
 * storeys simply stop colliding — no second collider system, no rewrite.
 */
export function createSolids(scene) {
  const colliders = [];
  const meshes = [];
  const material = new THREE.MeshLambertMaterial({ color: 0x8a8a8a });
  // Cast from every face so the shadow depth map stores the FIRST surface the
  // light hits on each ray (nearest depth wins the depth test). With the
  // default BackSide pass the map holds the exit face instead, and where a
  // caster meets the ground that exit point converges onto the receiver: the
  // depth margin collapses and the contact breaks into a detached lit seam.
  // See the bias/normalBias notes in lighting.js.
  material.shadowSide = THREE.DoubleSide;
  // Solids cast but do not RECEIVE shadows. A caster's lit face is coplanar
  // with its own texels in the map, so its PCF taps compare depth against
  // itself and the per-pixel rotated Vogel disk averages that equality into
  // a woven dither; no bias removes it (equality is exact), and normalBias
  // re-opens the contact seam. Only the ground receives, where the first-hit
  // map has a metres-wide margin at every contact.

  const api = {
    get count() {
      return colliders.length;
    },

    /**
     * Add a static box: centre (cx, cz), footprint w × d, visual height h.
     * Returns the collider record.
     */
    addBox(cx, cz, w, d, h = 3) {
      const collider = {
        kind: 'box',
        minX: cx - w / 2,
        maxX: cx + w / 2,
        minZ: cz - d / 2,
        maxZ: cz + d / 2,
        yMin: 0,
        yMax: h,
      };
      colliders.push(collider);
      const geo = new THREE.BoxGeometry(w, h, d);
      const mesh = new THREE.Mesh(geo, material);
      mesh.position.set(cx, h / 2, cz);
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      mesh.updateMatrix();
      mesh.matrixAutoUpdate = false;
      scene.add(mesh);
      meshes.push(mesh);
      return collider;
    },

    /**
     * Add an arbitrary-footprint solid: a polygon prism for collision.
     *
     * @param {number[][][]} rings  rings of [x, z]; rings[0] is the outer
     *   contour, any further rings are holes. Holes are deliberately ignored
     *   for collision — a courtyard's inner edge is a wall you can stand
     *   against, and treating it as a separate loop is what makes the player
     *   collide with it correctly. Only the outer contour bounds the volume.
     * @param {number} height  extrusion height in metres (yMin=0 .. yMax=height)
     * @param {{yMin?: number, yMax?: number}} [opts]  override the Y range,
     *   e.g. for a floor slab or a mezzanine.
     * @returns {object} the collider record
     */
    addPrism(rings, height, opts = {}) {
      // Accept either a list of rings or a single bare ring. The asset format
      // stores `rings: [outer, ...holes]`, but a caller holding one footprint
      // naturally passes the ring itself — and a silent `null` for that
      // mistake is worse than an error, because the building simply stops
      // colliding and nothing says so. Distinguish by shape: a ring's first
      // element is a number, a ring list's first element is an array.
      let ringList = rings;
      if (Array.isArray(rings) && Array.isArray(rings[0]) && typeof rings[0][0] === 'number') {
        ringList = [rings];
      }

      const outer = ringList && ringList[0];
      if (!outer || outer.length < 3) return null;

      // Flat edge list: [ax, az, bx, bz, ...]. One allocation, no per-edge
      // object, so the hot loop stays predictable for the GC.
      const edges = new Float64Array((outer.length - 1) * 4);
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;

      for (let i = 0, e = 0; i < outer.length - 1; i++) {
        const [ax, az] = outer[i];
        const [bx, bz] = outer[i + 1];
        edges[e++] = ax;
        edges[e++] = az;
        edges[e++] = bx;
        edges[e++] = bz;
        if (ax < minX) minX = ax;
        if (ax > maxX) maxX = ax;
        if (az < minZ) minZ = az;
        if (az > maxZ) maxZ = az;
      }

      const collider = {
        kind: 'prism',
        tag: opts.tag || 'block',
        minX,
        maxX,
        minZ,
        maxZ,
        yMin: opts.yMin != null ? opts.yMin : 0,
        yMax: opts.yMax != null ? opts.yMax : height,
        edges,
        // Cached XY of the centroid: only consulted on the rare "player is
        // inside the polygon" branch, never in the common case.
        cx: (minX + maxX) * 0.5,
        cz: (minZ + maxZ) * 0.5,
      };
      colliders.push(collider);
      return collider;
    },

    /**
     * Remove every collider carrying a tag, leaving the rest alone. Blocks are
     * tagged so reloading or unloading one never disturbs the hand-placed test
     * boxes — the two lifetimes are genuinely different.
     */
    clearBlock(tag = 'block') {
      for (let i = colliders.length - 1; i >= 0; i--) {
        if (colliders[i].tag === tag) colliders.splice(i, 1);
      }
    },

    clear() {
      for (const m of meshes) {
        scene.remove(m);
        m.geometry.dispose();
      }
      meshes.length = 0;
      colliders.length = 0;
    },

    /**
     * Push a circle (the player, radius r at pos.x/pos.z) out of every collider.
     * Position-only resolution: velocity is untouched, so moving diagonally
     * into a wall cancels only the normal component each frame — which is
     * exactly wall-sliding. Two passes settle corners and adjacent volumes.
     *
     * @param {{x: number, z: number}} pos  mutated in place
     * @param {number} radius  player radius in metres
     * @param {{yMin?: number, yMax?: number}} [ySpan]  the player's vertical
     *   extent. Colliders whose [yMin, yMax] do not overlap it are skipped.
     *   Omitted today (no gravity); this is the hook verticality will use.
     */
    resolve(pos, radius, ySpan) {
      if (!colliders.length) return;
      const lo = ySpan ? ySpan.yMin : -Infinity;
      const hi = ySpan ? ySpan.yMax : Infinity;

      for (let pass = 0; pass < 2; pass++) {
        for (const c of colliders) {
          // Vertical filter: stand on a roof and the lobby below stops mattering.
          if (c.yMax <= lo || c.yMin >= hi) continue;

          // Broad phase: one box test rejects everything the player is not
          // touching, which is all but a handful of the city.
          if (
            pos.x < c.minX - radius ||
            pos.x > c.maxX + radius ||
            pos.z < c.minZ - radius ||
            pos.z > c.maxZ + radius
          ) {
            continue;
          }

          if (c.kind === 'box') resolveBox(pos, radius, c);
          else resolvePrism(pos, radius, c);
        }
      }
    },
    /**
     * Force a position out of whatever contains it, ignoring the radius test.
     *
     * WHY THIS EXISTS
     * Prism collision resolves against a building's *boundary*, which is the
     * correct model for walking a city — you only ever approach a building from
     * outside. The consequence is that a building is a hollow shell as far as
     * the collider is concerned: a player standing 50 m inside the Empire State
     * Building is not "colliding" with anything, because every wall is further
     * away than the player radius. `resolve` correctly does nothing.
     *
     * That is fine until something puts the player inside: a spawn point that
     * lands on a footprint, a tunnelled frame, a teleport. `escape` walks to the
     * nearest wall and steps out through it, so recovery is one call instead of
     * "walk around until you find a door".
     *
     * @returns {boolean} true if the position was moved
     */
    escape(pos, radius) {
      let moved = false;
      for (const c of colliders) {
        if (c.kind === 'box') {
          if (pos.x > c.minX && pos.x < c.maxX && pos.z > c.minZ && pos.z < c.maxZ) {
            const left = pos.x - c.minX;
            const right = c.maxX - pos.x;
            const back = pos.z - c.minZ;
            const front = c.maxZ - pos.z;
            const min = Math.min(left, right, back, front);
            if (min === left) pos.x = c.minX - radius;
            else if (min === right) pos.x = c.maxX + radius;
            else if (min === back) pos.z = c.minZ - radius;
            else pos.z = c.maxZ + radius;
            moved = true;
          }
          continue;
        }

        if (!pointInPolygon(pos.x, pos.z, c)) continue;

        // Nearest edge, then step out along the outward direction from the
        // centroid. The centroid is a good enough outward reference for the
        // footprints cities are made of; a strongly concave ring could in
        // principle pick a diagonal, which is why this is recovery and not the
        // primary resolution path.
        const edges = c.edges;
        let bestD2 = Infinity;
        let bestX = 0;
        let bestZ = 0;
        for (let i = 0; i < edges.length; i += 4) {
          const ax = edges[i];
          const az = edges[i + 1];
          const dx = edges[i + 2] - ax;
          const dz = edges[i + 3] - az;
          const len2 = dx * dx + dz * dz;
          let t = 0;
          if (len2 > 0) {
            t = ((pos.x - ax) * dx + (pos.z - az) * dz) / len2;
            if (t < 0) t = 0;
            else if (t > 1) t = 1;
          }
          const qx = ax + t * dx;
          const qz = az + t * dz;
          const d2 = (pos.x - qx) ** 2 + (pos.z - qz) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestX = qx;
            bestZ = qz;
          }
        }

        let ox = bestX - c.cx;
        let oz = bestZ - c.cz;
        const l = Math.hypot(ox, oz) || 1;
        ox /= l;
        oz /= l;
        pos.x = bestX + ox * radius;
        pos.z = bestZ + oz * radius;
        moved = true;
      }
      return moved;
    },
  };

  /** Circle vs axis-aligned box, with inside-escape along least penetration. */
  function resolveBox(pos, radius, c) {
    const qx = Math.min(Math.max(pos.x, c.minX), c.maxX);
    const qz = Math.min(Math.max(pos.z, c.minZ), c.maxZ);
    const dx = pos.x - qx;
    const dz = pos.z - qz;
    const d2 = dx * dx + dz * dz;
    if (d2 >= radius * radius) return;
    if (d2 > 1e-9) {
      const d = Math.sqrt(d2);
      const push = (radius - d) / d;
      pos.x += dx * push;
      pos.z += dz * push;
    } else {
      // Centre inside the box: escape along the axis of least penetration.
      const left = pos.x - c.minX;
      const right = c.maxX - pos.x;
      const back = pos.z - c.minZ;
      const front = c.maxZ - pos.z;
      const min = Math.min(left, right, back, front);
      if (min === left) pos.x = c.minX - radius;
      else if (min === right) pos.x = c.maxX + radius;
      else if (min === back) pos.z = c.minZ - radius;
      else pos.z = c.maxZ + radius;
    }
  }

  /**
   * Circle vs polygon boundary.
   *
   * Finds the closest point on the nearest edge. Outside the polygon, pushing
   * away from that point is the correct and complete response. Inside — which
   * should not happen, but spawn points and tunnelling make it happen — the
   * same push would drive the player *deeper*, so that case is detected with a
   * ray cast and answered by pushing toward the nearest edge instead, i.e. out
   * through the closest wall. Mirrors the AABB inside-escape branch.
   */
  function resolvePrism(pos, radius, c) {
    const edges = c.edges;
    let bestD2 = Infinity;
    let bestX = 0;
    let bestZ = 0;

    for (let i = 0; i < edges.length; i += 4) {
      const ax = edges[i];
      const az = edges[i + 1];
      const bx = edges[i + 2];
      const bz = edges[i + 3];
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz;

      // Clamp the projection parameter to the segment: a circle must not be
      // pushed by the *infinite line* through an edge, or corners behave
      // wrongly and adjacent walls fight each other.
      let t = 0;
      if (len2 > 0) {
        t = ((pos.x - ax) * dx + (pos.z - az) * dz) / len2;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
      }
      const qx = ax + t * dx;
      const qz = az + t * dz;
      const ex = pos.x - qx;
      const ez = pos.z - qz;
      const d2 = ex * ex + ez * ez;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestX = qx;
        bestZ = qz;
      }
    }

    if (bestD2 >= radius * radius) return;

    const d = Math.sqrt(bestD2);
    if (d > 1e-9) {
      if (pointInPolygon(pos.x, pos.z, c)) {
        // Inside: exit through the nearest wall rather than deeper in.
        const push = (radius + d) / d;
        pos.x = bestX - (pos.x - bestX) * push;
        pos.z = bestZ - (pos.z - bestZ) * push;
      } else {
        const push = (radius - d) / d;
        pos.x += (pos.x - bestX) * push;
        pos.z += (pos.z - bestZ) * push;
      }
    } else {
      // Exactly on an edge: nudge away from the centroid.
      let ox = pos.x - c.cx;
      let oz = pos.z - c.cz;
      const l = Math.hypot(ox, oz) || 1;
      ox /= l;
      oz /= l;
      pos.x = bestX + ox * radius;
      pos.z = bestZ + oz * radius;
    }
  }

  /** Even-odd ray cast. Only ever runs when a collision is already happening. */
  function pointInPolygon(x, z, c) {
    const edges = c.edges;
    let inside = false;
    for (let i = 0; i < edges.length; i += 4) {
      const ax = edges[i];
      const az = edges[i + 1];
      const bx = edges[i + 2];
      const bz = edges[i + 3];
      if (az > z !== bz > z) {
        const t = (z - az) / (bz - az);
        if (x < ax + t * (bx - ax)) inside = !inside;
      }
    }
    return inside;
  }

  return api;
}