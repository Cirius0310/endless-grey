/**
 * Look and feel of the camera: mouse signs, the pitch clamp, the sensitivity
 * hotkeys and their clamps, and the sprint FOV kick.
 */
export default {
  group: 'camera',
  define({ test, ev, sleep }) {
    test('mouse right turns right, mouse up looks up', async () => {
      const r = await ev(() => {
        DEBUG.look(0, 0);
        __dev.player.locked = true;
        document.dispatchEvent(new MouseEvent('mousemove', { movementX: 500, movementY: -500 }));
        __dev.player.locked = false;
        const s = DEBUG.stats();
        return { yaw: s.yawDeg, pitch: s.pitchDeg };
      });
      await ev(() => DEBUG.look(0, 0));
      return r.yaw < 0 && r.pitch > 0 ? true : r;
    });

    test('pitch clamps at ~89.4 degrees', async () => {
      const r = await ev(() => {
        __dev.player.locked = true;
        document.dispatchEvent(new MouseEvent('mousemove', { movementY: -100000 }));
        const up = DEBUG.stats().pitchDeg;
        document.dispatchEvent(new MouseEvent('mousemove', { movementY: 200000 }));
        const down = DEBUG.stats().pitchDeg;
        __dev.player.locked = false;
        DEBUG.look(0, 0);
        return { up, down };
      });
      return r.up > 89 && r.up < 89.5 && r.down < -89 && r.down > -89.5 ? true : r;
    });

    test('sens hotkeys step 1.1x and clamp [0.1, 5]', async () => {
      const r = await ev(() => {
        DEBUG.setSens(1);
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'BracketRight' }));
        const up = DEBUG.stats().sensMult;
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'BracketLeft' }));
        const back = DEBUG.stats().sensMult;
        DEBUG.setSens(100);
        const hi = DEBUG.stats().sensMult;
        DEBUG.setSens(0.001);
        const lo = DEBUG.stats().sensMult;
        DEBUG.setSens(1);
        return { up, back, hi, lo };
      });
      return Math.abs(r.up - 1.1) < 0.01 && Math.abs(r.back - 1) < 0.01 && r.hi === 5 && r.lo === 0.1 ? true : r;
    });

    test('sprint FOV kick eases 75 -> ~79 -> 75', async () => {
      await ev(() => { DEBUG.teleport(0, 0); DEBUG.press('KeyW'); DEBUG.press('ShiftLeft'); });
      await sleep(1200);
      const running = await ev(() => DEBUG.stats().fov);
      await ev(() => DEBUG.releaseAll());
      await sleep(1600);
      const idle = await ev(() => DEBUG.stats().fov);
      return running > 78 && idle < 75.2 ? true : { running, idle };
    });
  },
};