import { useCallback, useEffect, useState } from 'react';
import type { TerminalThemeMode } from '../utils/ansi';

export type ThemeMode = 'dark' | 'light' | 'system';

const THEME_STORAGE_KEY = 'am-theme';
const KEEP_TERMINAL_DARK_KEY = 'am-keep-term-dark-v2';

function readStoredThemeMode(): ThemeMode {
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY);
    if (val === 'dark' || val === 'light' || val === 'system') return val;
  } catch {
    // ignore storage errors
  }
  return 'dark';
}

function readStoredKeepTerminalDark(): boolean {
  try {
    const val = localStorage.getItem(KEEP_TERMINAL_DARK_KEY);
    if (val === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function getSystemTheme(): 'dark' | 'light' {
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark';
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function applyDocumentTheme(resolved: 'dark' | 'light'): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', resolved);
  root.style.colorScheme = resolved;
  if (resolved === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
  const meta = document.getElementById('am-theme-color');
  if (meta) {
    meta.setAttribute('content', resolved === 'dark' ? '#090B0E' : '#F6F7FA');
  }
}

export interface UseThemeResult {
  themeMode: ThemeMode;
  resolvedTheme: 'dark' | 'light';
  keepTerminalDark: boolean;
  terminalTheme: TerminalThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
  toggleTheme: () => void;
  cycleThemeMode: () => void;
  setKeepTerminalDark: (keep: boolean) => void;
}

export function useTheme(): UseThemeResult {
  const [themeMode, setThemeModeState] = useState<ThemeMode>(readStoredThemeMode);
  const [systemTheme, setSystemTheme] = useState<'dark' | 'light'>(getSystemTheme);
  const [keepTerminalDark, setKeepTerminalDarkState] = useState<boolean>(
    readStoredKeepTerminalDark,
  );

  const resolvedTheme: 'dark' | 'light' = themeMode === 'system' ? systemTheme : themeMode;
  const terminalTheme: TerminalThemeMode =
    resolvedTheme === 'dark' || keepTerminalDark ? 'dark' : 'light';

  useEffect(() => {
    applyDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const handler = (e: MediaQueryListEvent) => {
      setSystemTheme(e.matches ? 'light' : 'dark');
    };
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const setThemeMode = useCallback((mode: ThemeMode) => {
    setThemeModeState(mode);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // ignore
    }
  }, []);

  const toggleTheme = useCallback(() => {
    const next: ThemeMode = resolvedTheme === 'dark' ? 'light' : 'dark';
    setThemeMode(next);
  }, [resolvedTheme, setThemeMode]);

  const cycleThemeMode = useCallback(() => {
    setThemeModeState((prev) => {
      const next: ThemeMode = prev === 'dark' ? 'light' : prev === 'light' ? 'system' : 'dark';
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const setKeepTerminalDark = useCallback((keep: boolean) => {
    setKeepTerminalDarkState(keep);
    try {
      localStorage.setItem(KEEP_TERMINAL_DARK_KEY, String(keep));
    } catch {
      // ignore
    }
  }, []);

  return {
    themeMode,
    resolvedTheme,
    keepTerminalDark,
    terminalTheme,
    setThemeMode,
    toggleTheme,
    cycleThemeMode,
    setKeepTerminalDark,
  };
}
