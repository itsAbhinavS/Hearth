import { useRef } from "react";
import type { MovieInfo } from "../api";
import Logo from "../components/Logo";
import MovieCard from "../components/MovieCard";
import ImportZone from "../components/ImportZone";
import Partners, { PartnerView } from "../components/Partners";
import OverlayScrollbar from "../components/OverlayScrollbar";
import { AvatarBox } from "../components/AvatarPicker";
import { WEB, PHONE, DESKTOP_DOWNLOAD } from "../platform";

type Props = {
  name: string;
  avatar: string;
  onProfile: () => void;
  base: string;
  library: MovieInfo[];
  partners: PartnerView[];
  onJoinPartner: (p: PartnerView) => void;
  onForgetPartner: (id: string) => void;
  onHost: () => void;
  onJoin: () => void;
  onImported: () => void;
  onDelete: (m: MovieInfo) => void;
};

import { Broadcast, LockSimple, SignIn, WindowsLogo } from "../icons";

/** Marks a button the web version doesn't offer yet. */
const Soon = () => <span className="soon">Soon</span>;

/** The web version's "+" tile: adding videos needs the desktop app for now. */
function WebAddTile() {
  return (
    <div className="dropzone off" aria-disabled="true">
      <div>
        <span className="plus">
          <LockSimple />
        </span>
        Adding videos is coming
        <br />
        to the web soon
      </div>
    </div>
  );
}

export default function Home({ name, avatar, onProfile, base, library, partners, onJoinPartner, onForgetPartner, onHost, onJoin, onImported, onDelete }: Props) {
  // Only the library panel scrolls; the rest of Home stays put.
  const shelf = useRef<HTMLDivElement>(null);
  return (
    <div className="home">
      {/* Always Hearth's red glow, never a frame from a video. */}
      <div className="hero backdrop" />

      <header className="topbar" data-tauri-drag-region>
        <Logo />
        <div className="topbar-right" data-tauri-drag-region>
          <button className="me-chip" onClick={onProfile} title="Change your name or avatar">
            <AvatarBox avatar={avatar} name={name} />
            {name}
          </button>
        </div>
      </header>

      <section className="home-intro">
        {WEB ? (
          <p>Movies, shows or short clips, watched in sync with friends and family. This is the web preview: hosting, joining and adding videos are coming soon.</p>
        ) : PHONE ? (
          <p>Watch videos with friends and family in sync. Join with the invite they sent you; the video plays from their computer.</p>
        ) : (
          <p>Movies, shows or short clips. Host a room from your computer, or join someone with the invite they sent you.</p>
        )}
        <div className="hero-actions">
          {!PHONE && (
            <button className="btn red big" onClick={onHost} disabled={WEB} title={WEB ? "Hosting is coming to the web soon" : undefined}>
              <Broadcast /> Host
              {WEB && <Soon />}
            </button>
          )}
          <button className={`btn ${PHONE ? "red" : "grey"} big`} onClick={onJoin} disabled={WEB} title={WEB ? "Joining is coming to the web soon" : undefined}>
            <SignIn /> Join
            {WEB && <Soon />}
          </button>
        </div>
        {WEB && (
          <a className="get-app" href={DESKTOP_DOWNLOAD} target="_blank" rel="noopener noreferrer">
            <WindowsLogo /> Get the Windows app to watch together today
          </a>
        )}
        <Partners partners={partners} onJoin={onJoinPartner} onForget={onForgetPartner} />
      </section>

      {!PHONE && (
        <section className="library-panel">
          <h2 className="row-title">My library</h2>
          <div className="library-scroll" ref={shelf}>
            <div className="row">
              {WEB ? <WebAddTile /> : <ImportZone onImported={onImported} />}
              {library.map((m) => (
                <MovieCard key={m.id} movie={m} base={base} onDelete={() => onDelete(m)} />
              ))}
            </div>
          </div>
        </section>
      )}
      {/* Outside the panel: its backdrop blur would otherwise pin the fixed scrollbar to it. */}
      {!PHONE && <OverlayScrollbar target={shelf} inside />}
    </div>
  );
}
