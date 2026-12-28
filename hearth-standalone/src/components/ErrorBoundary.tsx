import { Component, ReactNode } from "react";
import { ArrowClockwise } from "../icons";

/** If a screen ever crashes while drawing, show a way back instead of a blank window. */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };

  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }

  componentDidCatch(e: unknown) {
    console.error(e);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="crash" data-tauri-drag-region>
        <h1>Something went wrong</h1>
        <p className="muted">{this.state.error}</p>
        <button className="btn red" onClick={() => window.location.reload()}>
          <ArrowClockwise /> Reload Hearth
        </button>
      </div>
    );
  }
}
