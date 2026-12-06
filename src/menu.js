import { saveSettings } from './settings.js';
import * as audio from './audio.js';

/**
 * Title menu shown before the world starts. Esc opens it — but only while
 * the cursor is already visible: losing pointer lock (Esc while captured)
 * just reveals the cursor so the panel's shot/rec buttons stay reachable,
 * and Esc closes the console without any menu in between. Start / Settings;
 * settings controls write through the same paths as the in-game hotkeys and
 * DEBUG API, so persistence and the debug surface stay consistent.
 */
export function createMenu({ player, world, solids, renderer, scene, camera, debugApi, uiApi, consoleApi }) {
  const menu = document.getElementById('menu');
  const main = document.getElementById('menu-main');
  const pane = document.getElementById('menu-pane');

  const sens = document.getElementById('set-sens');
  const sensVal = document.getElementById('set-sens-val');
  const bob = document.getElementById('set-bob');
  const sound = document.getElementById('set-sound');
  const grain = document.getElementById('set-grain');
  const grainVal = document.getElementById('set-grain-val');
  const shadows = document.getElementById('set-shadows');
  const sun = document.getElementById('set-sun');
  const sunVal = document.getElementById('set-sun-val');

  let visible = true;
  let locked = false;

  function sync() {
    sens.value = String(player.sensMult);
    sensVal.textContent = `x${player.sensMult.toFixed(2)}`;
    bob.checked = player.headBob;
    sound.checked = !audio.isMuted();
    grain.value = String(world.grainMult);
    grainVal.textContent = `x${world.grainMult.toFixed(2)}`;
    const s = debugApi.stats();
    shadows.checked = s.shadows;
    sun.value = String(s.sun.elevation);
    sunVal.textContent = `${s.sun.elevation}°`;
  }

  function show(paneName = 'main') {
    visible = true;
    menu.hidden = false;
    main.hidden = paneName !== 'main';
    pane.hidden = paneName !== 'settings';
    player.releaseAll(); // stop any held keys behind the menu
    player.velocity.set(0, 0, 0);
    sync();
  }

  function hide() {
    visible = false;
    menu.hidden = true;
  }

  // ---- actions ---------------------------------------------------------------
  document.getElementById('menu-start').addEventListener('click', () => {
    consoleApi?.close(false); // the console owns the mouse while open
    hide();
    // requestLock() must run inside the user-gesture task; the click qualifies.
    player.requestLock();
  });

  document.getElementById('menu-settings').addEventListener('click', () => show('settings'));
  document.getElementById('menu-back').addEventListener('click', () => show('main'));

  // ---- settings wiring (same paths as hotkeys / DEBUG API) --------------------
  sens.addEventListener('input', () => {
    const v = Number(sens.value);
    debugApi.setSens(v); // persists {sens}
    sensVal.textContent = `x${v.toFixed(2)}`;
  });

  bob.addEventListener('change', () => {
    debugApi.setHeadBob(bob.checked); // persists {bob}
  });

  sound.addEventListener('change', () => {
    debugApi.setMuted(!sound.checked); // persists {muted}
  });

  grain.addEventListener('input', () => {
    const v = Number(grain.value);
    world.setGrain(v);
    grainVal.textContent = `x${v.toFixed(2)}`;
  });

  shadows.addEventListener('change', () => {
    debugApi.setShadows(shadows.checked); // persists {shadows}
  });

  sun.addEventListener('input', () => {
    const el = Number(sun.value);
    debugApi.setSun(null, el); // keeps azimuth, persists {sunAz, sunEl}
    sunVal.textContent = `${el}°`;
  });

  // The shot harness (?ui=0) gets the world directly, no menu in the way.
  if (!uiApi.hasUi) hide();
  else sync();

  // Losing pointer lock (Esc, tab switch) only reveals the cursor — it never
  // pops the menu, so the panel's shot/rec buttons stay reachable.
  player.onLockChange = (isLocked) => {
    locked = isLocked;
  };

  // Esc: close the console if it's open; otherwise reveal the cursor when the
  // pointer is locked; only with the cursor already visible does Esc open the
  // menu. (Chrome swallows the Esc keydown that releases the lock and only
  // fires pointerlockchange, handled above; browsers that deliver the keydown
  // land in the player.locked branch — either way the menu stays down.)
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !uiApi.hasUi) return;
    if (consoleApi?.visible) {
      consoleApi.close(false); // just close it; cursor stays free, no menu
      return;
    }
    if (visible) return; // menu already up
    if (player.locked) {
      document.exitPointerLock(); // reveal the cursor, no menu
      return;
    }
    show('main');
  });

  return {
    show,
    hide,
    get visible() {
      return visible;
    },
    get locked() {
      return locked;
    },
  };
}