import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, client, errText, isCancelled, local, Member, MovieInfo } from "./api";
import Welcome from "./screens/Welcome";
import Home from "./screens/Home";
import Room from "./screens/Room";
import Player from "./screens/Player";
import { DeleteModal, JoinModal, Toast } from "./components/Modals";
import { listNames, shortTitle } from "./components/MovieCard";
import ProfilePanel from "./components/ProfilePanel";
import { HIGH_WATER, RoomState, SyncController } from "./sync";
import { VoiceController } from "./voice";
import { Play } from "./icons";
import type { ClientState } from "./client/client";
import type { LocalVideo } from "./client/local";
import { pickFiles } from "./client/local";
import { startStreaming, streamUrl } from "./client/stream";
import type { CatalogEntry, Person } from "./shared/protocol";

type Screen = "loading" | "welcome" | "home" | "room";

/** The server this tab is connected to, so a reload rejoins by itself. */
const SESSION_TOKEN = "hearth-web-session";

const asMember = (p: Person): Member => ({ ...p, host: false });

function localInfo(v: LocalVideo): MovieInfo {
  return { id: v.id, title: v.title, size: v.size, duration: v.duration, status: local.status(v.id), hasThumb: !!v.thumb, thumb: v.thumb, mine: true };
}

export default function App() {
  const [screen, setScreen] = useState<Screen>("loading");
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("");
  const [profileOpen, setProfileOpen] = useState(false);
  /** Bumped whenever your own videos change. */
  const [localTick, setLocalTick] = useState(0);
  const [conn, setConn] = useState<ClientState>("idle");
  const [members, setMembers] = useState<Member[]>([]);
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  /** Joining: a token typed in (""), or one to rejoin with after a reload. */
  const [joining, setJoining] = useState<{ auto?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [ctrl, setCtrl] = useState<SyncController | null>(null);
  const [voice, setVoice] = useState<VoiceController | null>(null);
  /** Every video that's on, and who's in each. */
  const [roomState, setRoomState] = useState<RoomState | null>(null);
  const [playing, setPlaying] = useState<MovieInfo | null>(null);
  /** "Watch together?" prompts closed on this side, by video. */
  const [dismissed, setDismissed] = useState<string[]>([]);
  /** The video the "Remove …?" pop-up asks about. */
  const [deleting, setDeleting] = useState<MovieInfo | null>(null);
  /** False when this browser can't stream other people's videos (no service worker). */
  const streaming = useRef<Promise<boolean> | null>(null);
  const voiceRef = useRef<VoiceController | null>(null);
  voiceRef.current = voice;
  const ctrlRef = useRef<SyncController | null>(null);
  ctrlRef.current = ctrl;
  /** The last member list, kept outside React so quick changes are compared in order. */
  const membersRef = useRef<Member[]>([]);

  useEffect(() => {
    streaming.current = startStreaming(client);
    void local.load();
    const subs = [
      local.subscribe(() => {
        setLocalTick((t) => t + 1);
        client.videosChanged();
      }),
      client.on("state", (s) => {
        setConn(s);
        ctrlRef.current?.setLinkDown(s === "reconnecting", "the server");
      }),
      client.on("catalog", (c) => setCatalog([...c])),
      // Who's here. Compared with the last list to say what changed (one notice at a time).
      client.on("members", (list) => {
        const next = list.map(asMember);
        const before = membersRef.current;
        if (before.length) {
          for (const m of next) {
            if (m.id === client.you) continue;
            const old = before.find((o) => o.id === m.id);
            if (!old) setNotice(`${m.name} joined.`);
            else if (old.online && m.reconnecting) setNotice(`${m.name}'s connection dropped. Waiting for them to come back…`);
            else if (old.reconnecting && m.online) setNotice(`${m.name} is back.`);
            // Joined or back: their voice starts on a fresh chain (see VoiceController.rejoined).
            if (!old || (!old.online && m.online)) voiceRef.current?.rejoined(m.id);
          }
          for (const o of before) {
            if (o.id !== client.you && !next.some((m) => m.id === o.id)) {
              setNotice(`${o.name} left.`);
              voiceRef.current?.forget(o.id);
            }
          }
        }
        membersRef.current = next;
        setMembers(next);
      }),
      client.on("ended", ({ reason }) => {
        endSync();
        sessionStorage.removeItem(SESSION_TOKEN);
        setScreen((s) => (s === "room" ? "home" : s));
        setNotice(reason);
      }),
    ];

    api.getProfile().then(({ name: n, avatar: a }) => {
      setAvatar(a ?? "");
      if (n) {
        setName(n);
        setScreen("home");
        // Reloaded while connected: straight back in, keeping this tab's seat.
        const again = sessionStorage.getItem(SESSION_TOKEN);
        if (again) setJoining({ auto: again });
      } else {
        setScreen("welcome");
      }
    });

    // Last line of defence: an error nobody caught shows up as a message instead of
    // silently breaking a button.
    const onRejection = (e: PromiseRejectionEvent) => {
      if (isCancelled(e.reason)) return;
      console.error(e.reason);
      setNotice(errText(e.reason));
    };
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      subs.forEach((f) => f());
      window.removeEventListener("unhandledrejection", onRejection);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  function startSync() {
    const c = new SyncController(
      "guest",
      name,
      () => [],
      {
        send: async (m) => client.sendSync(m),
        listen: async (cb) => client.on("sync", cb as never),
      },
      Date.now,
      () => client.you,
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
    setMembers([]);
    setCatalog([]);
    membersRef.current = [];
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

  function joined(token: string) {
    setJoining(null);
    sessionStorage.setItem(SESSION_TOKEN, token);
    membersRef.current = client.members.map(asMember);
    setMembers(membersRef.current);
    setCatalog([...client.catalog]);
    startSync();
    setScreen("room");
  }

  function leave() {
    endSync();
    client.leave();
    sessionStorage.removeItem(SESSION_TOKEN);
    setScreen("home");
  }

  // ------------------------------------------------------------- the videos

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const mine = useMemo(() => local.list.map(localInfo), [localTick]);

  /** Everyone's videos, then yours that aren't playable yet ("Allow", find the file). */
  const roomMovies = useMemo(() => {
    const out: MovieInfo[] = catalog.map((c) => {
      const own = c.owner === client.you;
      return {
        id: c.id,
        title: c.title,
        size: c.size,
        duration: c.duration,
        status: c.online ? "ready" : "missing",
        hasThumb: true,
        thumb: client.thumbs.get(c.id) ?? (own ? local.list.find((v) => v.id === c.id)?.thumb : undefined),
        owner: c.owner,
        ownerName: c.ownerName,
        mine: own,
      };
    });
    for (const m of mine) if (!out.some((o) => o.id === m.id)) out.push(m);
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog, mine]);

  /** Opens a video of yours again: Chrome/Edge's "Allow", or picking the file once more. */
  const fix = useCallback(async (m: MovieInfo) => {
    if (m.status === "locked") {
      if (!(await local.unlock(m.id))) setNotice(`Couldn't open ${shortTitle(m.title)}. Pick the file again.`);
      return;
    }
    const [picked] = await pickFiles(false);
    if (!picked) return;
    if (!(await local.relink(m.id, picked.file, picked.handle))) {
      setNotice(`That's a different file. Pick ${shortTitle(m.title)} again.`);
    }
  }, []);

  /** Start a video, or walk into it if someone is already watching it. */
  async function pick(m: MovieInfo) {
    if (!ctrl) return;
    if (m.mine && m.status !== "ready") return fix(m);
    if (m.status !== "ready") {
      setNotice(`${m.ownerName || "Its owner"} is away. ${shortTitle(m.title)} is back when they are.`);
      return;
    }
    if (!m.mine && !(await streaming.current)) {
      setNotice("This browser can't stream videos from others (a private window can block it). Try a normal Chrome, Edge or Firefox window.");
      return;
    }
    ctrl.open(m);
    setPlaying(m);
  }

  /** Out of this video; anyone else in it carries on. */
  function closePlayer() {
    ctrl?.leave();
    setPlaying(null);
  }

  // A video whose owner has gone: the player can't go on. A few seconds' grace first:
  // after a reconnect the list can arrive before the owner is back.
  const gone = !!playing && !playing.mine && screen === "room" && !catalog.some((c) => c.id === playing.id);
  useEffect(() => {
    if (!gone || !playing) return;
    const t = setTimeout(() => {
      ctrl?.leave();
      setPlaying(null);
      setNotice(`${shortTitle(playing.title)} stopped: ${playing.ownerName || "its owner"} took it off or left.`);
    }, 8000);
    return () => clearTimeout(t);
  }, [gone, playing, ctrl]);

  // Your own video plays straight from the file.
  const ownFile = playing?.mine ? local.file(playing.id) : undefined;
  const ownUrl = useMemo(() => (ownFile ? URL.createObjectURL(ownFile) : ""), [ownFile]);
  useEffect(() => () => void (ownUrl && URL.revokeObjectURL(ownUrl)), [ownUrl]);

  /** Who is watching what, for the cards and the prompt. */
  const watchers: Record<string, Member[]> = {};
  for (const v of roomState?.videos ?? []) watchers[v.movieId!] = members.filter((m) => v.members.includes(m.id));

  // One prompt, for someone watching nothing: who's watching what, and "Watch together?"
  const myId = ctrl?.myId ?? "";
  const asked = !playing ? roomState?.videos.find((v) => v.invited.includes(myId) && !dismissed.includes(v.movieId!)) : undefined;
  const invite = asked ? roomMovies.find((m) => m.id === asked.movieId) : undefined;
  const inviteNames = asked ? watchers[asked.movieId!]?.map((m) => m.name) ?? [] : [];

  if (screen === "loading") return <div className="splash" />;
  if (screen === "welcome") return <Welcome onDone={saveName} />;

  return (
    <>
      {screen === "room" ? (
        <Room
          me={name}
          members={members}
          you={client.you}
          max={client.max}
          reconnecting={conn === "reconnecting"}
          voice={voice}
          movies={roomMovies}
          watchers={watchers}
          onPick={pick}
          onDelete={setDeleting}
          onLeave={leave}
          onProfile={() => setProfileOpen(true)}
        />
      ) : (
        <Home
          name={name}
          avatar={avatar}
          onProfile={() => setProfileOpen(true)}
          library={mine}
          onJoin={() => setJoining({})}
          onFix={fix}
          onDelete={setDeleting}
        />
      )}

      {joining && (
        <JoinModal
          auto={joining.auto}
          onJoined={joined}
          onCancel={() => {
            setJoining(null);
            sessionStorage.removeItem(SESSION_TOKEN);
          }}
        />
      )}
      {playing && ctrl && screen === "room" && (
        <Player
          movie={playing}
          src={playing.mine ? ownUrl : streamUrl(playing.id)}
          ctrl={ctrl}
          voice={voice}
          roomState={roomState}
          from={playing.mine ? "your computer" : `${playing.ownerName}'s computer`}
          source={{
            ahead: (pos) => client.ahead(playing.id, pos),
            // Twice what "everyone starts together" waits for, so a short dip never pauses anyone.
            prefetch: (pos) => client.prefetch(playing.id, pos, HIGH_WATER * 2),
          }}
          members={members}
          you={client.you}
          onClose={closePlayer}
          onProfile={() => setProfileOpen(true)}
        />
      )}
      {invite && asked && (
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
          <b>{listNames(inviteNames) || asked.openedBy || "Someone"}</b> {inviteNames.length > 1 ? "are" : "is"} watching{" "}
          <b title={invite.title}>{shortTitle(invite.title)}</b>. Watch together?
        </Toast>
      )}
      {notice && !invite && <Toast>{notice}</Toast>}
      {deleting && (
        <DeleteModal
          movie={deleting}
          onCancel={() => setDeleting(null)}
          onDone={() => {
            if (playing?.id === deleting.id) closePlayer();
            setDeleting(null);
          }}
        />
      )}
      {profileOpen && <ProfilePanel name={name} avatar={avatar} onSave={saveProfile} onClose={() => setProfileOpen(false)} />}
    </>
  );
}
