import { useEffect, useState } from "react";
import { native, onUpdate, UpdateStatus } from "../server/native";
import { ArrowClockwise } from "../icons";

/** The updater's state, kept current. Checks again as soon as Windows says we're back online. */
export function useUpdate(): UpdateStatus | null {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    let alive = true;
    native.updateStatus().then((s) => alive && s && setStatus(s));
    const sub = onUpdate(setStatus);
    const online = () => native.updateCheck();
    window.addEventListener("online", online);
    return () => {
      alive = false;
      sub.then((f) => f());
      window.removeEventListener("online", online);
    };
  }, []);
  return status;
}

/** Phases worth showing: something is happening with a new version. */
const SHOWN = new Set(["downloading", "paused", "verifying", "ready", "installing", "failed"]);

function mb(bytes: number): string {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

function timeLeft(secs: number): string {
  if (!isFinite(secs) || secs <= 0) return "";
  if (secs < 60) return `about ${Math.max(1, Math.round(secs))} s left`;
  return `about ${Math.round(secs / 60)} min left`;
}

/**
 * Updates are automatic: Hearth finds, downloads and installs a new version by
 * itself. This small card in the corner only shows how far along it is; nobody has
 * to press anything and nothing is blocked.
 */
export default function UpdateProgress({ status }: { status: UpdateStatus | null }) {
  if (!status || !SHOWN.has(status.phase)) return null;
  const { phase, version, downloaded, total, speed } = status;
  const pct = total > 0 ? Math.min(100, (downloaded / total) * 100) : 0;

  let title = `Updating Hearth to ${version}`;
  let line = "";
  if (phase === "downloading") {
    line = [`${mb(downloaded)} of ${mb(total)}`, speed > 0 ? `${mb(speed)}/s` : "", timeLeft((total - downloaded) / speed)].filter(Boolean).join(" · ");
  } else if (phase === "paused") {
    line = "Connection lost. It carries on by itself.";
  } else if (phase === "verifying") {
    line = "Checking the download…";
  } else if (phase === "ready") {
    title = `Hearth ${version} is ready`;
    line = "It installs once nobody is connected.";
  } else if (phase === "installing") {
    title = `Installing Hearth ${version}`;
    line = "Hearth opens again by itself in a moment.";
  } else if (phase === "failed") {
    title = "The update didn't finish";
    line = "Hearth tries again by itself later.";
  }
  const done = phase === "verifying" || phase === "ready" || phase === "installing";

  return (
    <div className={`update-pill ${phase}`} role="status" aria-live="polite">
      <div className="update-pill-head">
        <ArrowClockwise className={phase === "downloading" || phase === "installing" ? "spin" : ""} />
        <b className="clip">{title}</b>
        {phase === "downloading" || phase === "paused" ? <span className="update-pct">{Math.floor(pct)}%</span> : null}
      </div>
      {phase !== "failed" && (
        <div
          className={`update-bar${phase === "paused" ? " paused" : ""}${done ? " done" : ""}`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(done ? 100 : pct)}
        >
          <i style={{ width: `${done ? 100 : pct}%` }} />
        </div>
      )}
      <span className="update-line">{line}</span>
    </div>
  );
}
