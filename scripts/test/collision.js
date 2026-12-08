/**
 * Static collision against hand-placed boxes (src/solids.js): stopping on a
 * face at exactly the collision radius, sliding instead of sticking, the
 * never-penetrate invariant, escaping a spawn inside a box, and squeezing
 * through a gap. The empty-world baseline at the end pins the walk distance
 * that the corridor test's timings are read against.
 */
export default {
  group: 'collision',
  define({ test, ev, sleep }) {
    test('head-on stop lands on face + radius', async () => {
      await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(0, -8, 4, 2, 3); DEBUG.teleport(0, -3); });
      await ev(() => DEBUG.walkFor(2));
      const z = await ev(() => __dev.player.position.z);
      await ev(() => DEBUG.clearSolids());
      return Math.abs(z - -6.65) < 0.03 ? true : z;
    });

    test('diagonal approach slides along the face', async () => {
      await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(0, -8, 4, 2, 3); DEBUG.teleport(-3.5, -5); DEBUG.look(0, 0); DEBUG.press('KeyW'); DEBUG.press('KeyD'); });
      await sleep(1300);
      const p = await ev(() => ({ x: __dev.player.position.x, z: __dev.player.position.z }));
      await ev(() => { DEBUG.releaseAll(); });
      await sleep(400);
      const onFace = Math.abs(p.z - -6.65) < 0.03;
      const slid = p.x > -2;
      return onFace && slid ? true : p;
    });

    test('never penetrates a collider (circle invariant)', async () => {
      // start 0.2m inside the circle-inflated corner; resolve() pushes out next frame
      await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(0, -8, 4, 2, 3); DEBUG.teleport(-2.2, -7.2); });
      await sleep(150);
      const pos = await ev(() => ({ x: __dev.player.position.x, z: __dev.player.position.z }));
      await ev(() => DEBUG.clearSolids());
      const qx = Math.min(Math.max(pos.x, -2), 2);
      const qz = Math.min(Math.max(pos.z, -9), -7);
      return Math.hypot(pos.x - qx, pos.z - qz) >= 0.349 ? true : pos;
    });

    test('spawning inside a box escapes to nearest face', async () => {
      await ev(() => { DEBUG.clearSolids(); __dev.solids.addBox(100, 100, 4, 4, 3); DEBUG.teleport(100, 100); });
      await sleep(150);
      const p = await ev(() => ({ x: __dev.player.position.x, z: __dev.player.position.z }));
      await ev(() => DEBUG.clearSolids());
      return Math.abs(p.x - 97.65) < 0.01 || Math.abs(p.z - 97.65) < 0.01 ? true : p;
    });

    test('walk through a corridor gap between two boxes', async () => {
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

    test('empty world baseline walk ~5.0 m per 2 s', async () => {
      await ev(() => { DEBUG.clearSolids(); DEBUG.teleport(0, 0); });
      const r = await ev(() => DEBUG.walkFor(2));
      return r.distance > 4.8 && r.distance < 5.2 ? true : r;
    });
  },
};