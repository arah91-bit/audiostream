import { useEffect, useSyncExternalStore } from 'react';
import { isThemeMode, type ThemeMode } from '@audiostream/shared';

export type ResolvedTheme = Exclude<ThemeMode, 'system'>;

const THEME_STORAGE_KEY = 'audiostream_theme';
const SYSTEM_LIGHT_QUERY = '(prefers-color-scheme: light)';

export function getStoredTheme(): ThemeMode {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(value) ? value : 'dark';
  } catch {
    return 'dark';
  }
}

const noop = () => {};
const subscribeToManualTheme = () => noop;

function getSystemTheme(): ResolvedTheme {
  return window.matchMedia?.(SYSTEM_LIGHT_QUERY)?.matches ? 'light' : 'dark';
}

function subscribeToSystemTheme(listener: () => void): () => void {
  const media = window.matchMedia?.(SYSTEM_LIGHT_QUERY);
  if (!media) return noop;
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }
  media.addListener(listener);
  return () => media.removeListener(listener);
}

export function useTheme(mode: ThemeMode): ResolvedTheme {
  const resolved = useSyncExternalStore(
    mode === 'system' ? subscribeToSystemTheme : subscribeToManualTheme,
    () => mode === 'system' ? getSystemTheme() : mode
  );

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.classList.remove('dark', 'light');
    root.classList.add(resolved);

    const meta = document.querySelector('meta[name="theme-color"]');
    meta?.setAttribute('content', resolved === 'light' ? '#f6f7fb' : '#090b10');

    try {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // Ignore storage errors in restricted contexts
    }
  }, [mode, resolved]);

  return resolved;
}
