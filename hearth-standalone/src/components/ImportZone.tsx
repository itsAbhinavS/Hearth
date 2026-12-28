import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errText } from "../api";
import { Plus } from "../icons";
import UploadModal, { type Added } from "./UploadModal";

/** Files the window may be able to play; the add pop-up checks each one for real. */
const VIDEO_EXT = ["mp4", "m4v", "mov", "webm", "mkv", "ogv"];

/** The "+" tile: drag a video anywhere on the window, or click to pick one. */
export default function ImportZone({ onImported }: { onImported: () => void }) {
  const [over, setOver] = useState(false);
  const [error, setError] = useState("");
  /** Picked or dropped files waiting for the add pop-up, one at a time. */
  const [asking, setAsking] = useState<string[]>([]);
  /** Adds run one after another. */
  const queue = useRef<Promise<void>>(Promise.resolve());

  function importPaths(paths: string[]) {
    setError("");
    const videos = paths.filter((p) => VIDEO_EXT.includes(p.split(".").pop()?.toLowerCase() ?? ""));
    if (videos.length < paths.length) setError("That doesn't look like a video Hearth can play. MP4 and WebM work.");
    // Nothing is added until the person says so in the pop-up.
    setAsking((a) => [...a, ...videos.filter((p) => !a.includes(p))]);
  }

  function add(path: string, v: Added) {
    setAsking((a) => a.filter((p) => p !== path));
    queue.current = queue.current.then(async () => {
      try {
        await api.importMovie(path, v.title, v.duration, v.poster);
        onImported();
      } catch (e) {
        setError(errText(e));
      }
    });
  }

  useEffect(() => {
    const un = getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === "over" || e.payload.type === "enter") setOver(true);
      else if (e.payload.type === "leave") setOver(false);
      else if (e.payload.type === "drop") {
        setOver(false);
        importPaths(e.payload.paths);
      }
    });
    return () => {
      un.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function pick() {
    const picked = await open({
      multiple: true,
      filters: [{ name: "Videos", extensions: VIDEO_EXT }],
    });
    if (picked) importPaths(Array.isArray(picked) ? picked : [picked]);
  }

  return (
    <>
      {asking[0] && <UploadModal key={asking[0]} path={asking[0]} onUpload={(v) => add(asking[0], v)} onCancel={() => setAsking((a) => a.slice(1))} />}
      <div className={`dropzone ${over ? "over" : ""}`} onClick={pick}>
        <div>
          <span className="plus">
            <Plus />
          </span>
          Drop a video or clip here
          <br />
          or click to add
          {error && (
            <p className="error" style={{ marginTop: 8 }}>
              {error}
            </p>
          )}
        </div>
      </div>
    </>
  );
}
