import { useRef, useState } from "react";
import { PHONE } from "../platform";
import type { Member, MovieInfo } from "../api";
import Logo from "../components/Logo";
import MovieCard from "../components/MovieCard";
import ImportZone from "../components/ImportZone";
import VoiceButton from "../components/VoiceButton";
import People from "../components/People";
import OverlayScrollbar from "../components/OverlayScrollbar";
import { Check, Copy, SignOut } from "../icons";
import type { VoiceController } from "../voice";

export type Session = {
  role: "host" | "guest";
  /** The room's invite (host only). */
  invite?: string;
  hostName: string;
  /** Everyone in the room, the host first. */
  members: Member[];
  /** This device's id, to find yourself in `members`. */
  you: string;
  /** Most people a room can hold, the host included. */
  max: number;
  /** Guest: our connection to the host dropped and is being re-established. */
  reconnecting?: boolean;
};

type Props = {
  me: string;
  session: Session;
  voice: VoiceController | null;
  /** Remembered people, who can join without an invite. */
  partnerNames: string[];
  base: string;
  movies: MovieInfo[];
  /** Who is watching each video that's on, by video id. */
  watchers: Record<string, Member[]>;
  onPick: (m: MovieInfo) => void;
  onDelete: (m: MovieInfo) => void;
  onImported: () => void;
  onLeave: () => void;
  onProfile: () => void;
};

/** "Meera", "Meera and Riya", "Meera, Riya and Kabir" */
export function listNames(names: string[]) {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export default function Room({ me, session, voice, partnerNames, base, movies, watchers, onPick, onDelete, onImported, onLeave, onProfile }: Props) {
  const [copied, setCopied] = useState(false);
  // Like Home: only the library panel scrolls; the rest of the room stays put.
  const shelf = useRef<HTMLDivElement>(null);
  const isHost = session.role === "host";
  const guests = session.members.filter((m) => !m.host);
  const others = session.members.filter((m) => m.id !== session.you);
  const full = session.members.length >= session.max;
  const free = Math.max(0, session.max - Math.max(1, session.members.length));

  function copy() {
    if (!session.invite) return;
    navigator.clipboard
      .writeText(session.invite)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {});
  }

  let line: string;
  if (!isHost) {
    line = PHONE
      ? "Pick a video: it streams from whoever added it, nothing is downloaded."
      : "Pick a video: it streams from whoever added it, nothing is downloaded. Add your own and everyone here can watch it too.";
  } else if (guests.length) {
    const here = listNames(guests.map((g) => g.name));
    line = `${here} ${guests.length === 1 ? "is" : "are"} here. Everyone's videos are below, streamed from whoever added them. Pick something to watch together.`;
    if (full) line += ` The room is full (${session.max} people).`;
  } else if (partnerNames.length) {
    line = `${listNames(partnerNames)} can join straight from their Home screen. For anyone else, copy the invite and send it to them.`;
  } else {
    line = "Copy the invite and send it to whoever you're watching with.";
  }

  return (
    <div className="room">
      <div className="hero backdrop" />
      <header className="topbar" data-tauri-drag-region>
        <div className="topbar-left" data-tauri-drag-region>
          <Logo />
        </div>
        <div className="topbar-right" data-tauri-drag-region>
          {session.reconnecting && <span className="muted reconnecting">Reconnecting…</span>}
          {session.members.length <= 1 && (
            <span className="muted" style={{ fontSize: 13 }}>
              {isHost ? "Waiting for someone to join…" : "Connecting…"}
            </span>
          )}
          {session.members.length > 0 && (
            // Who's here and the count, then your mic: one group. Leaving is set apart.
            <div className="room-cluster">
              <People members={session.members} you={session.you} voice={voice} max={session.members.length > 1 ? session.max : undefined} onMe={onProfile} />
              {voice && others.some((m) => m.online) && (
                <>
                  <span className="panel-divider" />
                  <VoiceButton voice={voice} />
                </>
              )}
            </div>
          )}
          <button className="btn red room-leave" onClick={onLeave} title={isHost ? "End room" : "Leave"}>
            <SignOut /> <span className="label">{isHost ? "End room" : "Leave"}</span>
          </button>
        </div>
      </header>

      <section className="home-intro room-intro">
        <h1>{isHost ? `Hi ${me}, your room is open.` : `You're in ${session.hostName}'s room.`}</h1>
        <p>{line}</p>
        {isHost && session.invite && !full && (
          <>
            <div className="invite-box">
              <code title={session.invite}>{session.invite}</code>
              <button className="btn red small" onClick={copy}>
                {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy invite"}
              </button>
            </div>
            {guests.length > 0 && <p className="invite-room-left">Room for {free} more. Anyone with the invite can ask to join.</p>}
          </>
        )}
      </section>

      <section className="library-panel">
        <h2 className="row-title">Everyone's videos</h2>
        <div className="library-scroll" ref={shelf}>
          <div className="row">
            {!PHONE && <ImportZone onImported={onImported} />}
            {movies.map((m) => (
              <MovieCard
                key={m.id}
                movie={m}
                base={base}
                watchers={watchers[m.id]}
                onClick={() => onPick(m)}
                onDelete={
                  // Only your own; never from under people watching it.
                  !m.mine
                    ? undefined
                    : watchers[m.id]?.length
                      ? `${listNames(watchers[m.id].map((w) => w.name))} ${watchers[m.id].length === 1 ? "is" : "are"} watching it. Remove it when they're done.`
                      : () => onDelete(m)
                }
              />
            ))}
          </div>
          {movies.length === 0 && (
            <p className="empty">{PHONE ? "No videos yet. Anyone on a computer can add one." : "No videos yet. Add one and everyone here can watch it."}</p>
          )}
        </div>
      </section>
      {/* Outside the panel: its backdrop blur would otherwise pin the fixed scrollbar to it. */}
      <OverlayScrollbar target={shelf} inside />
    </div>
  );
}
