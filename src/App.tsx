import { useCallback, useEffect, useRef, useState } from "react";
import { api, errText, MovieInfo, on } from "./api";
import Welcome from "./screens/Welcome";
import Home from "./screens/Home";
import Room, { Session } from "./screens/Room";
import { HostingModal, JoinModal, JoinRequestModal, Toast } from "./components/Modals";
import Player from "./screens/Player";
import { Model, SyncController } from "./sync";
import { VoiceController } from "./voice";
import { Play } from "./icons";

type Screen = "loading" | "welcome" | "home" | "room";
type Modal = null | "hosting" | "join";

export default function App() {
  const [screen, setScreen] = useState<Screen>("loading");
  const [modal, setModal] = useState<Modal>(null);
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [library, setLibrary] = useState<MovieInfo[]>([]);
  const [remote, setRemote] = useState<MovieInfo[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [joinRequest, setJoinRequest] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [ctrl, setCtrl] = useState<SyncController | null>(null);
  const [voice, setVoice] = useState<VoiceController | null>(null);
  const [model, setModel] = useState<Model | null>(null);
  const [playing, setPlaying] = useState<MovieInfo | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;
  const playingRef = useRef<MovieInfo | null>(null);
  playingRef.current = playing;

  const refreshLibrary = useCallback(() => api.library().then(setLibrary), []);
  const refreshRemote = useCallback(() => {
    if (sessionRef.current?.role === "guest") api.remoteLibrary().then(setRemote);
  }, []);

  useEffect(() => {
    api.streamBase().then(setBase);
    refreshLibrary();
    api.getProfile().then((n) => {
      if (n) {
        setName(n);
        setScreen("home");
      } else {
        setScreen("welcome");
      }
    });

    let lastRefresh = 0;
    const subs = [
      on<{ name: string }>("join-request", (p) => setJoinRequest(p.name)),
      on("join-request-closed", () => setJoinRequest(null)),
      on<{ name: string; online: boolean }>("peer", (p) =>
        setSession((s) => (s ? { ...s, guestName: p.name, partnerOnline: p.online } : s)),
      ),
      on<{ reason: string }>("session-ended", (p) => {
        endSync();
        setSession(null);
        setScreen("home");
        setNotice(p.reason);
        refreshLibrary();
      }),
      on("remote-library-changed", () => refreshRemote()),
      on<{ finished: boolean }>("download-progress", (p) => {
        const now = Date.now();
        if (p.finished || now - lastRefresh > 1000) {
          lastRefresh = now;
          refreshRemote();
          refreshLibrary();
        }
      }),
    ];
    return () => subs.forEach((s) => s.then((f) => f()));
  }, [refreshLibrary, refreshRemote]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  function startSync(role: "host" | "guest") {
    const c = new SyncController(role, name, () => {
      const s = sessionRef.current;
      if (!s) return { name: null, online: false };
      return s.role === "host" ? { name: s.guestName, online: s.partnerOnline } : { name: s.hostName, online: true };
    });
    c.start();
    c.subscribe((m) => {
      setModel(m);
      // The host stopped the movie while we were watching it.
      if (!m.movieId && playingRef.current && c.role === "guest") {
        setPlaying(null);
        setNotice(`${sessionRef.current?.hostName ?? "The host"} stopped the movie.`);
      }
    });
    setCtrl((old) => {
      old?.stop();
      return c;
    });

    const v = new VoiceController();
    v.start();
    let lastError: string | null = null;
    let tipped = false;
    v.subscribe((s) => {
      if (s.error && s.error !== lastError) setNotice(s.error);
      lastError = s.error;
      if (s.micOn && !tipped && !localStorage.getItem("hearth-headphones-tip")) {
        tipped = true;
        localStorage.setItem("hearth-headphones-tip", "1");
        setNotice("Mic is on. Headphones give the clearest sound while the movie plays.");
      }
    });
    setVoice((old) => {
      old?.stop();
      return v;
    });
  }

  function endSync() {
    setCtrl((old) => {
      old?.stop();
      return null;
    });
    setVoice((old) => {
      old?.stop();
      return null;
    });
    setModel(null);
    setPlaying(null);
    setDismissed(null);
  }

  async function saveName(n: string) {
    await api.setProfile(n);
    setName(n);
    setScreen("home");
  }

  function hosted(code: string) {
    setModal(null);
    setSession({ role: "host", code, hostName: name, guestName: null, partnerOnline: false });
    startSync("host");
    setScreen("room");
  }

  function joined(hostName: string) {
    setModal(null);
    setSession({ role: "guest", hostName, guestName: name, partnerOnline: true });
    startSync("guest");
    setScreen("room");
    api.remoteLibrary().then(setRemote);
  }

  async function leave() {
    endSync();
    await api.leave();
    setSession(null);
    setScreen("home");
    refreshLibrary();
  }

  const roomMovies = session?.role === "host" ? library.filter((m) => m.status === "ready") : remote;

  function pick(m: MovieInfo) {
    if (!ctrl) return;
    ctrl.open(m);
    setDismissed(m.id);
    setPlaying(m);
    if (session?.role === "guest" && m.status !== "ready") api.download(m.id).catch((e) => setNotice(errText(e)));
  }

  function closePlayer() {
    if (ctrl?.role === "host") ctrl.stopMovie();
    setDismissed(model?.movieId ?? null);
    setPlaying(null);
    refreshLibrary();
    refreshRemote();
  }

  // "Abhinav started Titanic. Watch together?"
  const invite =
    model?.movieId && !playing && dismissed !== model.movieId
      ? roomMovies.find((m) => m.id === model.movieId) ??
        ({ id: model.movieId, title: model.title, duration: model.duration, size: 0, status: "missing", progress: 0, hasThumb: false } as MovieInfo)
      : null;

  if (screen === "loading") return <div className="splash" />;
  if (screen === "welcome") return <Welcome onDone={saveName} />;

  return (
    <>
      {screen === "room" && session ? (
        <Room
          me={name}
          session={session}
          voice={voice}
          base={base}
          movies={roomMovies}
          onPick={pick}
          onImported={refreshLibrary}
          onLeave={leave}
        />
      ) : (
        <Home
          name={name}
          base={base}
          library={library}
          onHost={() => setModal("hosting")}
          onJoin={() => setModal("join")}
          onImported={refreshLibrary}
        />
      )}

      {modal === "hosting" && (
        <HostingModal
          onReady={hosted}
          onCancel={() => {
            api.leave();
            setModal(null);
          }}
        />
      )}
      {modal === "join" && <JoinModal onJoined={joined} onCancel={() => setModal(null)} />}
      {joinRequest && (
        <JoinRequestModal
          name={joinRequest}
          onAnswer={(accept) => {
            api.hostAnswer(accept);
            setJoinRequest(null);
          }}
        />
      )}
      {playing && ctrl && session && (
        <Player
          movie={playing}
          base={base}
          ctrl={ctrl}
          voice={voice}
          hostName={session.hostName}
          partnerName={session.role === "host" ? session.guestName : session.hostName}
          partnerOnline={session.role === "host" ? session.partnerOnline : true}
          onClose={closePlayer}
        />
      )}
      {invite && (
        <Toast
          actions={
            <>
              <button className="btn red small" onClick={() => setPlaying(invite)}>
                <Play /> Watch together
              </button>
              <button className="btn ghost small" onClick={() => setDismissed(invite.id)}>
                Not now
              </button>
            </>
          }
        >
          <b>{model?.openedBy || "Your partner"}</b> started <b>{invite.title}</b>. Watch together?
        </Toast>
      )}
      {notice && !invite && <Toast>{notice}</Toast>}
    </>
  );
}
