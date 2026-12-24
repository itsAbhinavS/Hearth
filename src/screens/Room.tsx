import { useRef } from "react";
import type { Member, MovieInfo } from "../api";
import Logo from "../components/Logo";
import MovieCard, { listNames } from "../components/MovieCard";
import ImportZone from "../components/ImportZone";
import VoiceButton from "../components/VoiceButton";
import People from "../components/People";
import OverlayScrollbar from "../components/OverlayScrollbar";
import { SignOut } from "../icons";
import type { VoiceController } from "../voice";

type Props = {
  me: string;
  /** Everyone connected to the server, you included. */
  members: Member[];
  you: string;
  max: number;
  reconnecting: boolean;
  voice: VoiceController | null;
  /** Everyone's videos, and yours that need something. */
  movies: MovieInfo[];
  /** Who is watching each video that's on, by video id. */
  watchers: Record<string, Member[]>;
  onPick: (m: MovieInfo) => void;
  onDelete: (m: MovieInfo) => void;
  onLeave: () => void;
  onProfile: () => void;
};

export default function Room({ me, members, you, max, reconnecting, voice, movies, watchers, onPick, onDelete, onLeave, onProfile }: Props) {
  // Like Home: only the library panel scrolls; the rest stays put.
  const shelf = useRef<HTMLDivElement>(null);
  const others = members.filter((m) => m.id !== you);
  const here = others.filter((m) => m.online);

  let line: string;
  if (reconnecting) line = "The connection to the server dropped. Getting you back in…";
  else if (!others.length) line = "Nobody else is here yet. Friends and family join from Hearth web with the server's token.";
  else line = `${listNames(here.map((m) => m.name)) || "Everyone"} ${here.length === 1 ? "is" : "are"} here. Pick a video to watch together, or add one of yours.`;

  return (
    <div className="room">
      <div className="hero backdrop" />
      <header className="topbar">
        <div className="topbar-left">
          <Logo />
        </div>
        <div className="topbar-right">
          {reconnecting && <span className="muted reconnecting">Reconnecting…</span>}
          {members.length > 0 && (
            // Who's here and the count, then your mic: one group. Leaving is set apart.
            <div className="room-cluster">
              <People members={members} you={you} voice={voice} max={members.length > 1 ? max : undefined} onMe={onProfile} />
              {voice && here.length > 0 && (
                <>
                  <span className="panel-divider" />
                  <VoiceButton voice={voice} />
                </>
              )}
            </div>
          )}
          <button className="btn red room-leave" onClick={onLeave}>
            <SignOut /> Leave
          </button>
        </div>
      </header>

      <section className="home-intro room-intro">
        <h1>Hi {me}, you're in.</h1>
        <p>{line}</p>
      </section>

      <section className="library-panel">
        <h2 className="row-title">Library</h2>
        <div className="library-scroll" ref={shelf}>
          <div className="row">
            <ImportZone />
            {movies.map((m) => {
              const w = watchers[m.id] ?? [];
              return (
                <MovieCard
                  key={m.id}
                  movie={m}
                  watchers={w}
                  showOwner
                  onClick={() => onPick(m)}
                  onDelete={
                    !m.mine
                      ? undefined
                      : w.length
                        ? `${listNames(w.map((x) => x.name))} ${w.length === 1 ? "is" : "are"} watching it. Remove it when they're done.`
                        : () => onDelete(m)
                  }
                />
              );
            })}
          </div>
          {movies.length === 0 && <p className="empty">No videos yet. Add one of yours: it stays on your computer and everyone here can stream it.</p>}
        </div>
      </section>
      <OverlayScrollbar target={shelf} inside />
    </div>
  );
}
