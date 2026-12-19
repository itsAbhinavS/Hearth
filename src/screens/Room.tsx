import { useRef, useState } from "react";
import type { MovieInfo } from "../api";
import Logo from "../components/Logo";
import MovieCard from "../components/MovieCard";
import ImportZone from "../components/ImportZone";
import VoiceButton from "../components/VoiceButton";
import OverlayScrollbar from "../components/OverlayScrollbar";
import { Check, Copy, SignOut } from "../icons";
import type { VoiceController } from "../voice";

export type Session = {
  role: "host" | "guest";
  /** The room's invite (host only). */
  invite?: string;
  hostName: string;
  guestName: string | null;
  partnerOnline: boolean;
  /** The connection dropped and is being re-established. */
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
  onPick: (m: MovieInfo) => void;
  onImported: () => void;
  onLeave: () => void;
};

function Person({ name, role, online, color }: { name: string; role: string; online: boolean; color?: string }) {
  return (
    <span className="person">
      <span className={`avatar ${color ?? ""}`}>
        {name.charAt(0).toUpperCase()}
        <span className={`dot ${online ? "on" : ""}`} />
      </span>
      <span>
        {name}
        <br />
        <span className="role">{role}</span>
      </span>
    </span>
  );
}

export default function Room({ me, session, voice, partnerNames, base, movies, onPick, onImported, onLeave }: Props) {
  const [copied, setCopied] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const page = useRef<HTMLDivElement>(null);
  const isHost = session.role === "host";
  const hero = movies.find((m) => m.hasThumb);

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

  return (
    <div className="room" ref={page} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 8)}>
      <OverlayScrollbar target={page} />
      <header className={`topbar ${scrolled ? "solid" : ""}`} data-tauri-drag-region>
        <div className="topbar-left" data-tauri-drag-region>
          <Logo />
          {isHost && session.invite && (
            <button className="code-chip" onClick={copy} title="Copy the invite to send it">
              {copied ? <Check /> : <Copy />} {copied ? "Invite copied" : "Copy invite"}
            </button>
          )}
        </div>
        <div className="topbar-right" data-tauri-drag-region>
          <Person name={session.hostName} role={isHost ? "Host · you" : "Host"} online={isHost || session.partnerOnline} />
          {session.guestName ? (
            <Person
              name={session.guestName}
              role={isHost ? (session.reconnecting ? "Reconnecting…" : "Guest") : "You"}
              online={isHost ? session.partnerOnline : !session.reconnecting}
              color="blue"
            />
          ) : (
            <span className="muted" style={{ fontSize: 13 }}>
              Waiting for someone to join…
            </span>
          )}
          {voice && (session.partnerOnline || !isHost) && (
            <VoiceButton voice={voice} partnerName={isHost ? session.guestName : session.hostName} />
          )}
          <button className="btn ghost small" onClick={onLeave}>
            <SignOut /> {isHost ? "End room" : "Leave"}
          </button>
        </div>
      </header>

      <section
        className={`hero ${hero && base ? "has-image" : ""}`}
        style={{ height: "52vh", ...(hero && base ? { backgroundImage: `url(${base}/thumb/${hero.id})` } : {}) }}
      >
        <div className="hero-shade" />
        <div className="hero-content">
          <h1 style={{ fontSize: 44 }}>
            {isHost ? `Hi ${me}, your room is open.` : `You're in ${session.hostName}'s room.`}
          </h1>
          <p>
            {isHost
              ? session.guestName
                ? `${session.guestName} can see your library. Pick something to watch together.`
                : partnerNames.length
                  ? `${partnerNames.join(" or ")} can join straight from their Home screen. For anyone else, copy the invite and send it to them.`
                  : "Copy the invite and send it to whoever you're watching with."
              : "Pick a video. It plays while it downloads, and stays on your computer for next time."}
          </p>
          {isHost && session.invite && !session.guestName && (
            <div className="invite-box">
              <code title={session.invite}>{session.invite}</code>
              <button className="btn red small" onClick={copy}>
                {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy invite"}
              </button>
            </div>
          )}
        </div>
      </section>

      <div className="rows">
        <h2 className="row-title">{isHost ? "Our library" : `${session.hostName}'s library`}</h2>
        <div className="row">
          {isHost && <ImportZone onImported={onImported} />}
          {movies.map((m) => (
            <MovieCard key={m.id} movie={m} base={base} onClick={() => onPick(m)} />
          ))}
        </div>
        {!isHost && movies.length === 0 && <p className="empty">{session.hostName} hasn't added any videos yet.</p>}
      </div>
    </div>
  );
}
