/**
 * Interior verticality (step 6): src/interior.js plans the floors, the U-turn
 * stair and the railings; src/supports.js records what the feet can stand on;
 * src/solids.js resolves them per floor. Gravity lives here too, because a
 * stair is only interesting if the fall model treats a riser as a step.
 *
 * Synthetic world from most of the way down: one 30x10 m footprint, 12 m tall,
 * one door on the south face. Everything below is deterministic — planInterior
 * scans the door wall in a fixed order and the stair lands at a known offset —
 * so the tests can name exact coordinates instead of searching for them.
 */
export default {
  group: 'interior',
  define({ test, ev }) {
    test('planInterior: floors, stairwell and a deterministic plan', async () => {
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

    test('planInterior: refuses what cannot host a stairwell', async () => {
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

    test('supports: lobby, slabs, treads and the street answer the query', async () => {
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

    test('stairs: walk up the first flight and the landing holds you', async () => {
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

    test('stairs: complete the U-turn onto the first slab', async () => {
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

    test('gravity: a jump rises, peaks and lands back on the same floor', async () => {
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

    test('gravity: an edge is a fall, a landing is exact, and a fast one does not tunnel', async () => {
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

    test('gravity: a descending flight is steps, not a run of falls', async () => {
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

    test('vertical resolve: the door header and railings ignore the wrong floor', async () => {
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

    test('step 6 geometry: slabs, stair and railings draw with correct winding', async () => {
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
  },
};