/**
 * State that outlives the page: the localStorage settings store
 * (src/settings.js) and the query parameters src/main.js reads at start-up.
 */
export default {
  group: 'persistence',
  define({ test, ev, page, BASE, ready }) {
    test('sens + mute persist across reload', async () => {
      await ev(() => { DEBUG.setSens(1.5); DEBUG.setMuted(true); });
      await page.reload({ waitUntil: 'load' });
      await ready();
      const s = await ev(() => DEBUG.stats());
      await ev(() => { DEBUG.setSens(1); DEBUG.setMuted(false); });
      return s.sensMult === 1.5 && s.muted === true ? true : s;
    });

    test('query params pos/yaw/pitch/bob/grid apply on load', async () => {
      await page.goto(BASE + '?pos=10,20&yaw=90&pitch=-30&bob=0&grid=1', { waitUntil: 'load' });
      await ready();
      const s = await ev(() => DEBUG.stats());
      return s.position.x === 10 && s.position.z === 20 && s.yawDeg === 90 && s.pitchDeg === -30 && s.headBob === false && s.grid === true ? true : s;
    });

    test('?ui=0 hides panel and crosshair', async () => {
      await page.goto(BASE + '?ui=0', { waitUntil: 'load' });
      await ready();
      const hidden = await ev(() => ({
        panel: document.getElementById('panel').hidden,
        cross: document.getElementById('crosshair').hidden,
      }));
      await page.goto(BASE, { waitUntil: 'load' });
      await ready();
      const shown = await ev(() => ({
        panel: document.getElementById('panel').hidden,
        cross: document.getElementById('crosshair').hidden,
      }));
      return hidden.panel === true && hidden.cross === true && shown.panel === false && shown.cross === false ? true : { hidden, shown };
    });
  },
};