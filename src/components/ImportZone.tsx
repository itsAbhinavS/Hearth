import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errText, on } from "../api";
import { DownloadSimple, Plus } from "../icons";
import UploadModal from "./UploadModal";

type Job = { title: string; stage: string; progress: number };

const VIDEO_EXT = ["mp4", "mkv", "avi", "mov", "m4v", "webm", "wmv", "flv", "ts", "mpg", "mpeg"];

/** The "+" tile: drag a video anywhere on the window, or click to pick one. */
export default function ImportZone({ onImported }: { onImported: () => void }) {
  const [over, setOver] = useState(false);
  const [jobs, setJobs] = useState<Record<string, Job>>({});
  const [error, setError] = useState("");
  const [ffmpeg, setFfmpeg] = useState<"ok" | "missing" | "installing">("ok");
  /** Picked or dropped files waiting for the upload pop-up, one at a time. */
  const [asking, setAsking] = useState<string[]>([]);
  /** Uploads run one after another. */
  const queue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    api.ffmpegStatus().then((ok) => setFfmpeg(ok ? "ok" : "missing"));
  }, []);

  async function installFfmpeg() {
    setError("");
    setFfmpeg("installing");
    try {
      await api.ffmpegInstall();
      setFfmpeg("ok");
    } catch (e) {
      setError(errText(e));
      setFfmpeg("missing");
    }
  }

  async function importPaths(paths: string[]) {
    setError("");
    if (!(await api.ffmpegStatus())) {
      setFfmpeg("missing");
      return;
    }
    const videos = paths.filter((p) => VIDEO_EXT.includes(p.split(".").pop()?.toLowerCase() ?? ""));
    if (videos.length < paths.length) setError("That doesn't look like a video file.");
    // Nothing is added until the person says so in the upload pop-up.
    setAsking((a) => [...a, ...videos.filter((p) => !a.includes(p))]);
  }

  function upload(path: string, title: string) {
    setAsking((a) => a.filter((p) => p !== path));
    setJobs((j) => ({ ...j, [path]: { title, stage: "Waiting", progress: 0 } }));
    queue.current = queue.current.then(async () => {
      try {
        await api.importMovie(path, title);
        onImported();
      } catch (e) {
        setError(errText(e));
      } finally {
        setJobs((j) => {
          const next = { ...j };
          delete next[path];
          return next;
        });
      }
    });
  }

  useEffect(() => {
    const un1 = getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === "over" || e.payload.type === "enter") setOver(true);
      else if (e.payload.type === "leave") setOver(false);
      else if (e.payload.type === "drop") {
        setOver(false);
        importPaths(e.payload.paths);
      }
    });
    const un2 = on<{ path: string; title: string; stage: string; progress: number }>("import-progress", (p) =>
      setJobs((j) => ({ ...j, [p.path]: { title: p.title, stage: p.stage, progress: p.progress } })),
    );
    return () => {
      un1.then((f) => f());
      un2.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function pick() {
    if (ffmpeg !== "ok") return;
    const picked = await open({
      multiple: true,
      filters: [{ name: "Videos", extensions: VIDEO_EXT }],
    });
    if (picked) importPaths(Array.isArray(picked) ? picked : [picked]);
  }

  return (
    <>
      {asking[0] && (
        <UploadModal key={asking[0]} path={asking[0]} onUpload={(title) => upload(asking[0], title)} onCancel={() => setAsking((a) => a.slice(1))} />
      )}
      {Object.entries(jobs).map(([path, job]) => (
        <div className="import-card" key={path}>
          <b className="clip" title={job.title}>
            {job.title}
          </b>
          <span className="muted">
            {job.stage} {job.progress > 0 && `${Math.floor(job.progress * 100)}%`}
          </span>
          <div className="progress">
            <div style={{ width: `${job.progress * 100}%` }} />
          </div>
        </div>
      ))}
      {ffmpeg !== "ok" ? (
        <div className="dropzone" style={{ cursor: "default" }}>
          <div>
            <b style={{ color: "#fff" }}>One-time setup to add videos</b>
            <p style={{ margin: "6px 0 12px" }}>
              Hearth uses ffmpeg (free) to get videos ready for streaming. Only the host needs it.
            </p>
            {ffmpeg === "installing" ? (
              <span>
                <span className="spinner" style={{ width: 26, height: 26, borderWidth: 3, display: "inline-block", verticalAlign: "middle" }} /> Installing, about a minute…
              </span>
            ) : (
              <button className="btn red small" onClick={installFfmpeg}>
                <DownloadSimple /> Install ffmpeg
              </button>
            )}
            {error && <p className="error" style={{ marginTop: 8 }}>{error}</p>}
          </div>
        </div>
      ) : (
      <div className={`dropzone ${over ? "over" : ""}`} onClick={pick}>
        <div>
          <span className="plus">
            <Plus />
          </span>
          Drop a video or clip here
          <br />
          or click to add
          {error && <p className="error" style={{ marginTop: 8 }}>{error}</p>}
        </div>
      </div>
      )}
    </>
  );
}
