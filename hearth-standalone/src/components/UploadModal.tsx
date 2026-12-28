import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, errText } from "../api";
import { FilmStrip, UploadSimple } from "../icons";
import { fmtDuration, fmtSize } from "./MovieCard";

type Preview = { title: string; size: number; url: string };
export type Added = { title: string; duration: number; poster: string };

const CANT_PLAY = "This video can't play in Hearth. MP4 (H.264) and WebM videos work.";

/** "This is the video, this is its name": nothing is added until Add. The window plays
 * the file once, hidden and muted, to check it plays here, read its length and take a
 * poster frame. Nothing is copied: Hearth streams the video from where it is. */
export default function UploadModal({ path, onUpload, onCancel }: { path: string; onUpload: (v: Added) => void; onCancel: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [checked, setChecked] = useState<{ duration: number; poster: string } | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const probe = useRef<HTMLVideoElement>(null);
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

  // A file the window can't even open within a while won't play either.
  useEffect(() => {
    if (!preview || checked || error) return;
    const t = window.setTimeout(() => setError(CANT_PLAY), 20000);
    return () => clearTimeout(t);
  }, [preview, checked, error]);

  function loaded() {
    const v = probe.current;
    if (!v) return;
    if (!v.videoWidth || !Number.isFinite(v.duration)) return setError(CANT_PLAY);
    // A frame a little way in, past any black opening.
    v.currentTime = Math.min(v.duration * 0.1, 30);
  }

  function seeked() {
    const v = probe.current;
    if (!v || checked) return;
    let poster = "";
    try {
      const w = 480;
      const c = document.createElement("canvas");
      c.width = w;
      c.height = Math.round((w * v.videoHeight) / v.videoWidth);
      c.getContext("2d")!.drawImage(v, 0, 0, c.width, c.height);
      poster = c.toDataURL("image/jpeg", 0.8);
    } catch {
      /* no poster, the name shows instead */
    }
    setChecked({ duration: v.duration, poster });
    v.removeAttribute("src");
    v.load();
  }

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onCancel]);

  const name = title.replace(/\s+/g, " ").trim();
  const ready = !!preview && !!checked && !error;
  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (ready && name) onUpload({ title: name, duration: checked!.duration, poster: checked!.poster });
  }

  // Drawn on the page itself: inside the library panel its blur would box the pop-up in.
  return createPortal(
    <div className="modal-back">
      {preview && !checked && !error && (
        <video ref={probe} src={preview.url} crossOrigin="anonymous" muted preload="auto" style={{ display: "none" }} onLoadedData={loaded} onSeeked={seeked} onError={() => setError(CANT_PLAY)} />
      )}
      <form className="modal upload-modal" onSubmit={submit}>
        <h2>Add this video?</h2>
        <div className="upload-poster">
          {checked?.poster ? (
            <img src={checked.poster} alt="" draggable={false} />
          ) : (
            <div className="upload-poster-empty">{error || checked ? <FilmStrip /> : <div className="spinner" />}</div>
          )}
        </div>
        <div className="upload-file" title={path}>
          <span className="clip">{file}</span>
          {preview && (
            <span className="muted upload-meta">
              {fmtSize(preview.size)}
              {checked?.duration ? ` · ${fmtDuration(checked.duration)}` : ""}
            </span>
          )}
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
                disabled={!preview}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="What should everyone see?"
              />
            </label>
            <p className="muted upload-note">Nothing is copied. Hearth plays it from where it is, so keep the file there.</p>
          </>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            {error ? "Close" : "Cancel"}
          </button>
          {!error && (
            <button type="submit" className="btn red" disabled={!ready || !name}>
              <UploadSimple /> Add
            </button>
          )}
        </div>
      </form>
    </div>,
    document.body,
  );
}
