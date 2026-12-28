import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, errText } from "../api";
import { FilmStrip, UploadSimple } from "../icons";
import { fmtDuration, fmtSize } from "./MovieCard";

type Preview = { title: string; size: number; duration: number; poster: string };

/** "This is the video, this is its name": nothing is added to the library until Upload. */
export default function UploadModal({ path, onUpload, onCancel }: { path: string; onUpload: (title: string) => void; onCancel: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const file = path.split(/[\\/]/).pop() ?? path;

  useEffect(() => {
    let alive = true;
    api
      .previewMovie(path)
      .then((p) => {
        if (!alive) return;
        setPreview(p);
        setTitle(p.title);
        setTimeout(() => input.current?.select(), 0);
      })
      .catch((e) => alive && setError(errText(e)));
    return () => {
      alive = false;
    };
  }, [path]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onCancel]);

  const name = title.replace(/\s+/g, " ").trim();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (preview && name) onUpload(name);
  }

  // Drawn on the page itself: inside the library panel its blur would box the pop-up in.
  return createPortal(
    <div className="modal-back">
      <form className="modal upload-modal" onSubmit={submit}>
        <h2>Add this video?</h2>
        <div className="upload-poster">
          {preview?.poster ? (
            <img src={preview.poster} alt="" draggable={false} />
          ) : (
            <div className="upload-poster-empty">{error ? <FilmStrip /> : <div className="spinner" />}</div>
          )}
        </div>
        <div className="upload-file" title={path}>
          <span className="clip">{file}</span>
          {preview && (
            <span className="muted upload-meta">
              {fmtSize(preview.size)}
              {preview.duration ? ` · ${fmtDuration(preview.duration)}` : ""}
            </span>
          )}
        </div>
        {error ? (
          <p className="error">{error}</p>
        ) : (
          <label className="upload-name">
            <span>Display Name</span>
            <input
              ref={input}
              className="input"
              value={title}
              maxLength={120}
              disabled={!preview}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="What should everyone see?"
            />
          </label>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            {error ? "Close" : "Cancel"}
          </button>
          {!error && (
            <button type="submit" className="btn red" disabled={!preview || !name}>
              <UploadSimple /> Upload
            </button>
          )}
        </div>
      </form>
    </div>,
    document.body,
  );
}
