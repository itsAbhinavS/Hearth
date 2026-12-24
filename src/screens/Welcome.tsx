import { useState } from "react";
import Logo from "../components/Logo";
import { ArrowRight } from "../icons";

/** First launch: a short intro, then the name. Shown only until a name is saved. */
export default function Welcome({ onDone }: { onDone: (name: string) => Promise<void> }) {
  const [step, setStep] = useState<"intro" | "name">("intro");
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
      {step === "intro" ? (
        <section className="intro">
          <h1 className="intro-title">
            <span>Welcome to</span>
            <Logo size={56} />
          </h1>
          <p className="lede">
            Watch anything <em className="hl">in perfect sync</em> with <em className="hl">live voice chat</em>, straight
            from your own PC with <em className="hl">no servers</em>. Made for{" "}
            <em className="hl warm">friends and family</em>.
          </p>
          <button className="btn red big" onClick={() => setStep("name")}>
            Get started
            <ArrowRight />
          </button>
        </section>
      ) : (
        <form className="welcome-card" onSubmit={submit}>
          <h1>What should we call you?</h1>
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
      )}
    </div>
  );
}
