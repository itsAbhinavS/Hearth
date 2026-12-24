/**
 * True in Hearth web (`npm run build:web`, published on GitHub Pages), false in the
 * Windows app, which is Hearth Server. A build-time constant, so each build only
 * carries its own screens (main.tsx).
 */
export const WEB = import.meta.env.VITE_HEARTH_WEB === "1";

/** Where Hearth web sends people for Hearth Server. */
export const DESKTOP_DOWNLOAD = "https://github.com/itsAbhinavS/Hearth/releases/latest";
