import { useEffect, useRef, useState } from "react";
import type { Member } from "../api";
import type { VoiceController, VoiceState } from "../voice";
import { MicrophoneSlash, SpeakerHigh, Users } from "../icons";
import { avatarUri } from "../avatar";
import { Face } from "./AvatarPicker";

/** Everyone in the room as a row of avatars: who's online, who's talking, whose mic is off. */
export default function People({
  members,
  you,
  voice,
  max,
  onMe,
  elsewhere,
}: {
  members: Member[];
  you: string;
  voice: VoiceController | null;
  max?: number;
  /** Clicking your own avatar opens your profile. */
  onMe?: () => void;
  /** In the player: people who aren't in this video, and where they are ("watching Ember"). */
  elsewhere?: Record<string, string>;
}) {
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
        const where = elsewhere?.[m.id];
        const label = `${m.name}${me ? " (you, click to change)" : ""}${m.host ? " · host" : ""} · ${status}${where ? ` · ${where}` : ""}`;
        return (
          <span key={m.id} className="people-item">
            <button
              className={`avatar slot-${m.slot} ${avatarUri(m.avatar) ? "pic" : ""} ${talking ? "talking" : ""} ${m.reconnecting ? "away" : ""} ${where ? "elsewhere" : ""}`}
              title={label}
              aria-label={label}
              onClick={() => (me ? onMe?.() : voice && setOpen(open === m.id ? null : m.id))}
            >
              <Face avatar={m.avatar} name={m.name} />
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
        <span className="people-count" title={`${members.length} of up to ${max} people in the room`}>
          <Users /> {members.length}/{max}
        </span>
      )}
    </span>
  );
}
