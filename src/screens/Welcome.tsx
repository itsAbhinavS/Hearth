import { useState } from "react";
import Logo from "../components/Logo";

export default function Welcome({ onDone }: { onDone: (name: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      await onDone(name.trim());
    } catch (err) {
      setError(String(err));
      setBusy(false);
    }
  }

  return (
    <div className="welcome">
      <div className="drag-strip" data-tauri-drag-region />
      <div className="welcome-glow" />
      <form className="welcome-card" onSubmit={submit}>
        <Logo size={44} />
        <h1>What should we call you?</h1>
        <p className="muted">Your partner will see this name when you watch together.</p>
        <input
          autoFocus
          className="input big"
          placeholder="Your name"
          maxLength={32}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {error && <p className="error">{error}</p>}
        <button className="btn red big" disabled={!name.trim() || busy}>
          Continue
        </button>
      </form>
    </div>
  );
}
