import { saveSettings } from './settings.js';
import * as audio from './audio.js';

/**
 * Title menu shown before the world starts (and as the pause screen when
 * pointer lock is lost). Start / Settings; settings controls write through
 * the same paths as the in-game hotkeys and DEBUG API, so persistence and
 * the debug surface stay consistent.
 */
export function createMenu({ player, world, solids, renderer, scene, camera, debugApi, uiApi }) {
  const menu = document.getElementById('menu');
  const main = document.getElementById('menu-main');
  const pane = document.getElementById('menu-pane');

  const sens = document.getElementById('set-sens');
  const sensVal = document.getElementById('set-sens-val');
  const bob = document.getElementById('set-bob');
  const sound = document.getElementById('set-sound');
  const grain = document.getElementById('set-grain');
  const grainVal = document.getElementById('set-grain-val');

  let visible = true;
  let locked = false;

  function sync() {
    sens.value = String(player.sensMult);
    sensVal.textContent = `x${player.sensMult.toFixed(2)}`;
    bob.checked = player.headBob;
    sound.checked = !audio.isMuted();
    grain.value = String(world.grainMult);
    grainVal.textContent = `x${world.grainMult.toFixed(2)}`;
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

  // The shot harness (?ui=0) gets the world directly, no menu in the way.
  if (!uiApi.hasUi) hide();
  else sync();

  // Pause: Esc / lost pointer lock brings the menu back (unless ?ui=0, and
  // never re-show it while the menu is already up).
  player.onLockChange = (isLocked) => {
    locked = isLocked;
    if (!isLocked && !visible && uiApi.hasUi) show('main');
  };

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