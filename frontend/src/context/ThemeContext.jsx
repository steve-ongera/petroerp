// src/context/ThemeContext.jsx
// Preference = 'light' | 'dark' | 'system'. Saved in localStorage so it survives refresh.
// The <html data-theme="light|dark"> attribute is what main.css reacts to.
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export const THEME_KEY = 'petroerp-theme'; // must match the inline script in index.html
const THEME_COLORS = { light: '#ffffff', dark: '#0d1020' };

const ThemeCtx = createContext(null);

const systemIsDark = () =>
  typeof window !== 'undefined' &&
  !!window.matchMedia &&
  window.matchMedia('(prefers-color-scheme: dark)').matches;

const readPref = () => {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
  } catch {
    return 'system';
  }
};

const resolve = (pref) => (pref === 'system' ? (systemIsDark() ? 'dark' : 'light') : pref);

function applyTheme(resolved, animate = false) {
  const root = document.documentElement;
  if (animate) {
    root.classList.add('theme-transition');
    window.setTimeout(() => root.classList.remove('theme-transition'), 300);
  }
  root.setAttribute('data-theme', resolved);
  root.style.colorScheme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[resolved]);
}

export function ThemeProvider({ children }) {
  const [theme, setThemeState] = useState(readPref);
  const [resolved, setResolved] = useState(() => resolve(readPref()));

  // apply whenever the preference changes
  useEffect(() => {
    const r = resolve(theme);
    setResolved(r);
    applyTheme(r, true);
  }, [theme]);

  // follow the OS while preference is "system"
  useEffect(() => {
    if (theme !== 'system' || !window.matchMedia) return undefined;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      const r = mq.matches ? 'dark' : 'light';
      setResolved(r);
      applyTheme(r, true);
    };
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [theme]);

  // keep other open tabs in sync
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === THEME_KEY) setThemeState(readPref());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // always print/PDF in the light theme, then go back
  useEffect(() => {
    const before = () => applyTheme('light');
    const after = () => applyTheme(resolve(theme));
    window.addEventListener('beforeprint', before);
    window.addEventListener('afterprint', after);
    return () => {
      window.removeEventListener('beforeprint', before);
      window.removeEventListener('afterprint', after);
    };
  }, [theme]);

  const setTheme = useCallback((next) => {
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* private mode: still works for this session */
    }
    setThemeState(next);
  }, []);

  const toggle = useCallback(
    () => setTheme(resolve(theme) === 'dark' ? 'light' : 'dark'),
    [theme, setTheme]
  );

  const value = useMemo(
    () => ({ theme, resolved, isDark: resolved === 'dark', setTheme, toggle }),
    [theme, resolved, setTheme, toggle]
  );

  return <ThemeCtx.Provider value={value}>{children}</ThemeCtx.Provider>;
}

export function useTheme() {
  const ctx = useContext(ThemeCtx);
  if (!ctx) throw new Error('useTheme must be used inside <ThemeProvider>');
  return ctx;
}