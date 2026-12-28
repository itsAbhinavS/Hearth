import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./components/ErrorBoundary";
import { IconContext } from "./icons";
import "@fontsource-variable/inter";
import "./styles.css";
import { PHONE, WEB } from "./platform";

if (WEB) document.documentElement.classList.add("web");
if (PHONE) document.documentElement.classList.add("phone");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <IconContext.Provider value={{ weight: "fill", size: "1.15em", color: "currentColor" }}>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </IconContext.Provider>
  </React.StrictMode>,
);
