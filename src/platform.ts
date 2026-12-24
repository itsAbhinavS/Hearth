/**
 * True in the web build (`npm run build:web`, published on GitHub Pages). A
 * build-time constant, so the desktop-only code paths are dropped from that bundle.
 * The web version has no Rust core: no hosting, joining or adding videos yet, and
 * the profile lives in the browser (src/web/tauri-shim.ts).
 */
export const WEB = import.meta.env.VITE_HEARTH_WEB === "1";

/** Where the web version sends people for the full app. */
export const DESKTOP_DOWNLOAD = "https://github.com/itsAbhinavS/Hearth/releases/latest";
