/**
 * True in Hearth web (`npm run build:web`, published on GitHub Pages), false in the
 * desktop app, which is Hearth Server. A build-time constant, so each build only
 * carries its own screens (main.tsx).
 */
export const WEB = import.meta.env.VITE_HEARTH_WEB === "1";

/** The computer this runs on, as far as the browser says. Phones and tablets are "other". */
export type Os = "windows" | "mac" | "linux" | "other";
export const OS: Os = (() => {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Android|iPhone|iPad|iPod|Mobile/.test(ua)) return "other";
  // iPads also say "Macintosh"; they have touch screens.
  if (/Macintosh|Mac OS X/.test(ua)) return typeof navigator !== "undefined" && navigator.maxTouchPoints > 1 ? "other" : "mac";
  if (/Windows/.test(ua)) return "windows";
  if (/Linux|X11|CrOS/.test(ua)) return "linux";
  return "other";
})();

/** Where Hearth web sends people for Hearth Server. */
export const DESKTOP_DOWNLOAD = "https://github.com/itsAbhinavS/Hearth/releases/latest";
