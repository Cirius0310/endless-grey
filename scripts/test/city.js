/**
 * The city data path: a real OpenStreetMap block in, footprints out, colliders
 * and geometry after that. src/geo.js (frame + heights), src/block.js (the
 * spike loader), src/facade.js (door planning, facade geometry) and the prism
 * colliders in src/solids.js.
 *
 * The spike block is real OSM data (Midtown Manhattan), fetched offline by
 * scripts/fetch-block.js and committed under assets/blocks/. These assertions
 * are what stop the data path rotting: if the loader, the projection or the
 * prism collider regresses, one of them fails here rather than showing up as
 * "the city looks wrong" much later.
 */
export default {
  group: 'city',
  define({ test, ev }) {
    test('block asset loads and reports its cost', async () => {
      const info = await ev(() => DEBUG.loadBlock('assets/blocks/midtown.json'));
      await ev(() => DEBUG.clearBlock());
      if (!info) return 'no info';
      return info.buildings > 100 && info.drawCalls === 1 && info.triangles > 1000 ? true : info;
    });

    test('block merges to a single draw call', async () => {
      // Inert since the WebGPU migration — no shadow pass reads castShadow (see
      // the shadows group) — but it is still the flag setShadows() owns, so the
      // guard that used to keep the cascade passes out of this number stays.
      await ev(() => DEBUG.setShadows(false));
      // Wait for a frame that reflects the scene as it is. drawCalls is zeroed
      // at the top of every animation frame (vendor/three.webgpu.js:5093), so
      // reading it straight after a mutation resolves measures whatever the last
      // completed frame drew — the scene as it was a moment ago. The render loop
      // re-registers its own callback before the page's, so the first rAF back
      // is already one full render later.
      const settledFrame = () =>
        ev(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      // Differential, not a ceiling: measure the scene with and without the
      // block and assert the block contributes exactly one draw call. The old
      // `total <= 3` counted WebGL's passes; under WebGPURenderer the sky /
      // background is its own draw, so the total reads 4 with nothing having
      // regressed. "One merged mesh = one draw call" is the structural claim,
      // and a difference is immune to how many other passes exist.
      await settledFrame();
      const without = await ev(() => __dev.renderer.info.render.drawCalls);
      await ev(() => DEBUG.loadBlock('assets/blocks/midtown.json'));
      await settledFrame();
      const withBlock = await ev(() => __dev.renderer.info.render.drawCalls);
      await ev(() => DEBUG.setShadows(true));
      await ev(() => DEBUG.clearBlock());
      // drawCalls, not calls: WebGPURenderer bumps info.render.calls once per
      // render() (vendor/three.webgpu.js:24314) and Info.reset() (:7413)
      // deliberately spares it — only dispose() zeroes it — so it is a monotonic
      // submit counter. drawCalls is the per-frame pair: cleared by autoReset
      // each animation frame (:5093), bumped per draw (:7384). Same switch
      // src/debug.js:45 made for stats().
      return withBlock - without === 1 ? true : { without, withBlock, delta: withBlock - without };
    });

    test('every footprint becomes a collider', async () => {
      await ev(() => DEBUG.loadBlock('assets/blocks/midtown.json'));
      const n = await ev(() => __dev.solids.count);
      await ev(() => DEBUG.clearBlock());
      return n > 100 ? true : n;
    });

    test('clearBlock leaves hand-placed boxes alone', async () => {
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

    test('L-shaped footprint leaves its notch walkable (an AABB would fill it)', async () => {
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

    test('diagonal footprint wall stops the player at radius distance', async () => {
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

    test('escape() walks a spawn inside a footprint out to the street', async () => {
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

    test('escape() is idempotent and leaves outside points alone', async () => {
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

    // --- doors and interiors (src/facade.js planDoor + solids.js enterable) ---

    test('planDoor: longest edge, centred, clamped dimensions', async () => {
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

    test('planDoor: refuses buildings too small, too short or too narrow', async () => {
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

    test('planDoor is deterministic and winding-safe', async () => {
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

    test('doorway collider: the opening is passable, the wall beside it is not', async () => {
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

    test('enterable building: the lobby is standable and escape() leaves it alone', async () => {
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

    test('building geometry: facade detail, vertex colours, consistent winding', async () => {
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

    test('world frame: north is -Z and a degree of latitude is ~111 km', async () => {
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

    test('height precedence: explicit height beats building:levels', async () => {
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
  },
};