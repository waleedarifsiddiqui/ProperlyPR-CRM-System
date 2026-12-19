/**
 * Dark mode. The choice ("system", "light" or "dark") is kept in
 * localStorage. "system" follows prefers-color-scheme through CSS alone; the
 * other two set data-theme on <html>, which globals.css reads.
 *
 * THEME_SCRIPT runs inline in <head> before the first paint
 * (node_modules/next/dist/docs/app/guides/preventing-flash-before-hydration.md,
 * "Themes"), so a saved dark choice never flashes light.
 */
export const THEME_STORAGE_KEY = "ppcrm:theme";

export type ThemeChoice = "system" | "light" | "dark";

export const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)});if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch(e){}})()`;

export function readThemeChoice(): ThemeChoice {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

export function applyThemeChoice(choice: ThemeChoice): void {
  try {
    if (choice === "system") window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // Private mode: the choice lasts for this page only.
  }
  if (choice === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", choice);
}
