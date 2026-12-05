/** Tiny persisted-settings store (localStorage, fail-safe everywhere). */
const KEY = 'endless-grey-settings-v1';

export function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) ?? {};
  } catch {
    return {};
  }
}

export function saveSettings(patch) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...loadSettings(), ...patch }));
  } catch {
    /* private mode etc. — settings just won't persist */
  }
}