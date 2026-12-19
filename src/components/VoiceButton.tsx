import { useEffect, useState } from "react";
import type { VoiceController, VoiceState } from "../voice";
import { Microphone, MicrophoneSlash, SpeakerHigh } from "../icons";

/** Mic on/off with a live level ring, plus the other person's speaking glow. */
export default function VoiceButton({ voice, partnerName }: { voice: VoiceController; partnerName: string | null }) {
  const [s, setS] = useState<VoiceState>(voice.state);
  const [showVol, setShowVol] = useState(false);
  useEffect(() => voice.subscribe(setS), [voice]);

  const ring = s.micOn ? Math.min(1, s.myLevel * 8) : 0;
  const partnerTalking = s.partnerLevel > 0.01;

  return (
    <span className="voice" onMouseLeave={() => setShowVol(false)}>
      {partnerName && (
        <span
          className={`voice-partner ${partnerTalking ? "talking" : ""}`}
          title={s.partnerMicOn ? `${partnerName}'s mic is on` : `${partnerName}'s mic is off`}
          onClick={() => setShowVol((v) => !v)}
        >
          {s.partnerMicOn ? <SpeakerHigh /> : <MicrophoneSlash />} {partnerName}
          {showVol && (
            <input
              className="volume"
              type="range"
              min={0}
              max={1.5}
              step={0.05}
              value={s.partnerVolume}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => voice.setPartnerVolume(Number(e.target.value))}
              title={`${partnerName}'s volume`}
            />
          )}
        </span>
      )}
      <button
        className={`mic-btn ${s.micOn ? "on" : ""}`}
        style={{ boxShadow: s.micOn ? `0 0 0 ${2 + ring * 6}px rgba(70, 211, 105, ${0.35 + ring * 0.5})` : undefined }}
        onClick={() => voice.toggleMic()}
        disabled={s.starting}
        title={s.micOn ? "Turn mic off" : "Turn mic on to talk"}
      >
        {s.micOn ? <Microphone /> : <MicrophoneSlash />}
      </button>
    </span>
  );
}
