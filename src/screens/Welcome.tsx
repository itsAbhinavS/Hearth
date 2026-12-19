import { useState } from "react";
import Logo from "../components/Logo";
import { ArrowRight, Heart, Lightning, Microphone, PlayPause, ShieldCheck } from "../icons";

const FEATURES = [
  { icon: <ShieldCheck />, title: "No servers", text: "Your PC is the host. Fully private." },
  { icon: <Microphone />, title: "Voice built in", text: "Talk like you're on the same couch." },
  { icon: <PlayPause />, title: "Always in sync", text: "Either of you can play, pause or seek." },
  { icon: <Lightning />, title: "Starts right away", text: "The movie plays while it downloads." },
];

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
          <Logo size={52} />
          <h1>Movie night, miles apart.</h1>
          <p className="lede">
            Watch your own movies together, perfectly in sync, and talk while you watch. Straight from one
            computer to the other.
          </p>
          <ul className="features">
            {FEATURES.map((f) => (
              <li className="feature" key={f.title}>
                <span className="feature-icon">{f.icon}</span>
                <span>
                  <b>{f.title}</b>
                  <span className="feature-text">{f.text}</span>
                </span>
              </li>
            ))}
          </ul>
          <p className="audience">
            <Heart />
            Made for long-distance couples, friends and family.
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
