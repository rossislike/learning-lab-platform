// Light or dark: the learner's own choice, else what the system prefers.
// The script in index.html makes the same decision before the first paint
// (theme.test.mjs checks that they agree); this keeps it up to date after that.

import { useEffect, useSyncExternalStore } from "react";

export type Theme = "light" | "dark";

export const THEME_KEY = "learning-lab-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export function resolveTheme(chosen: string | null, systemPrefersDark: boolean): Theme {
  if (chosen === "light" || chosen === "dark") return chosen;
  return systemPrefersDark ? "dark" : "light";
}

const listeners = new Set<() => void>();
/** The choice for this page when the browser refuses storage. */
let unsavedChoice: Theme | null = null;

function readChoice(): string | null {
  try {
    return unsavedChoice ?? localStorage.getItem(THEME_KEY);
  } catch {
    return null;
  }
}

export function currentTheme(): Theme {
  return resolveTheme(readChoice(), window.matchMedia(DARK_QUERY).matches);
}

export function chooseTheme(theme: Theme) {
  try {
    localStorage.setItem(THEME_KEY, theme);
    unsavedChoice = null;
  } catch {
    unsavedChoice = theme;
  }
  for (const listener of listeners) listener();
}

export function subscribe(listener: () => void) {
  const system = window.matchMedia(DARK_QUERY);
  listeners.add(listener);
  system.addEventListener("change", listener);
  // Fires when another tab changes the choice.
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    system.removeEventListener("change", listener);
    window.removeEventListener("storage", listener);
  };
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribe, currentTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return { theme, toggle: () => chooseTheme(theme === "dark" ? "light" : "dark") };
}
