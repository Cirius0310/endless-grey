/**
 * The in-page developer console (src/console.js): it opens and closes, and
 * while it is open the keyboard belongs to it and not to the player. The
 * commands themselves are driven by real keystrokes, so the command table and
 * the argument parser are under test, not just the handlers behind them.
 */
export default {
  group: 'console',
  define({ test, ev, sleep, page, BASE, ready }) {
    test('backquote opens; typing never moves player or fires hotkeys', async () => {
      await page.goto(BASE + '?ui=0', { waitUntil: 'load' });
      await ready();
      await ev(() => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Backquote' })));
      const open = await ev(() => ({
        shown: !document.getElementById('console').hidden,
        focused: document.activeElement === document.getElementById('console-in'),
      }));
      await page.keyboard.type('wg'); // 'w' must not walk, 'g' must not toggle grid
      await page.keyboard.press('Enter');
      const r = await ev(() => ({
        speed: DEBUG.stats().speed,
        grid: DEBUG.stats().grid,
        err: document.getElementById('console-out').textContent.includes('unknown command'),
      }));
      await ev(() => DEBUG.closeConsole());
      return open.shown && open.focused && r.speed === 0 && r.grid === false && r.err ? true : { open, r };
    });

    test('box and clear commands', async () => {
      await ev(() => DEBUG.openConsole());
      await page.keyboard.type('box 0 -8 4 2 3');
      await page.keyboard.press('Enter');
      const one = await ev(() => DEBUG.stats().solids);
      await page.keyboard.type('clear');
      await page.keyboard.press('Enter');
      const zero = await ev(() => DEBUG.stats().solids);
      const printed = await ev(() => document.getElementById('console-out').textContent.includes('box x:0 z:-8'));
      await ev(() => DEBUG.closeConsole());
      return one === 1 && zero === 0 && printed ? true : { one, zero, printed };
    });

    test('help, js, history, escape', async () => {
      await ev(() => DEBUG.openConsole());
      await page.keyboard.type('help');
      await page.keyboard.press('Enter');
      const help = await ev(() => document.getElementById('console-out').textContent.includes('box [x] [z] [w] [d] [h]'));
      await page.keyboard.type('js 6*7');
      await page.keyboard.press('Enter');
      const jsr = await ev(() => document.getElementById('console-out').textContent.includes('42'));
      await page.keyboard.press('ArrowUp');
      const hist = await ev(() => document.getElementById('console-in').value);
      await page.keyboard.press('Escape');
      const closed = await ev(() => document.getElementById('console').hidden);
      return help && jsr && hist === 'js 6*7' && closed === true ? true : { help, jsr, hist, closed };
    });

    test('esc closes it without re-locking or opening the menu', async () => {
      await page.goto(BASE, { waitUntil: 'load' });
      await ready();
      await ev(() => {
        window.__relocks = 0;
        __dev.player.requestLock = () => { window.__relocks++; };
        document.getElementById('menu-start').click(); // menu down, "locked"
      });
      await sleep(50);
      await ev(() => {
        window.__relocks = 0;
        __dev.player.locked = true; // console "opened from a locked state"
        DEBUG.openConsole();
      });
      await page.keyboard.press('Escape');
      const r = await ev(() => ({
        consoleHidden: document.getElementById('console').hidden,
        menuHidden: document.getElementById('menu').hidden,
        relocks: window.__relocks,
      }));
      return r.consoleHidden && r.menuHidden && r.relocks === 0 ? true : r;
    });

    test('tp and pos commands', async () => {
      await ev(() => DEBUG.openConsole());
      await page.keyboard.type('tp 12 -34 90');
      await page.keyboard.press('Enter');
      await page.keyboard.type('pos');
      await page.keyboard.press('Enter');
      const r = await ev(() => ({
        pos: DEBUG.stats().position,
        yaw: DEBUG.stats().yawDeg,
        out: document.getElementById('console-out').textContent,
      }));
      await ev(() => { DEBUG.closeConsole(); DEBUG.teleport(0, 0); });
      return r.pos.x === 12 && r.pos.z === -34 && r.yaw === 90 && r.out.includes('x 12') ? true : r;
    });

    test('panel button opens it; Start closes it and enters world', async () => {
      await page.goto(BASE, { waitUntil: 'load' });
      await ready();
      await ev(() => document.getElementById('btn-console').click());
      const opened = await ev(() => ({
        console: !document.getElementById('console').hidden,
        menu: !document.getElementById('menu').hidden,
      }));
      await ev(() => document.getElementById('menu-start').click());
      const after = await ev(() => ({
        console: document.getElementById('console').hidden,
        menu: document.getElementById('menu').hidden,
      }));
      return opened.console && opened.menu && after.console && after.menu ? true : { opened, after };
    });
  },
};