import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { OS } from "../platform";
import { native } from "../server/native";

/** The app's own window; none when the screen is opened in a browser tab. */
const win = native.inApp ? getCurrentWindow() : null;

/* Windows' own caption glyphs: 10 px, 1 px lines. Drawn here rather than taken from
   Phosphor, whose fill weight has no hairline versions of these. */
const Minimize = () => (
  <svg viewBox="0 0 10 10" aria-hidden="true">
    <path d="M0 5.5h10" />
  </svg>
);
const Maximize = () => (
  <svg viewBox="0 0 10 10" aria-hidden="true">
    <rect x="0.5" y="0.5" width="9" height="9" rx="1" />
  </svg>
);
const Restore = () => (
  <svg viewBox="0 0 10 10" aria-hidden="true">
    <rect x="0.5" y="2.5" width="7" height="7" rx="1" />
    <path d="M2.5 0.5h5a2 2 0 0 1 2 2v5" />
  </svg>
);
const Close = () => (
  <svg viewBox="0 0 10 10" aria-hidden="true" className="x">
    <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" />
  </svg>
);

/**
 * Line width for the glyphs, in CSS px: one screen pixel at 125%, two from 150% up,
 * so the lines stay sharp at any Windows scaling. Follows the window to another screen.
 */
function useLineWidth() {
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const changed = () => setDpr(window.devicePixelRatio || 1);
    mq.addEventListener("change", changed);
    return () => mq.removeEventListener("change", changed);
  }, [dpr]);
  return Math.max(1, Math.round(dpr)) / dpr;
}

/**
 * Minimize / maximize / close, drawn by Hearth instead of Windows (the window has no
 * native title bar) but shaped like Windows' own: flat 46 x 32 buttons in the corner,
 * grey on hover, red for close. Fixed to the top-right corner over every screen; each
 * screen's top bar keeps that corner free and acts as the drag area.
 */
export default function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(true);
  const line = useLineWidth();

  useEffect(() => {
    if (!win) return;
    win.isMaximized().then(setMaximized);
    const resized = win.onResized(() => win.isMaximized().then(setMaximized));
    // Like Windows, the glyphs dim while another window is in front.
    const focus = win.onFocusChanged(({ payload }) => setFocused(payload));
    return () => {
      resized.then((f) => f());
      focus.then((f) => f());
    };
  }, []);

  // macOS keeps its own traffic lights (titleBarStyle Overlay in tauri.macos.conf.json).
  if (!win || OS === "mac") return null;
  return (
    <div className={`window-controls ${focused ? "" : "blurred"}`} style={{ "--wc-line": line } as React.CSSProperties}>
      <button className="wc" onClick={() => win.minimize()} title="Minimize" aria-label="Minimize">
        <Minimize />
      </button>
      <button
        className="wc"
        onClick={() => win.toggleMaximize()}
        title={maximized ? "Restore" : "Maximize"}
        aria-label={maximized ? "Restore" : "Maximize"}
      >
        {maximized ? <Restore /> : <Maximize />}
      </button>
      <button className="wc close" onClick={() => win.close()} title="Close" aria-label="Close">
        <Close />
      </button>
    </div>
  );
}
