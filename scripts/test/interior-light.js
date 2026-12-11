/**
 * Interior light (steps 7 and 8): src/interior.js plans the ceiling fixtures
 * and the floor pools they cast, src/facade.js writes them into the geometry as
 * an `emis` channel, src/massing.js keeps that channel through the merge, and
 * the material turns the level into light. The assertions are about density and
 * about the buffer, because those are the parts that fail silently — a room can
 * be "lit" by one fixture in a 16,000 m² plate and still pass a presence check.
 */
export default {
  group: 'interior-light',
  define({ test, ev }) {
    test('planLights: fixtures spread over the plate, clear of walls and the shaft', async () => {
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
    test('light density: every storey is lit and none is a cave', async () => {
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

    test('step 7 geometry: the emissive channel rides every building, only fixtures emit', async () => {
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

    test('step 8 geometry: every pool is a fan whose rim vanishes into its floor', async () => {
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

    test('step 7 merge: the chunk buffer keeps the channel and stays one draw call', async () => {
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

    test('interior light: the fixtures light the room, and 0 puts it out', async () => {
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
        // There is no synchronous readRenderTargetPixels on WebGPURenderer. The
        // readback is readRenderTargetPixelsAsync (three.webgpu.js:25808): no
        // buffer argument, and it resolves to its own tightly packed RGBA8 array
        // (the 256-byte row padding is stripped at :41595), so 64*64*4 = 16384
        // bytes laid out exactly as the old preallocated buffer was. mapAsync on
        // the queue also orders it after the render's own submit, so no await is
        // missing between the two.
        const lum = async (level) => {
          M.setEmisLevel(level);
          __dev.renderer.setRenderTarget(rt);
          __dev.renderer.render(scene, cam);
          const buf = await __dev.renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64);
          __dev.renderer.setRenderTarget(null);
          let s = 0;
          for (let i = 0; i < buf.length; i += 4) s += buf[i] + buf[i + 1] + buf[i + 2];
          return +(s / (64 * 64 * 3)).toFixed(2);
        };
        const off = await lum(0);
        const on = await lum(1);
        const clamped = [M.setEmisLevel(-3), M.setEmisLevel(99)];
        const viaApi = [DEBUG.setInteriorLight(0), DEBUG.stats().interiorLight, DEBUG.setInteriorLight(1)];
        rt.dispose();
        return { off, on, clamped, viaApi };
      });
      return r.on > r.off * 1.05 && r.clamped[0] === 0 && r.clamped[1] === 4 &&
        r.viaApi[0] === 0 && r.viaApi[1] === 0 && r.viaApi[2] === 1 ? true : r;
    });
  },
};