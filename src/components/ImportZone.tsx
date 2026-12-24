import { useEffect, useState } from "react";
import { errText, local } from "../api";
import { dropped, isVideoFile, Picked, pickFiles } from "../client/local";
import { Plus } from "../icons";
import UploadModal from "./UploadModal";

/**
 * The "+" tile: drop a video anywhere on the page, or click to pick one. Nothing is
 * uploaded: the video is listed and stays on this computer.
 */
export default function ImportZone({ onAdded }: { onAdded?: (title: string) => void }) {
  const [over, setOver] = useState(false);
  const [error, setError] = useState("");
  /** Picked or dropped files waiting for the pop-up, one at a time. */
  const [asking, setAsking] = useState<Picked[]>([]);

  function take(picked: Picked[]) {
    setError("");
    const videos = picked.filter((p) => isVideoFile(p.file));
    if (videos.length < picked.length) setError("That doesn't look like a video file.");
    // A video that's already listed just opens again: no need to ask.
    const fresh = videos.filter((p) => {
      const known = local.same(p.file);
      if (known) void local.relink(known.id, p.file, p.handle);
      return !known;
    });
    setAsking((a) => [...a, ...fresh.filter((v) => !a.some((x) => x.file === v.file))]);
  }

  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setOver(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setOver(false);
    };
    const overFn = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const drop = (e: DragEvent) => {
      if (!e.dataTransfer || !hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setOver(false);
      dropped(e.dataTransfer).then(take, (err) => setError(errText(err)));
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", overFn);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", overFn);
      window.removeEventListener("drop", drop);
    };
  }, []);

  const current = asking[0];
  return (
    <>
      {current && (
        <UploadModal
          key={`${current.file.name}:${current.file.size}:${current.file.lastModified}`}
          file={current.file}
          onAdd={(title, info) => {
            setAsking((a) => a.slice(1));
            local.add(current.file, title, info, current.handle).then(
              () => onAdded?.(title),
              (e) => setError(errText(e)),
            );
          }}
          onCancel={() => setAsking((a) => a.slice(1))}
        />
      )}
      <div className={`dropzone ${over ? "over" : ""}`} onClick={() => pickFiles(true).then(take)} role="button" tabIndex={0}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), pickFiles(true).then(take))}>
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
    </>
  );
}
