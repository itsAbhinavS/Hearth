import { useEffect, useState } from "react";
import { api, errText, isCancelled, on, MovieInfo } from "../api";
import { Trash } from "../icons";

export function HostingModal({ onReady, onCancel }: { onReady: (invite: string) => void; onCancel: () => void }) {
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    api
      .hostStart()
      .then((invite) => !cancelled && onReady(invite))
      .catch((e) => !cancelled && !isCancelled(e) && setError(errText(e)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="modal-back">
      <div className="modal">
        <h2>{error ? "Couldn't start the room" : "Creating your room…"}</h2>
        {error ? (
          <p className="error">{error}</p>
        ) : (
          <>
            <div className="spinner" />
            <p className="muted">Getting your computer ready. This takes a few seconds.</p>
          </>
        )}
        <div className="modal-actions">
          <button className="btn ghost" onClick={onCancel}>
            {error ? "Close" : "Cancel"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function JoinModal({ onJoined, onCancel }: { onJoined: (hostName: string) => void; onCancel: () => void }) {
  const [invite, setInvite] = useState("");
  const [stage, setStage] = useState<"enter" | "finding" | "waiting">("enter");
  const ready = /hearth-/i.test(invite) && invite.replace(/\s/g, "").length > 30;
  const [error, setError] = useState("");

  useEffect(() => {
    const un = on("join-waiting", () => setStage("waiting"));
    return () => {
      un.then((f) => f());
    };
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready || stage !== "enter") return;
    setError("");
    setStage("finding");
    try {
      const info = await api.join(invite);
      onJoined(info.hostName);
    } catch (err) {
      if (isCancelled(err)) return;
      setError(errText(err));
      setStage("enter");
    }
  }

  function cancel() {
    if (stage !== "enter") api.leave();
    onCancel();
  }

  return (
    <div className="modal-back">
      <form className="modal" onSubmit={submit}>
        <h2>Join a room</h2>
        {stage === "enter" ? (
          <>
            <p className="muted">Paste the invite the host sent you.</p>
            <textarea
              autoFocus
              className="input invite"
              rows={3}
              spellCheck={false}
              value={invite}
              onChange={(e) => setInvite(e.target.value)}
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
        ) : (
          <>
            <div className="spinner" />
            <p className="muted" style={{ textAlign: "center" }}>
              {stage === "finding" ? "Connecting to the host…" : "Waiting for the host to let you in…"}
            </p>
          </>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={cancel}>
            Cancel
          </button>
          {stage === "enter" && (
            <button className="btn red" disabled={!ready}>
              Join
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

export function JoinRequestModal({
  name,
  waiting = 0,
  onAnswer,
}: {
  name: string;
  /** More people asking after this one. */
  waiting?: number;
  onAnswer: (accept: boolean, remember: boolean) => void;
}) {
  const [remember, setRemember] = useState(true);
  return (
    <div className="modal-back">
      <div className="modal">
        <h2>{name} wants to join</h2>
        <p className="muted">They'll see your library and watch together with everyone in the room.</p>
        <label className="check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>
            Remember {name}. Next time they can join from their Home screen, without an invite.
          </span>
        </label>
        {waiting > 0 && (
          <p className="muted queue-note">
            {waiting === 1 ? "1 more person is" : `${waiting} more people are`} waiting to join after {name}.
          </p>
        )}
        <div className="modal-actions">
          <button className="btn ghost" onClick={() => onAnswer(false, false)}>
            Decline
          </button>
          <button className="btn red" onClick={() => onAnswer(true, remember)}>
            Let them in
          </button>
        </div>
      </div>
    </div>
  );
}

/** Joining a remembered person's room directly: no invite, no waiting for approval. */
export function PartnerJoinModal({
  partner,
  onJoined,
  onCancel,
}: {
  partner: { id: string; name: string };
  onJoined: (hostName: string) => void;
  onCancel: () => void;
}) {
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    api
      .joinPartner(partner.id)
      .then((info) => !cancelled && onJoined(info.hostName))
      .catch((e) => !cancelled && !isCancelled(e) && setError(errText(e)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="modal-back">
      <div className="modal">
        <h2>{error ? "Couldn't join" : `Joining ${partner.name}'s room…`}</h2>
        {error ? <p className="error">{error}</p> : <div className="spinner" />}
        <div className="modal-actions">
          <button
            className="btn ghost"
            onClick={() => {
              if (!error) api.leave();
              onCancel();
            }}
          >
            {error ? "Close" : "Cancel"}
          </button>
        </div>
      </div>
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

/** "Remove Ember?" Hearth forgets it; the file stays. `note` says what that means here. */
export function DeleteModal({ movie, note, onDone, onCancel }: { movie: MovieInfo; note: string; onDone: () => void; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function remove() {
    setBusy(true);
    setError("");
    try {
      await api.deleteMovie(movie.id);
      onDone();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  }
  return (
    <div className="modal-back">
      <div className="modal">
        <h2>Remove this video?</h2>
        <b className="clip delete-title" title={movie.title}>
          {movie.title}
        </b>
        <p className="muted">{note}</p>
        {error && <p className="error">{error}</p>}
        <div className="modal-actions">
          <button className="btn ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn red" onClick={remove} disabled={busy}>
            <Trash /> {busy ? "Removing…" : "Remove"}
          </button>
        </div>
      </div>
    </div>
  );
}
