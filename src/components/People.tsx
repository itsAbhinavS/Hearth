import { useEffect, useRef, useState } from "react";
import type { Member } from "../api";
import type { VoiceController, VoiceState } from "../voice";
import { MicrophoneSlash, SpeakerHigh } from "../icons";

/** Everyone in the room as a row of avatars: who's online, who's talking, whose mic is off. */
export default function People({ members, you, voice, max }: { members: Member[]; you: string; voice: VoiceController | null; max?: number }) {
  const [s, setS] = useState<VoiceState | null>(voice?.state ?? null);
  const [open, setOpen] = useState<string | null>(null);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => (voice ? voice.subscribe(setS) : undefined), [voice]);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(null);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  return (
    <span className="people" ref={box}>
      {members.map((m) => {
        const me = m.id === you;
        const v = s?.peers[m.id];
        const micOn = me ? !!s?.micOn : !!v?.micOn;
        const talking = me ? !!s?.micOn && s.myLevel > 0.02 : (v?.level ?? 0) > 0.01;
        const status = m.reconnecting ? "reconnecting…" : m.online ? (micOn ? "mic on" : "mic off") : "offline";
        const label = `${m.name}${me ? " (you)" : ""}${m.host ? " · host" : ""} · ${status}`;
        return (
          <span key={m.id} className="people-item">
            <button
              className={`avatar slot-${m.slot} ${talking ? "talking" : ""} ${m.reconnecting ? "away" : ""}`}
              title={label}
              aria-label={label}
              onClick={() => !me && voice && setOpen(open === m.id ? null : m.id)}
            >
              {m.name.charAt(0).toUpperCase()}
              <span className={`dot ${m.online ? "on" : ""} ${m.reconnecting ? "away" : ""}`} />
              {m.online && !micOn && (
                <span className="mic-off">
                  <MicrophoneSlash />
                </span>
              )}
            </button>
            {open === m.id && voice && (
              <span className="people-pop">
                <span className="people-pop-name">
                  <SpeakerHigh /> {m.name}
                </span>
                <input
                  className="volume"
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={v?.volume ?? 1}
                  onChange={(e) => voice.setVolume(m.id, Number(e.target.value))}
                  title={`${m.name}'s volume`}
                />
              </span>
            )}
          </span>
        );
      })}
      {max !== undefined && (
        <span className="people-count" title={`Up to ${max} people in a room`}>
          {members.length}/{max}
        </span>
      )}
    </span>
  );
}
