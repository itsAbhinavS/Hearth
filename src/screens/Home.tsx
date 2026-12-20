import { useRef } from "react";
import type { MovieInfo } from "../api";
import Logo from "../components/Logo";
import MovieCard from "../components/MovieCard";
import ImportZone from "../components/ImportZone";
import Partners, { PartnerView } from "../components/Partners";
import OverlayScrollbar from "../components/OverlayScrollbar";
import { AvatarBox } from "../components/AvatarPicker";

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
};

import { Broadcast, SignIn } from "../icons";

export default function Home({ name, avatar, onProfile, base, library, partners, onJoinPartner, onForgetPartner, onHost, onJoin, onImported }: Props) {
  const latest = library.find((m) => m.hasThumb);
  // Only the library panel scrolls; the rest of Home stays put.
  const shelf = useRef<HTMLDivElement>(null);
  return (
    <div className="home">
      <div
        className={`hero backdrop ${latest && base ? "has-image" : ""}`}
        style={latest && base ? { backgroundImage: `url(${base}/thumb/${latest.id})` } : undefined}
      >
        <div className="hero-shade" />
      </div>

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
        <p>Movies, shows or short clips. Host a room from your computer, or join someone with the invite they sent you.</p>
        <div className="hero-actions">
          <button className="btn red big" onClick={onHost}>
            <Broadcast /> Host
          </button>
          <button className="btn grey big" onClick={onJoin}>
            <SignIn /> Join
          </button>
        </div>
        <Partners partners={partners} onJoin={onJoinPartner} onForget={onForgetPartner} />
      </section>

      <section className="library-panel">
        <h2 className="row-title">My library</h2>
        <div className="library-scroll" ref={shelf}>
          <div className="row">
            <ImportZone onImported={onImported} />
            {library.map((m) => (
              <MovieCard key={m.id} movie={m} base={base} />
            ))}
          </div>
        </div>
      </section>
      {/* Outside the panel: its backdrop blur would otherwise pin the fixed scrollbar to it. */}
      <OverlayScrollbar target={shelf} inside />
    </div>
  );
}
