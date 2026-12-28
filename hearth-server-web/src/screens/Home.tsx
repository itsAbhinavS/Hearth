import { useRef } from "react";
import type { MovieInfo } from "../api";
import Logo from "../components/Logo";
import MovieCard from "../components/MovieCard";
import ImportZone from "../components/ImportZone";
import OverlayScrollbar from "../components/OverlayScrollbar";
import { AvatarBox } from "../components/AvatarPicker";
import { DESKTOP_DOWNLOAD, OS } from "../platform";
import { AppleLogo, Desktop, LinuxLogo, SignIn, WindowsLogo } from "../icons";

type Props = {
  name: string;
  avatar: string;
  onProfile: () => void;
  /** Your own videos (on this computer). */
  library: MovieInfo[];
  onJoin: () => void;
  /** A card that needs something: "Allow" again, or find the file. */
  onFix: (m: MovieInfo) => void;
  onDelete: (m: MovieInfo) => void;
};

export default function Home({ name, avatar, onProfile, library, onJoin, onFix, onDelete }: Props) {
  // Only the library panel scrolls; the rest of Home stays put.
  const shelf = useRef<HTMLDivElement>(null);
  return (
    <div className="home">
      {/* Always Hearth's red glow, never a frame from a video. */}
      <div className="hero backdrop" />

      <header className="topbar">
        <Logo />
        <div className="topbar-right">
          <button className="me-chip" onClick={onProfile} title="Change your name or avatar">
            <AvatarBox avatar={avatar} name={name} />
            {name}
          </button>
        </div>
      </header>

      <section className="home-intro">
        <p>Movies, shows or short clips, watched in sync with friends and family. Join with the token from whoever runs Hearth Server.</p>
        <div className="hero-actions">
          <button className="btn red big" onClick={onJoin}>
            <SignIn /> Join
          </button>
        </div>
        <a className="get-app" href={DESKTOP_DOWNLOAD} target="_blank" rel="noopener noreferrer">
          <GetApp />
        </a>
      </section>

      <section className="library-panel">
        <h2 className="row-title">My videos</h2>
        <div className="library-scroll" ref={shelf}>
          <div className="row">
            <ImportZone />
            {library.map((m) => (
              <MovieCard key={m.id} movie={m} onClick={m.status !== "ready" ? () => onFix(m) : undefined} onDelete={() => onDelete(m)} />
            ))}
          </div>
          {library.length > 0 && <p className="empty shelf-note">They stay on this computer. Others can watch them while you're connected.</p>}
        </div>
      </section>
      {/* Outside the panel: its backdrop blur would otherwise pin the fixed scrollbar to it. */}
      <OverlayScrollbar target={shelf} inside />
    </div>
  );
}

/** The download link names the visitor's own system: Hearth Server runs on Windows, macOS and Linux. */
function GetApp() {
  if (OS === "mac") return <><AppleLogo /> Run your own: get Hearth Server for Mac</>;
  if (OS === "linux") return <><LinuxLogo /> Run your own: get Hearth Server for Linux</>;
  if (OS === "windows") return <><WindowsLogo /> Run your own: get Hearth Server for Windows</>;
  return <><Desktop /> Run your own: get Hearth Server for your computer</>;
}
