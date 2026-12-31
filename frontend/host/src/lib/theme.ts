// Theme runtime. CSS picks the default from the
// OS; this only records explicit choices. Identical in host, player and admin, which share the
// key because production serves all three from one origin.

export type Theme = 'light' | 'dark';

export const THEME_KEY = 'buzzer-theme';

const DARK_QUERY = '(prefers-color-scheme: dark)';

export function getStoredTheme(): Theme | null {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

/** Call before createRoot so the first paint already uses a saved choice. */
export function applyStoredTheme(): void {
  const stored = getStoredTheme();
  if (stored) document.documentElement.dataset.theme = stored;
  else delete document.documentElement.dataset.theme;
}

export function systemTheme(): Theme {
  return window.matchMedia?.(DARK_QUERY).matches ? 'dark' : 'light';
}

export function resolvedTheme(): Theme {
  // Startup restores storage to the root. After that the current page owns its choice,
  // even when persistence fails or another tab writes a different preference.
  const theme = document.documentElement.dataset.theme;
  return theme === 'light' || theme === 'dark' ? theme : systemTheme();
}

export function toggleTheme(): Theme {
  const next: Theme = resolvedTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // Storage blocked: the switch still applies, it just won't persist.
  }
  return next;
}

/** Calls back when the OS preference changes; returns an unsubscribe function. */
export function onSystemThemeChange(callback: () => void): () => void {
  const media = window.matchMedia?.(DARK_QUERY);
  if (!media) return () => {};
  media.addEventListener('change', callback);
  return () => media.removeEventListener('change', callback);
}
