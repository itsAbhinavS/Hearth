import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import ErrorBoundary from "./components/ErrorBoundary";
import { IconContext } from "./icons";
import "@fontsource-variable/inter";
import "./styles.css";
import { OS, WEB } from "./platform";

if (WEB) document.documentElement.classList.add("web");
// The desktop app's title bar differs per system (macOS keeps its own buttons).
else document.documentElement.classList.add(`os-${OS}`);

// Hearth web (the browser) and Hearth Server (the desktop app) share this entry; each
// build keeps only its own screens.
const Root = WEB ? lazy(() => import("./App")) : lazy(() => import("./server/ServerApp"));

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <IconContext.Provider value={{ weight: "fill", size: "1.15em", color: "currentColor" }}>
      <ErrorBoundary>
        <Suspense fallback={<div className="splash" />}>
          <Root />
        </Suspense>
      </ErrorBoundary>
    </IconContext.Provider>
  </React.StrictMode>,
);
