import { useCallback, useEffect, useRef, useState } from "react";
import { api, errText, isCancelled, Member, Members, MovieInfo, on, PartnerStatus } from "./api";
import Welcome from "./screens/Welcome";
import Home from "./screens/Home";
import Room, { Session } from "./screens/Room";
import { DeleteModal, HostingModal, JoinModal, JoinRequestModal, PartnerJoinModal, Toast } from "./components/Modals";
import { canJoin, PartnerView } from "./components/Partners";
import { shortTitle } from "./components/MovieCard";
import WindowControls from "./components/WindowControls";
import Player from "./screens/Player";
import { Model, RoomState, SyncController } from "./sync";
import { VoiceController } from "./voice";
import { Play, SignIn } from "./icons";
import UpdateScreen, { updateRequired, useUpdate } from "./components/UpdateScreen";
import ProfilePanel from "./components/ProfilePanel";

/** How often the Home screen checks on remembered people. */
const PARTNER_CHECK_MS = 15000;

type Screen = "loading" | "welcome" | "home" | "room";
type Modal = null | "hosting" | "join";

export default function App() {
  const [screen, setScreen] = useState<Screen>("loading");
  const [modal, setModal] = useState<Modal>(null);
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("");
  const [profileOpen, setProfileOpen] = useState(false);
  const [base, setBase] = useState("");
  const [library, setLibrary] = useState<MovieInfo[]>([]);
  const [remote, setRemote] = useState<MovieInfo[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  /** Join requests waiting for an answer, oldest first. Shown one at a time. */
  const [joinRequests, setJoinRequests] = useState<{ id: number; name: string }[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [ctrl, setCtrl] = useState<SyncController | null>(null);
  const [voice, setVoice] = useState<VoiceController | null>(null);
  /** Every video that's on in the room, and who's in each. */
  const [roomState, setRoomState] = useState<RoomState | null>(null);
  const [playing, setPlaying] = useState<MovieInfo | null>(null);
  /** "Watch together?" prompts closed on this side, by video. */
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [partners, setPartners] = useState<PartnerView[]>([]);
  const [partnerJoin, setPartnerJoin] = useState<PartnerView | null>(null);
  const [roomOpened, setRoomOpened] = useState<PartnerView | null>(null);
  /** The video the "Delete …?" pop-up asks about. */
  const [deleting, setDeleting] = useState<MovieInfo | null>(null);
  const update = useUpdate();
  // At launch, wait up to 3 s for the update check so nobody starts something
  // only to have it cut off by the update screen a moment later.
  const [checkWaited, setCheckWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setCheckWaited(true), 3000);
    return () => clearTimeout(t);
  }, []);
  const wasJoinable = useRef<Record<string, boolean>>({});
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;
  const ctrlRef = useRef<SyncController | null>(null);
  ctrlRef.current = ctrl;
  const voiceRef = useRef<VoiceController | null>(null);
  voiceRef.current = voice;
  /** The last member list, kept outside React so quick changes are compared in order. */
  const membersRef = useRef<Member[]>([]);

  const refreshLibrary = useCallback(() => api.library().then(setLibrary), []);

  const loadPartners = useCallback(
    () =>
      api.partnersList().then((list) =>
        setPartners((old) =>
          list.map(
            (p) =>
              old.find((o) => o.id === p.id) ?? { id: p.id, name: p.name, avatar: "", online: false, hosting: false, busy: false, checked: false },
          ),
        ),
      ),
    [],
  );

  // A status update for one remembered person (from our own check or from theirs).
  const partnerSeen = useCallback((st: PartnerStatus) => {
    const view = { ...st, checked: true };
    setPartners((list) => list.map((p) => (p.id === st.id ? view : p)));
    const joinable = canJoin(view);
    // "Abhinav opened their room": only when it changes, and only when we're free to join.
    if (joinable && !wasJoinable.current[st.id] && !sessionRef.current) setRoomOpened(view);
    if (!joinable) setRoomOpened((r) => (r?.id === st.id ? null : r));
    wasJoinable.current[st.id] = joinable;
  }, []);
  const refreshRemote = useCallback(() => {
    if (sessionRef.current?.role === "guest") api.remoteLibrary().then(setRemote);
  }, []);

  useEffect(() => {
    api.streamBase().then(setBase);
    refreshLibrary();
    loadPartners();
    api.getProfile().then(({ name: n, avatar: a }) => {
      setAvatar(a ?? "");
      if (n) {
        setName(n);
        setScreen("home");
      } else {
        setScreen("welcome");
      }
    });

    let lastRefresh = 0;
    const subs = [
      on<{ id: number; name: string }>("join-request", (p) =>
        setJoinRequests((q) => (q.some((r) => r.id === p.id) ? q : [...q, p])),
      ),
      on<{ id: number }>("join-request-closed", (p) => setJoinRequests((q) => q.filter((r) => r.id !== p.id))),
      // Who's in the room. Compared with the last list to tell everyone what changed.
      on<Members>("members", (p) => {
        if (!sessionRef.current || p.members.length === 0) return;
        const before = membersRef.current;
        if (before.length) {
          for (const m of p.members) {
            if (m.id === p.you) continue;
            const old = before.find((o) => o.id === m.id);
            if (!old) setNotice(`${m.name} joined.`);
            else if (old.online && m.reconnecting) setNotice(`${m.name}'s connection dropped. Waiting for them to come back…`);
            else if (old.reconnecting && m.online) setNotice(`${m.name} is back.`);
            // Joined or back: their voice starts on a fresh chain (see VoiceController.rejoined).
            if (!old || (!old.online && m.online)) voiceRef.current?.rejoined(m.id);
          }
          for (const o of before) {
            if (o.id !== p.you && !p.members.some((m) => m.id === o.id)) {
              setNotice(`${o.name} left the room.`);
              voiceRef.current?.forget(o.id);
            }
          }
        }
        membersRef.current = p.members;
        setSession((s) => (s ? { ...s, members: p.members, you: p.you, max: p.max } : s));
      }),
      // Guest: the connection to the host dropped / came back.
      on<{ state: "reconnecting" | "connected" }>("connection", (p) => {
        const down = p.state === "reconnecting";
        const s = sessionRef.current;
        ctrlRef.current?.setLinkDown(down, s?.hostName ?? "the host");
        setSession((s) => (s ? { ...s, reconnecting: down } : s));
        setNotice(down ? `Connection to ${s?.hostName ?? "the host"} dropped. Reconnecting…` : "Reconnected.");
        if (!down) refreshRemote();
      }),
      on<{ reason: string }>("session-ended", (p) => {
        endSync();
        setSession(null);
        setScreen("home");
        setNotice(p.reason);
        refreshLibrary();
      }),
      on<{ titles: string[]; days: number }>("library-expired", (p) => {
        // Videos nobody opened for 28 days, removed by Hearth itself.
        const n = p.titles.length;
        const what = n === 1 ? shortTitle(p.titles[0]) : `${n} videos`;
        setNotice(`Removed ${what} from this computer: not opened for ${p.days} days.`);
        refreshLibrary();
        refreshRemote();
      }),
      on("remote-library-changed", () => refreshRemote()),
      on("partners-changed", () => loadPartners()),
      on<PartnerStatus>("partner-presence", (st) => partnerSeen(st)),
      on<{ finished: boolean }>("download-progress", (p) => {
        const now = Date.now();
        if (p.finished || now - lastRefresh > 1000) {
          lastRefresh = now;
          refreshRemote();
          refreshLibrary();
        }
      }),
    ];
    // Last line of defence: an error nobody caught shows up as a message instead of
    // silently breaking a button.
    const onRejection = (e: PromiseRejectionEvent) => {
      if (isCancelled(e.reason)) return;
      console.error(e.reason);
      setNotice(errText(e.reason));
    };
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      subs.forEach((s) => s.then((f) => f()));
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, [refreshLibrary, refreshRemote, loadPartners, partnerSeen]);

  // Check on remembered people while we're on Home. Each check also tells them our
  // status. Results come back as partner-presence events.
  const onHome = screen === "home" && !session;
  useEffect(() => {
    if (!onHome || partners.length === 0) return;
    api.partnersStatus();
    const t = setInterval(() => api.partnersStatus(), PARTNER_CHECK_MS);
    return () => clearInterval(t);
  }, [onHome, partners.length]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  function startSync(role: "host" | "guest") {
    const c = new SyncController(
      role,
      name,
      () => {
        const s = sessionRef.current;
        if (!s || s.role !== "host") return [];
        return s.members.filter((m) => !m.host).map((m) => ({ id: m.id, name: m.name, online: m.online, away: m.reconnecting }));
      },
      undefined,
      undefined,
      () => sessionRef.current?.you ?? "",
    );
    c.start();
    // Each video is its own little room: nobody else's start, switch or leave moves this
    // person's player. They only get asked ("Watch together?") while watching nothing.
    c.subscribe((st) => {
      setRoomState(st);
      // Forget closed prompts for videos that are over, so a fresh start asks again.
      setDismissed((d) => (d.every((id) => st.videos.some((v) => v.movieId === id)) ? d : d.filter((id) => st.videos.some((v) => v.movieId === id))));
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
        setNotice("Mic is on. Headphones give the clearest sound while the video plays.");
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
    setRoomState(null);
    setPlaying(null);
    setDismissed([]);
    setJoinRequests([]);
    membersRef.current = [];
  }

  /** Fetch who's in the room (the first list can arrive before the room is on screen). */
  function loadMembers() {
    api
      .roomMembers()
      .then((p) => {
        if (!sessionRef.current || p.members.length === 0) return;
        if (membersRef.current.length === 0) membersRef.current = p.members;
        setSession((s) => (s && s.members.length === 0 ? { ...s, members: p.members, you: p.you, max: p.max } : s));
      })
      .catch(() => {});
  }

  async function saveName(n: string, a: string) {
    await api.setProfile(n, a);
    setName(n);
    setAvatar(a);
    setScreen("home");
  }

  async function saveProfile(n: string, a: string) {
    await api.setProfile(n, a);
    setName(n);
    setAvatar(a);
  }

  function hosted(invite: string) {
    setModal(null);
    const s: Session = { role: "host", invite, hostName: name, members: [], you: "", max: 5 };
    sessionRef.current = s;
    setSession(s);
    startSync("host");
    setScreen("room");
    loadMembers();
  }

  function joined(hostName: string) {
    setModal(null);
    setPartnerJoin(null);
    setRoomOpened(null);
    const s: Session = { role: "guest", hostName, members: [], you: "", max: 5 };
    sessionRef.current = s;
    setSession(s);
    startSync("guest");
    setScreen("room");
    api.remoteLibrary().then(setRemote);
    loadMembers();
  }

  async function leave() {
    endSync();
    await api.leave();
    setSession(null);
    setScreen("home");
    refreshLibrary();
  }

  const roomMovies = session?.role === "host" ? library.filter((m) => m.status === "ready") : remote;

  /** Start a video, or walk into it if someone is already watching it. */
  function pick(m: MovieInfo) {
    if (!ctrl) return;
    ctrl.open(m);
    setPlaying(m);
    if (session?.role === "guest" && m.status !== "ready") api.download(m.id).catch((e) => setNotice(errText(e)));
  }

  /** Out of this video; anyone else in it carries on. */
  function closePlayer() {
    ctrl?.leave();
    setPlaying(null);
    refreshLibrary();
    refreshRemote();
  }

  const movieOf = (v: Model) =>
    roomMovies.find((m) => m.id === v.movieId) ??
    ({ id: v.movieId!, title: v.title, duration: v.duration, size: 0, status: "missing", progress: 0, hasThumb: false } as MovieInfo);
  // "Meera started Ember. Watch together?" for someone who's watching nothing.
  const myId = ctrl?.myId ?? "";
  const asked = !playing ? roomState?.videos.find((v) => v.invited.includes(myId) && !dismissed.includes(v.movieId!)) : undefined;
  const invite = asked ? movieOf(asked) : null;
  /** Who is watching what, for the library cards: sync ids are "" for the host. */
  const watchers: Record<string, Member[]> = {};
  for (const v of roomState?.videos ?? []) {
    watchers[v.movieId!] = (session?.members ?? []).filter((m) => v.members.includes(m.host ? "" : m.id));
  }

  const mustUpdate = updateRequired(update);
  // A required update blocks everything, except a room that's already going: that
  // finishes first, and the update screen takes over once they leave.
  if (mustUpdate && update && !session)
    return (
      <>
        <UpdateScreen status={update} />
        <WindowControls />
      </>
    );
  if (screen === "loading" || (!checkWaited && (!update || update.phase === "checking")))
    return (
      <>
        <div className="splash" data-tauri-drag-region />
        <WindowControls />
      </>
    );
  if (screen === "welcome")
    return (
      <>
        <Welcome onDone={saveName} />
        <WindowControls />
      </>
    );

  return (
    <>
      {screen === "room" && session ? (
        <Room
          me={name}
          session={session}
          voice={voice}
          base={base}
          movies={roomMovies}
          watchers={watchers}
          partnerNames={partners.map((p) => p.name)}
          onPick={pick}
          onDelete={setDeleting}
          onImported={refreshLibrary}
          onLeave={leave}
          onProfile={() => setProfileOpen(true)}
        />
      ) : (
        <Home
          name={name}
          avatar={avatar}
          onProfile={() => setProfileOpen(true)}
          base={base}
          library={library}
          partners={partners}
          onJoinPartner={(p) => {
            setRoomOpened(null);
            setPartnerJoin(p);
          }}
          onForgetPartner={(id) => {
            api.partnerForget(id).then(loadPartners);
            setPartners((list) => list.filter((p) => p.id !== id));
            setRoomOpened((r) => (r?.id === id ? null : r));
            delete wasJoinable.current[id];
          }}
          onHost={() => setModal("hosting")}
          onJoin={() => setModal("join")}
          onImported={refreshLibrary}
          onDelete={setDeleting}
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
      {partnerJoin && <PartnerJoinModal partner={partnerJoin} onJoined={joined} onCancel={() => setPartnerJoin(null)} />}
      {joinRequests[0] && (
        <JoinRequestModal
          key={joinRequests[0].id}
          name={joinRequests[0].name}
          waiting={joinRequests.length - 1}
          onAnswer={(accept, remember) => {
            const id = joinRequests[0].id;
            api.hostAnswer(id, accept, remember).catch(() => {});
            setJoinRequests((q) => q.filter((r) => r.id !== id));
          }}
        />
      )}
      {playing && ctrl && session && (
        <Player
          movie={playing}
          base={base}
          ctrl={ctrl}
          voice={voice}
          roomState={roomState}
          hostName={session.hostName}
          members={session.members}
          you={session.you}
          onClose={closePlayer}
          onProfile={() => setProfileOpen(true)}
        />
      )}
      {invite && (
        <Toast
          actions={
            <>
              <button className="btn red small" onClick={() => pick(invite)}>
                <Play /> Watch together
              </button>
              <button
                className="btn ghost small"
                onClick={() => {
                  setDismissed((d) => [...d, invite.id]);
                  ctrl?.decline(invite.id);
                }}
              >
                Not now
              </button>
            </>
          }
        >
          <b>{asked?.openedBy || "Someone"}</b> started <b title={invite.title}>{shortTitle(invite.title)}</b>. Watch together?
        </Toast>
      )}
      {roomOpened && onHome && !modal && !partnerJoin && !invite && (
        <Toast
          actions={
            <>
              <button
                className="btn red small"
                onClick={() => {
                  setPartnerJoin(roomOpened);
                  setRoomOpened(null);
                }}
              >
                <SignIn /> Join
              </button>
              <button className="btn ghost small" onClick={() => setRoomOpened(null)}>
                Not now
              </button>
            </>
          }
        >
          <b>{roomOpened.name}</b> opened their room. Join now?
        </Toast>
      )}
      {notice && !invite && <Toast>{notice}</Toast>}
      {deleting && (
        <DeleteModal
          movie={deleting}
          note={
            session?.role === "guest"
              ? `This removes your copy from this computer. While ${session.hostName} still has it, you can download it again.`
              : session
                ? "This removes it from this computer. Anyone in the room who hasn't downloaded it can't watch it from you any more."
                : "This removes it from this computer. Anyone who has their own copy keeps it."
          }
          onCancel={() => setDeleting(null)}
          onDone={() => {
            setDeleting(null);
            refreshLibrary();
            refreshRemote();
          }}
        />
      )}
      {profileOpen && <ProfilePanel name={name} avatar={avatar} onSave={saveProfile} onClose={() => setProfileOpen(false)} />}
      {mustUpdate && session && (
        <div className="update-banner">
          Hearth {update?.version} is out and has to be installed. It'll start when you leave the room.
        </div>
      )}
      <WindowControls />
    </>
  );
}
