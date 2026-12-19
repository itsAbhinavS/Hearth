import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowCircleDownLeft, ArrowCircleUpRight, MinusCircle, XCircle } from "../icons";

const win = getCurrentWindow();

/**
 * Minimize / maximize / close, drawn by Hearth instead of Windows (the window has no
 * native title bar). Fixed to the top-right corner over every screen; each screen's
 * top bar keeps that corner free and acts as the drag area.
 */
export default function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    win.isMaximized().then(setMaximized);
    const un = win.onResized(() => win.isMaximized().then(setMaximized));
    return () => {
      un.then((f) => f());
    };
  }, []);

  return (
    <div className="window-controls">
      <button className="wc" onClick={() => win.minimize()} title="Minimize" aria-label="Minimize">
        <MinusCircle />
      </button>
      <button
        className="wc"
        onClick={() => win.toggleMaximize()}
        title={maximized ? "Restore" : "Maximize"}
        aria-label={maximized ? "Restore" : "Maximize"}
      >
        {maximized ? <ArrowCircleDownLeft /> : <ArrowCircleUpRight />}
      </button>
      <button className="wc close" onClick={() => win.close()} title="Close" aria-label="Close">
        <XCircle />
      </button>
    </div>
  );
}
