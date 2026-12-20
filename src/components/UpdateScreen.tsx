import { useEffect, useState } from "react";
import { api, on, UpdateStatus } from "../api";
import { ArrowClockwise, DownloadSimple, Pause, Play, X } from "../icons";
import Logo from "./Logo";

/** Phases that mean "a newer version exists and must be installed". */
const REQUIRED = new Set(["available", "downloading", "paused", "verifying", "installing", "failed"]);

export function updateRequired(s: UpdateStatus | null): boolean {
  return !!s && REQUIRED.has(s.phase);
}

/** The updater's state, kept current. Checks again as soon as Windows says we're back online. */
export function useUpdate(): UpdateStatus | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    let alive = true;
    api.updateStatus().then((s) => alive && setStatus(s));
    const sub = on<UpdateStatus>("update", setStatus);
    const online = () => api.updateCheck();
    window.addEventListener("online", online);
    return () => {
      alive = false;
      sub.then((f) => f());
      window.removeEventListener("online", online);
    };
  }, []);
  return status;
}

function mb(bytes: number): string {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

function timeLeft(secs: number): string {
  if (!isFinite(secs) || secs <= 0) return "";
  if (secs < 60) return `about ${Math.max(1, Math.round(secs))} s left`;
  const m = Math.round(secs / 60);
  return `about ${m} min left`;
}

/**
 * Blocks the whole app until the new version is installed. The download can be
 * paused, resumed or cancelled, but there's no way past this screen without it.
 */
export default function UpdateScreen({ status }: { status: UpdateStatus }) {
  const { phase, version, current, notes, downloaded, total, speed, error } = status;
  const pct = total > 0 ? Math.min(100, (downloaded / total) * 100) : 0;
  const showBar = phase === "downloading" || phase === "paused" || phase === "verifying" || phase === "installing";

  let line = "";
  if (phase === "downloading") {
    line = [`${mb(downloaded)} of ${mb(total)}`, speed > 0 ? `${mb(speed)}/s` : "", timeLeft((total - downloaded) / speed)]
      .filter(Boolean)
      .join(" · ");
  } else if (phase === "paused") {
    line = `Paused at ${mb(downloaded)} of ${mb(total)}`;
  } else if (phase === "verifying") {
    line = "Checking the download…";
  } else if (phase === "installing") {
    line = "Installing. Hearth will open again by itself.";
  }

  return (
    <div className="update-screen">
      <div className="drag-strip" data-tauri-drag-region />
      <div className="welcome-glow" />
      <section className="update-card" aria-live="polite">
        <Logo size={40} />
        <h1>{phase === "installing" ? "Installing the update" : "A new version of Hearth is here"}</h1>
        <p className="update-sub">
          Hearth <b>{version}</b> has to be installed before you can carry on. You have {current}.
        </p>
        {notes && (
          <div className="update-notes">
            <span>What's new</span>
            <p>{notes}</p>
          </div>
        )}

        {showBar && (
          <div className="update-progress">
            <div
              className={`update-bar${phase === "paused" ? " paused" : ""}${phase === "verifying" || phase === "installing" ? " done" : ""}`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(pct)}
            >
              <i style={{ width: `${pct}%` }} />
            </div>
            <div className="update-line">
              <span>{line}</span>
              {phase !== "verifying" && phase !== "installing" && <span>{Math.floor(pct)}%</span>}
            </div>
          </div>
        )}
        {error && <p className="update-error">{error}</p>}

        <div className="update-actions">
          {phase === "available" && (
            <button className="btn red big" onClick={() => api.updateDownload()}>
              <DownloadSimple />
              Update now
            </button>
          )}
          {phase === "failed" && (
            <button className="btn red big" onClick={() => api.updateDownload()}>
              <ArrowClockwise />
              Try again
            </button>
          )}
          {phase === "downloading" && (
            <button className="btn grey" onClick={() => api.updatePause()}>
              <Pause />
              Pause
            </button>
          )}
          {phase === "paused" && (
            <button className="btn red" onClick={() => api.updateDownload()}>
              <Play />
              Resume
            </button>
          )}
          {(phase === "downloading" || phase === "paused") && (
            <button className="btn ghost" onClick={() => api.updateCancel()}>
              <X />
              Cancel
            </button>
          )}
        </div>
        {phase === "available" && total > 0 && <p className="update-foot">{mb(total)} download.</p>}
        {phase !== "installing" && phase !== "verifying" && (
          <p className="update-foot">This update is required. Hearth opens as soon as it's installed.</p>
        )}
      </section>
    </div>
  );
}
