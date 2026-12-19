import { useCallback, useEffect, useRef, useState } from "react";
import { api, errText, MovieInfo, on } from "./api";
import Welcome from "./screens/Welcome";
import Home from "./screens/Home";
import Room, { Session } from "./screens/Room";
import { HostingModal, JoinModal, JoinRequestModal, Toast } from "./components/Modals";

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
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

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

  async function saveName(n: string) {
    await api.setProfile(n);
    setName(n);
    setScreen("home");
  }

  function hosted(code: string) {
    setModal(null);
    setSession({ role: "host", code, hostName: name, guestName: null, partnerOnline: false });
    setScreen("room");
  }

  function joined(hostName: string) {
    setModal(null);
    setSession({ role: "guest", hostName, guestName: name, partnerOnline: true });
    setScreen("room");
    api.remoteLibrary().then(setRemote);
  }

  async function leave() {
    await api.leave();
    setSession(null);
    setScreen("home");
    refreshLibrary();
  }

  async function pick(m: MovieInfo) {
    if (session?.role !== "guest" || m.status === "ready") return;
    try {
      await api.download(m.id);
      refreshRemote();
    } catch (e) {
      setNotice(errText(e));
    }
  }

  if (screen === "loading") return <div className="splash" />;
  if (screen === "welcome") return <Welcome onDone={saveName} />;

  return (
    <>
      {screen === "room" && session ? (
        <Room
          me={name}
          session={session}
          base={base}
          movies={session.role === "host" ? library.filter((m) => m.status === "ready") : remote}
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
      {notice && <Toast>{notice}</Toast>}
    </>
  );
}
