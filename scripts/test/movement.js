/**
 * Ground movement: the tuning of src/player.js — how fast you go, which way,
 * and how quickly you stop. All of it is measured through the real input path
 * (DEBUG.press -> player.press), so a change to the key map or to the
 * acceleration model shows up here rather than as "the feel is off".
 */
export default {
  group: 'movement',
  define({ test, ev, sleep }) {
    test('walk steady speed ~2.5 m/s', async () => {
      await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); });
      await sleep(1200);
      const s = await ev(() => DEBUG.stats());
      await ev(() => { DEBUG.releaseAll(); });
      await sleep(400);
      return Math.abs(s.speed - 2.5) < 0.06 ? true : s.speed;
    });

    test('run steady speed ~5.5 m/s', async () => {
      await ev(() => { DEBUG.press('KeyW'); DEBUG.press('ShiftLeft'); });
      await sleep(1400);
      const s = await ev(() => DEBUG.stats());
      await ev(() => { DEBUG.releaseAll(); });
      await sleep(500);
      return Math.abs(s.speed - 5.5) < 0.08 ? true : s.speed;
    });

    test('diagonal not faster than walk', async () => {
      await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); DEBUG.press('KeyD'); });
      await sleep(1400);
      const s = await ev(() => DEBUG.stats());
      await ev(() => { DEBUG.releaseAll(); });
      await sleep(400);
      return s.speed <= 2.56 ? true : s.speed;
    });

    test('axis directions at yaw 0 (W -z, S +z, D +x, A -x)', async () => {
      const dirs = [['KeyW', 'z', -1], ['KeyS', 'z', 1], ['KeyD', 'x', 1], ['KeyA', 'x', -1]];
      for (const [key, axis, sign] of dirs) {
        await ev(() => { DEBUG.teleport(0, 0); DEBUG.look(0, 0); });
        await ev((k) => DEBUG.press(k), key);
        await sleep(350);
        const p = await ev((a) => DEBUG.stats().position, axis);
        await ev(() => DEBUG.releaseAll());
        await sleep(350);
        if (!(p[axis] * sign > 0.2)) return { key, axis, p };
      }
      return true;
    });

    test('movement is yaw-only (pitch -85 still walks)', async () => {
      await ev(() => { DEBUG.teleport(0, 0); DEBUG.look(0, -85); DEBUG.press('KeyW'); });
      await sleep(1000);
      const r = await ev(() => DEBUG.walkFor(0.5));
      await ev(() => { DEBUG.releaseAll(); });
      return r.distance > 1.1 ? true : r;
    });

    test('braking stops within 0.6s of release', async () => {
      await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); });
      await sleep(800);
      await ev(() => DEBUG.releaseAll());
      await sleep(600);
      const s = await ev(() => DEBUG.stats());
      return s.speed < 0.05 ? true : s.speed;
    });
  },
};