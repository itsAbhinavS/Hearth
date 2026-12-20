import { useEffect, useState } from "react";
import type { VoiceController, VoiceState } from "../voice";
import { Microphone, MicrophoneSlash } from "../icons";

/** Mic on/off with a live level ring. Who else is talking shows on their avatar (People). */
export default function VoiceButton({ voice }: { voice: VoiceController }) {
  const [s, setS] = useState<VoiceState>(voice.state);
  useEffect(() => voice.subscribe(setS), [voice]);
  const ring = s.micOn ? Math.min(1, s.myLevel * 8) : 0;

  return (
    <button
      className={`mic-btn ${s.micOn ? "on" : ""}`}
      style={{ boxShadow: s.micOn ? `0 0 0 ${2 + ring * 6}px rgba(70, 211, 105, ${0.35 + ring * 0.5})` : undefined }}
      onClick={() => voice.toggleMic()}
      disabled={s.starting}
      title={s.micOn ? "Turn mic off" : "Turn mic on to talk"}
    >
      {s.micOn ? <Microphone /> : <MicrophoneSlash />}
    </button>
  );
}
