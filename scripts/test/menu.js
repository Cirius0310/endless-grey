/**
 * The title menu (src/menu.js): it shows on load, Start hides it and takes the
 * pointer lock, losing the lock reveals the cursor without popping the menu
 * back over the panel, and Esc opens it only when the cursor is already
 * visible. The pointer-lock dances are stubbed because headless Chrome will not
 * grant a real lock.
 */
export default {
  group: 'menu',
  define({ test, ev, sleep, page, BASE, ready }) {
    test('menu shows on load, hides on Start', async () => {
      await page.goto(BASE, { waitUntil: 'load' });
      await ready();
      const r = await ev(() => ({
        visible: DEBUG.stats && !document.getElementById('menu').hidden,
        title: document.getElementById('menu-title').textContent,
      }));
      await ev(() => document.getElementById('menu-start').click());
      await sleep(200);
      const after = await ev(() => document.getElementById('menu').hidden);
      return r.visible && r.title === 'ENDLESS GREY' && after === true ? true : r;
    });

    test('settings pane opens, controls apply and persist', async () => {
      await page.goto(BASE, { waitUntil: 'load' });
      await ready();
      await ev(() => document.getElementById('menu-settings').click());
      const pane = await ev(() => {
        const disp = (id) => getComputedStyle(document.getElementById(id)).display;
        return {
          main: disp('menu-main'),
          pane: disp('menu-pane'),
        };
      });
      // drag the sensitivity slider + toggle sound off through real input events
      const applied = await ev(() => {
        const sens = document.getElementById('set-sens');
        sens.value = '2';
        sens.dispatchEvent(new Event('input', { bubbles: true }));
        const sound = document.getElementById('set-sound');
        sound.checked = false;
        sound.dispatchEvent(new Event('change', { bubbles: true }));
        return { sens: DEBUG.stats().sensMult, muted: DEBUG.stats().muted, label: document.getElementById('set-sens-val').textContent };
      });
      await page.reload({ waitUntil: 'load' });
      await ready();
      const persisted = await ev(() => DEBUG.stats());
      await ev(() => { DEBUG.setSens(1); DEBUG.setMuted(false); });
      return pane.main === 'none' && pane.pane !== 'none' && applied.sens === 2 && applied.muted === true &&
        persisted.sensMult === 2 && persisted.muted === true ? true : { pane, applied, persisted };
    });

    test('settings shadows + sun controls apply and persist', async () => {
      await page.goto(BASE, { waitUntil: 'load' });
      await ready();
      await ev(() => document.getElementById('menu-settings').click());
      const applied = await ev(() => {
        const sh = document.getElementById('set-shadows');
        sh.checked = false;
        sh.dispatchEvent(new Event('change', { bubbles: true }));
        const sun = document.getElementById('set-sun');
        sun.value = '20';
        sun.dispatchEvent(new Event('input', { bubbles: true }));
        return {
          shadows: DEBUG.stats().shadows,
          sunEl: DEBUG.stats().sun.elevation,
          label: document.getElementById('set-sun-val').textContent,
        };
      });
      await page.reload({ waitUntil: 'load' });
      await ready();
      const persisted = await ev(() => DEBUG.stats());
      await ev(() => { DEBUG.setShadows(true); DEBUG.setSun(-35, 55); });
      return applied.shadows === false && applied.sunEl === 20 && applied.label === '20°' &&
        persisted.shadows === false && persisted.sun.elevation === 20 ? true : { applied, persisted };
    });

    test('losing pointer lock reveals the cursor but keeps the menu down', async () => {
      await page.goto(BASE, { waitUntil: 'load' });
      await ready();
      await ev(() => {
        window.__relocks = 0;
        __dev.player.requestLock = () => { window.__relocks++; };
        document.getElementById('menu-start').click();
      });
      await sleep(100);
      const hidden = await ev(() => document.getElementById('menu').hidden);
      // simulate the browser dropping pointer lock (Esc / pause): cursor back,
      // but the menu must not pop over the panel's shot/rec buttons
      await ev(() => __dev.player.onLockChange(false));
      const shown = await ev(() => !document.getElementById('menu').hidden);
      return hidden === true && shown === false ? true : { hidden, shown };
    });

    test('esc opens the menu only when the cursor is visible', async () => {
      await page.goto(BASE, { waitUntil: 'load' });
      await ready();
      await ev(() => {
        window.__relocks = 0;
        __dev.player.requestLock = () => { window.__relocks++; };
        document.getElementById('menu-start').click();
      });
      await sleep(50);
      // cursor visible (not locked): esc opens the menu
      await page.keyboard.press('Escape');
      const menuUp = await ev(() => !document.getElementById('menu').hidden);
      // hide the menu again via Start (requestLock is stubbed above)
      await ev(() => document.getElementById('menu-start').click());
      await sleep(50);
      // cursor hidden (pointer locked): esc reveals the cursor, never the menu
      await ev(() => { __dev.player.locked = true; });
      await page.keyboard.press('Escape');
      const stillDown = await ev(() => document.getElementById('menu').hidden);
      // the lock actually dropping changes nothing either
      await ev(() => __dev.player.onLockChange(false));
      const stillDown2 = await ev(() => document.getElementById('menu').hidden);
      return menuUp && stillDown && stillDown2 ? true : { menuUp, stillDown, stillDown2 };
    });

    test('?ui=0 skips the menu entirely (harness path)', async () => {
      await page.goto(BASE + '?ui=0', { waitUntil: 'load' });
      await ready();
      const hidden = await ev(() => document.getElementById('menu').hidden);
      return hidden === true ? true : hidden;
    });
  },
};