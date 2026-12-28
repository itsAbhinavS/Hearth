import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { errText } from "../api";
import { inspect, Inspected } from "../client/local";
import { FilmStrip, Plus } from "../icons";
import { fmtDuration, fmtSize } from "./MovieCard";

/**
 * "This is the video, this is its name": nothing is added until Add. The file is only
 * read here (length, a thumbnail) and stays on this computer.
 */
export default function UploadModal({ file, onAdd, onCancel }: { file: File; onAdd: (title: string, info: Inspected) => void; onCancel: () => void }) {
  const [info, setInfo] = useState<Inspected | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    inspect(file)
      .then((p) => {
        if (!alive) return;
        setInfo(p);
        setTitle(p.title);
        setTimeout(() => input.current?.select(), 0);
      })
      .catch((e) => alive && setError(errText(e)));
    return () => {
      alive = false;
    };
  }, [file]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onCancel]);

  const name = title.replace(/\s+/g, " ").trim();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (info && name) onAdd(name, info);
  }

  // Drawn on the page itself: inside the library panel its blur would box the pop-up in.
  return createPortal(
    <div className="modal-back">
      <form className="modal upload-modal" onSubmit={submit}>
        <h2>Add this video?</h2>
        <div className="upload-poster">
          {info?.thumb ? (
            <img src={info.thumb} alt="" draggable={false} />
          ) : (
            <div className="upload-poster-empty">{error || info ? <FilmStrip /> : <div className="spinner" />}</div>
          )}
        </div>
        <div className="upload-file" title={file.name}>
          <span className="clip">{file.name}</span>
          <span className="muted upload-meta">
            {fmtSize(file.size)}
            {info?.duration ? ` · ${fmtDuration(info.duration)}` : ""}
          </span>
        </div>
        {error ? (
          <p className="error">{error}</p>
        ) : (
          <>
            <label className="upload-name">
              <span>Display Name</span>
              <input
                ref={input}
                className="input"
                value={title}
                maxLength={120}
                disabled={!info}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="What should everyone see?"
              />
            </label>
            <p className="muted upload-note">It stays on your computer. Others stream it from you while you have Hearth open.</p>
          </>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            {error ? "Close" : "Cancel"}
          </button>
          {!error && (
            <button type="submit" className="btn red" disabled={!info || !name}>
              <Plus /> Add
            </button>
          )}
        </div>
      </form>
    </div>,
    document.body,
  );
}
