import { useEffect, useRef, useState } from "react";
import { client, errText, local, MovieInfo } from "../api";
import { findToken } from "../shared/token";
import { Trash } from "../icons";

const LAST_TOKEN = "hearth-web-token";

/** The token used last, so joining again is one click. */
export function lastToken(): string {
  try {
    return localStorage.getItem(LAST_TOKEN) ?? "";
  } catch {
    return "";
  }
}

/**
 * Joining Hearth Server with the token its host copied from the app. `auto` joins
 * straight away (the page was reloaded while connected).
 */
export function JoinModal({ auto, onJoined, onCancel }: { auto?: string; onJoined: (token: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(auto ?? lastToken());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const token = findToken(text);

  async function join(t: string) {
    setError("");
    setBusy(true);
    try {
      await client.join(t);
      if (!alive.current) return;
      try {
        localStorage.setItem(LAST_TOKEN, t);
      } catch {
        /* storage blocked */
      }
      onJoined(t);
    } catch (err) {
      if (!alive.current) return;
      setError(errText(err));
      setBusy(false);
    }
  }

  useEffect(() => {
    alive.current = true;
    if (auto) void join(auto);
    return () => {
      alive.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (token && !busy) void join(token);
  }

  function cancel() {
    if (busy) client.leave();
    onCancel();
  }

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && cancel();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  return (
    <div className="modal-back">
      <form className="modal" onSubmit={submit}>
        <h2>{busy ? "Joining…" : "Join a server"}</h2>
        {busy ? (
          <>
            <div className="spinner" />
            <p className="muted" style={{ textAlign: "center" }}>
              Finding the server. This takes a few seconds.
            </p>
          </>
        ) : (
          <>
            <p className="muted">Paste the token from Hearth Server. Whoever runs it can copy it from the app.</p>
            <textarea
              autoFocus
              className="input invite"
              rows={2}
              spellCheck={false}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder="hearth-…"
            />
            {error && <p className="error">{error}</p>}
          </>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={cancel}>
            Cancel
          </button>
          {!busy && (
            <button className="btn red" disabled={!token}>
              Join
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

export function Toast({
  children,
  actions,
}: {
  children: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="toast">
      <div>{children}</div>
      {actions && <div className="actions">{actions}</div>}
    </div>
  );
}

/** "Remove Ember?" It only leaves Hearth: the file stays on this computer. */
export function DeleteModal({ movie, onDone, onCancel }: { movie: MovieInfo; onDone: () => void; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  async function remove() {
    setBusy(true);
    await local.remove(movie.id);
    onDone();
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onCancel]);
  return (
    <div className="modal-back">
      <div className="modal">
        <h2>Remove this video?</h2>
        <b className="clip delete-title" title={movie.title}>
          {movie.title}
        </b>
        <p className="muted">It leaves Hearth for everyone. The file stays on your computer, and you can add it again any time.</p>
        <div className="modal-actions">
          <button className="btn ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn red" onClick={remove} disabled={busy}>
            <Trash /> Remove
          </button>
        </div>
      </div>
    </div>
  );
}
