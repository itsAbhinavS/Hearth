import { useEffect, useState } from "react";
import { api, errText, on } from "../api";

export function HostingModal({ onReady, onCancel }: { onReady: (code: string) => void; onCancel: () => void }) {
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    api
      .hostStart()
      .then((code) => !cancelled && onReady(code))
      .catch((e) => !cancelled && setError(errText(e)));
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
            <p className="muted">Getting your computer ready and announcing the room. This takes a few seconds.</p>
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
  const [code, setCode] = useState("");
  const [stage, setStage] = useState<"enter" | "finding" | "waiting">("enter");
  const [error, setError] = useState("");

  useEffect(() => {
    const un = on("join-waiting", () => setStage("waiting"));
    return () => {
      un.then((f) => f());
    };
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (code.length !== 6) return;
    setError("");
    setStage("finding");
    try {
      const info = await api.join(code);
      onJoined(info.hostName);
    } catch (err) {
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
        <h2>Join your partner</h2>
        {stage === "enter" ? (
          <>
            <p className="muted">Enter the 6-digit code from the host's screen.</p>
            <input
              autoFocus
              className="input code"
              inputMode="numeric"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              placeholder="······"
            />
            {error && <p className="error">{error}</p>}
          </>
        ) : (
          <>
            <div className="spinner" />
            <p className="muted" style={{ textAlign: "center" }}>
              {stage === "finding" ? "Finding the room…" : "Waiting for the host to let you in…"}
            </p>
          </>
        )}
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={cancel}>
            Cancel
          </button>
          {stage === "enter" && (
            <button className="btn red" disabled={code.length !== 6}>
              Join
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

export function JoinRequestModal({ name, onAnswer }: { name: string; onAnswer: (accept: boolean) => void }) {
  return (
    <div className="modal-back">
      <div className="modal">
        <h2>{name} wants to join</h2>
        <p className="muted">They'll see your movies and watch together with you.</p>
        <div className="modal-actions">
          <button className="btn ghost" onClick={() => onAnswer(false)}>
            Decline
          </button>
          <button className="btn red" onClick={() => onAnswer(true)}>
            Let them in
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
