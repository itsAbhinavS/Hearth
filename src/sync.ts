// Watch-together sync.
//
// Every video someone is watching is its own little room inside the room. Anyone can
// start a video, anyone can walk into one that's already on (and lands at the same
// spot), and anyone inside can play, pause and seek it. Several videos can be on at
// once, each with its own people. Voice stays room-wide.
//
// The host's app keeps the books for all of them and owns the clock: the shared state
// lists every video that's on, whether it plays, where the playhead was at a given host
// time, who is in it and who was asked to join. Every player (the host's own too)
// follows that state; nobody's <video> is the source of truth.
//
// Who is in which video comes from each person's status, which says what they're
// watching (or nothing). It's sent twice a second and straight away on every change, so
// a lost message never leaves anyone stuck: the next status puts it right. A video with
// nobody left in it is over.
//
// Play / pause / seek go through the host, which applies them and sends the new state to
// everyone. Each person reports how many seconds are ready ahead of their playhead; if
// anyone in a video runs low, the host pauses that video for everyone in it and shows
// who they're waiting for, then resumes once there is enough buffered. Other videos
// carry on.
//
// When someone starts a new video, everyone who isn't watching anything gets
// "Watch together?" and the video waits for them, until they open it, say "Not now" or
// someone in it presses "Start without".
//
// The host is Hearth Server (server/engine.ts), which keeps the books but never watches
// anything itself (`hostWatches` false). Every person is a guest.
//
// Messages the host receives carry `from` (the sender's id, added by the server, so
// nobody can pretend to be someone else). The host answers a guest's ping with `to`
// set, and the server delivers that answer to that guest only.
//
// Messages can be lost (a dropped connection, a reconnect). Nothing depends on any
// single message arriving: the host re-sends the whole state every couple of seconds,
// and every guest re-sends its status twice a second, so everyone comes back in line
// once messages flow again.

import type { MovieInfo } from "./api";

/** Pause a video when anyone in it has less than this buffered (seconds). */
export const LOW_WATER = 3;
/** Resume it once everyone in it has this much buffered. */
export const HIGH_WATER = 15;

/** One video that's on, and the people in it. */
export type Model = {
  movieId: string | null;
  title: string;
  duration: number;
  /** Name of the person who started it. */
  openedBy: string;
  playing: boolean;
  position: number;
  at: number; // host clock (ms) when `position` was true
  waiting: boolean;
  waitReason: "loading" | "absent" | "reconnecting" | null;
  waitName: string;
  /** Device id of the person we're waiting for ("" for the host). */
  waitId: string;
  waitPct: number;
  solo: boolean; // someone chose to carry on without a person
  /** Device ids of the people watching it ("" is the host). */
  members: string[];
  /** People asked to join when it started, who haven't joined or said "Not now". */
  invited: string[];
};

/** Everything that's on in the room. */
export type RoomState = { videos: Model[]; seq: number };

/** waitId while a guest's own connection to the host is down. */
export const OWN_LINK = "own-link";

export type LocalStatus = {
  inPlayer: boolean;
  movieId: string | null;
  ahead: number;
  progress: number;
};

type Watching = { id: string; title: string; duration: number };

/** What each person tells the host. */
type FullStatus = LocalStatus & {
  /** The video they're in (their player may still be opening). */
  watching: Watching | null;
  /** Videos they said "Not now" to. */
  declined: string[];
};
type Status = FullStatus & { ts: number };

/** A guest as the host's app knows them: online now, or `away` while they reconnect. */
export type Guest = { id: string; name: string; online: boolean; away?: boolean };

/** How sync messages travel: the server and the browser use WebRTC, tests a fake network. */
export type Transport = {
  send: (msg: unknown) => Promise<unknown>;
  listen: (cb: (msg: never) => void) => Promise<() => void>;
};

type Cmd = {
  type: "cmd";
  action: "play" | "pause" | "seek" | "solo";
  movieId: string;
  position?: number;
  /** solo: who to start without. */
  who?: string;
};
type Body =
  | { type: "state"; state: RoomState }
  | Cmd
  | { type: "status"; status: FullStatus }
  | { type: "ping"; t0: number }
  | { type: "pong"; t0: number; hostNow: number };
type Msg = Body & { from?: string; to?: string };

export const EMPTY: Model = {
  movieId: null,
  title: "",
  duration: 0,
  openedBy: "",
  playing: false,
  position: 0,
  at: 0,
  waiting: false,
  waitReason: null,
  waitName: "",
  waitId: "",
  waitPct: 0,
  solo: false,
  members: [],
  invited: [],
};

/** A status is trusted for this long; after that the person counts as silent. */
const FRESH_MS = 3000;

export class SyncController {
  state: RoomState = { videos: [], seq: 0 };
  /** The video this person is in, or null. */
  private mine: Watching | null = null;
  private declined = new Set<string>();
  private offset = 0; // hostNow - localNow (guest only)
  private bestRtt = Infinity;
  private local: LocalStatus & { ts: number } = { inPlayer: false, movieId: null, ahead: 0, progress: 0, ts: 0 };
  /** Each guest's last status, by device id. */
  private remote = new Map<string, Status>();
  /** Per video: people someone chose to start without, until they're in the player. */
  private skipped = new Map<string, Set<string>>();
  private listeners = new Set<(s: RoomState) => void>();
  private timers: number[] = [];
  private unlisten: Promise<() => void> | null = null;
  private lastBroadcast = 0;

  constructor(
    readonly role: "host" | "guest",
    readonly me: string,
    /** Host: the guests in the room. */
    private guests: () => Guest[],
    private net: Transport,
    /** This computer's clock (ms). Tests give each side its own, skewed clock. */
    private now: () => number = Date.now,
    /** Guest: this person's device id as the host sees it. */
    private myIdOf: () => string = () => "",
    /** Host: false when the host is only a server and never watches (Hearth Server). */
    private hostWatches = true,
  ) {}

  /** This person's id in `members`, `invited` and `waitId` (the host is always ""). */
  get myId() {
    return this.role === "host" ? "" : this.myIdOf();
  }

  /** The video this person is in, or an empty model (movieId null). */
  get model(): Model {
    const id = this.mine?.id;
    return (id && this.state.videos.find((v) => v.movieId === id)) || EMPTY;
  }

  /** The video this person has open (it may not be in the shared state yet). */
  get watching() {
    return this.mine?.id ?? null;
  }

  start() {
    // The host counts its states from its clock: a server that restarts carries on
    // above every number it sent before, so guests never take its news for old news.
    if (this.role === "host") this.state = { ...this.state, seq: Math.max(this.state.seq, Math.floor(this.now())) };
    this.unlisten = this.net.listen((m: Msg) => this.receive(m));
    this.timers.push(window.setInterval(() => this.tick(), 250));
    if (this.role === "guest") {
      this.timers.push(window.setInterval(() => this.sendStatus(), 500));
      const ping = () => this.send({ type: "ping", t0: this.now() });
      ping();
      this.timers.push(window.setInterval(ping, 3000));
    }
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.unlisten?.then((f) => f());
    this.listeners.clear();
  }

  subscribe(fn: (s: RoomState) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  hostNow() {
    return this.now() + (this.role === "host" ? 0 : this.offset);
  }

  /** Where every player in a video should be right now (this person's video by default). */
  target(m: Model = this.model) {
    const running = m.playing && !m.waiting;
    const t = m.position + (running ? (this.hostNow() - m.at) / 1000 : 0);
    return m.duration ? Math.min(t, m.duration) : t;
  }

  setLocal(s: LocalStatus) {
    this.local = { ...s, ts: this.now() };
  }

  /**
   * Guest: the connection to the host dropped (or came back). While it's down the
   * guest can't hear the host's clock, so it holds the picture where it is instead of
   * running on alone. The host's next state (a higher seq) replaces this as soon as
   * messages flow again.
   */
  setLinkDown(down: boolean, hostName: string) {
    if (this.role !== "guest") return;
    if (down) {
      const m = this.model;
      if (!m.movieId || m.waitId === OWN_LINK) return;
      const held: Model = {
        ...m,
        waiting: true,
        waitReason: "reconnecting",
        waitName: hostName,
        waitId: OWN_LINK,
        position: this.target(m),
        at: this.hostNow(),
      };
      this.publish({ ...this.state, videos: this.state.videos.map((v) => (v.movieId === m.movieId ? held : v)) });
    } else {
      // Say where we are straight away rather than at the next timer.
      this.sendStatus();
      this.send({ type: "ping", t0: this.now() });
    }
  }

  // ------------------------------------------------------------- actions

  /** Start a video, or walk into it if someone is already watching it. Leaves any other. */
  open(movie: Pick<MovieInfo, "id" | "title" | "duration">) {
    this.mine = { id: movie.id, title: movie.title, duration: movie.duration };
    this.declined.delete(movie.id);
    this.statusChanged();
  }
  /** Close the player: out of this video. Everyone else in it carries on. */
  leave() {
    if (!this.mine) return;
    this.mine = null;
    this.statusChanged();
  }
  /** "Not now" to a "Watch together?" prompt. */
  decline(movieId: string) {
    this.declined.add(movieId);
    this.statusChanged();
  }
  play() {
    this.command("play");
  }
  pause() {
    this.command("pause");
  }
  seek(position: number) {
    this.command("seek", { position });
  }
  /** Carry on without the person this video is waiting for. */
  continueSolo() {
    this.command("solo", { who: this.model.waitId });
  }

  private command(action: Cmd["action"], extra: Partial<Cmd> = {}) {
    const movieId = this.mine?.id;
    if (!movieId) return;
    const msg: Cmd = { type: "cmd", action, movieId, ...extra };
    if (this.role === "host") this.apply(msg);
    else this.send(msg);
  }

  // ------------------------------------------------------------- plumbing

  private send(msg: Msg) {
    this.net.send(msg).catch(() => {});
  }

  private fullStatus(): FullStatus {
    const { inPlayer, movieId, ahead, progress } = this.local;
    return { inPlayer, movieId, ahead, progress, watching: this.mine, declined: [...this.declined] };
  }

  private sendStatus() {
    this.send({ type: "status", status: this.fullStatus() });
  }

  /** What I'm watching (or declining) changed: tell the host now, not at the next timer. */
  private statusChanged() {
    if (this.role === "host") this.reconcile("", { ...this.fullStatus(), ts: this.now() });
    else this.sendStatus();
    // Let this side's screens follow at once (the host's state comes after).
    this.listeners.forEach((fn) => fn(this.state));
  }

  private receive(msg: Msg) {
    switch (msg.type) {
      case "state":
        if (this.role === "guest" && msg.state.seq >= this.state.seq) {
          // Forget "Not now" for videos that are over, so a fresh start asks again.
          for (const id of [...this.declined]) if (!msg.state.videos.some((v) => v.movieId === id)) this.declined.delete(id);
          this.publish(msg.state);
        }
        break;
      case "cmd":
        if (this.role === "host") this.apply(msg);
        break;
      case "status":
        if (this.role === "host" && msg.from) {
          const st: Status = { ...msg.status, declined: msg.status.declined ?? [], ts: this.now() };
          this.remote.set(msg.from, st);
          // A QUIC stream keeps order, so this status is newer than anything this guest
          // sent before it: what it says they're watching is true right now.
          this.reconcile(msg.from, st);
        }
        break;
      case "ping":
        if (this.role === "host") this.send({ type: "pong", t0: msg.t0, hostNow: this.now(), to: msg.from });
        break;
      case "pong": {
        const now = this.now();
        const rtt = now - msg.t0;
        // Keep the sample with the lowest round trip: it has the least jitter in it.
        if (rtt <= this.bestRtt * 1.5 || rtt < 40) {
          this.bestRtt = Math.min(this.bestRtt, rtt);
          this.offset = msg.hostNow - (msg.t0 + rtt / 2);
        }
        break;
      }
    }
  }

  private publish(s: RoomState) {
    this.state = s;
    this.listeners.forEach((fn) => fn(s));
  }

  /** Host: replace the videos and tell everyone. */
  private commit(videos: Model[]) {
    const s = { videos, seq: this.state.seq + 1 };
    this.publish(s);
    this.lastBroadcast = this.now();
    this.send({ type: "state", state: s });
  }

  private nameOf(id: string) {
    if (id === "") return this.me;
    return this.guests().find((g) => g.id === id)?.name ?? "Someone";
  }

  private declinedBy(id: string) {
    return id === "" ? [...this.declined] : (this.remote.get(id)?.declined ?? []);
  }

  /** Host: the people watching nothing right now (they get "Watch together?"). */
  private idle(except: string) {
    const out: string[] = [];
    if (this.hostWatches && except !== "" && !this.mine) out.push("");
    for (const g of this.guests()) {
      if (!g.online || g.id === except) continue;
      if (!this.remote.get(g.id)?.watching) out.push(g.id);
    }
    return out;
  }

  /** Host: bring the videos in line with what one person says they're watching. */
  private reconcile(id: string, st: Status) {
    const w = st.watching;
    let changed = false;
    const videos = this.state.videos.map((v) => {
      let out = v;
      const member = v.members.includes(id);
      const invited = v.invited.includes(id);
      if (member && v.movieId !== w?.id) {
        out = { ...out, members: out.members.filter((x) => x !== id) };
      }
      if (invited && ((w && w.id !== v.movieId) || st.declined.includes(v.movieId!))) {
        out = { ...out, invited: out.invited.filter((x) => x !== id) };
      }
      if (w && v.movieId === w.id && !member) {
        out = { ...out, members: [...out.members, id], invited: out.invited.filter((x) => x !== id) };
      }
      if (out !== v) changed = true;
      return out;
    });
    if (w && !videos.some((v) => v.movieId === w.id)) {
      // A new video: it starts playing and asks everyone who's free to join.
      videos.push({
        ...EMPTY,
        movieId: w.id,
        title: w.title,
        duration: w.duration,
        openedBy: this.nameOf(id),
        playing: true,
        position: 0,
        at: this.now(),
        members: [id],
        invited: this.idle(id).filter((x) => !this.declinedBy(x).includes(w.id)),
      });
      this.skipped.delete(w.id);
      changed = true;
    }
    if (changed) this.commit(this.prune(videos));
  }

  /** Drop videos nobody is watching any more. */
  private prune(videos: Model[]) {
    const kept = videos.filter((v) => v.members.length > 0);
    for (const id of [...this.skipped.keys()]) if (!kept.some((v) => v.movieId === id)) this.skipped.delete(id);
    return kept;
  }

  private apply(msg: Cmd) {
    const now = this.now();
    const i = this.state.videos.findIndex((v) => v.movieId === msg.movieId);
    if (i < 0) return;
    const v = this.state.videos[i];
    const pos = this.target(v);
    let patch: Partial<Model>;
    switch (msg.action) {
      case "play":
        patch = { playing: true, position: pos, at: now };
        break;
      case "pause":
        patch = { playing: false, position: pos, at: now, waiting: false, waitReason: null };
        break;
      case "seek":
        patch = { position: Math.max(0, msg.position ?? pos), at: now };
        break;
      case "solo": {
        if (msg.who === undefined || msg.who === OWN_LINK || !v.waiting) return;
        const set = this.skipped.get(msg.movieId) ?? new Set<string>();
        set.add(msg.who);
        this.skipped.set(msg.movieId, set);
        patch = { solo: true };
        break;
      }
    }
    this.commit(this.state.videos.map((x, k) => (k === i ? { ...x, ...patch } : x)));
  }

  private tick() {
    if (this.role !== "host") return;
    const now = this.now();
    const guests = this.guests();
    const inRoom = (id: string) => id === "" || guests.some((g) => g.id === id);
    // Forget people who left the room.
    for (const id of [...this.remote.keys()]) if (!inRoom(id)) this.remote.delete(id);
    for (const set of this.skipped.values()) for (const id of [...set]) if (!inRoom(id)) set.delete(id);

    let changed = false;
    const videos = this.state.videos.map((v) => {
      let m = v;
      if (!v.members.every(inRoom) || !v.invited.every(inRoom)) {
        m = { ...v, members: v.members.filter(inRoom), invited: v.invited.filter(inRoom) };
        changed = true;
      }
      const patch = this.watch(m, guests, now);
      if (patch) {
        m = { ...m, ...patch };
        changed = true;
      }
      return m;
    });
    if (changed) this.commit(this.prune(videos));
    // Re-send the state every couple of seconds whatever else is going on: someone who
    // missed a change (a dropout, a lost message) would otherwise never hear of it,
    // and a video waiting for them would wait forever.
    else if (now - this.lastBroadcast > 2000) this.commit(this.state.videos);
  }

  /** Host: should this video wait for someone (or stop waiting)? */
  private watch(m: Model, guests: Guest[], now: number): Partial<Model> | null {
    const id = m.movieId!;
    const pos = this.target(m);
    const remaining = m.duration ? m.duration - pos : Infinity;
    const skipped = this.skipped.get(id) ?? new Set<string>();

    type Person = { id: string; name: string; st: FullStatus | null; away?: boolean; member: boolean };
    const people: Person[] = [];
    for (const pid of [...m.members, ...m.invited]) {
      const member = m.members.includes(pid);
      if (pid === "") {
        people.push({ id: "", name: this.me, st: this.fullStatus(), member });
        continue;
      }
      const g = guests.find((x) => x.id === pid);
      if (!g) continue;
      // Someone whose connection dropped is still "in the room": wait for them (unless
      // someone chose to carry on), they'll be back in a few seconds.
      const away = !g.online && !!g.away;
      if (!g.online && !away) continue;
      const r = this.remote.get(pid);
      const st = !away && r && now - r.ts < FRESH_MS ? r : null;
      people.push({ id: pid, name: g.name, st, away, member });
    }
    const present = (p: Person) => !!p.st && p.st.inPlayer && p.st.movieId === id;
    for (const p of people) if (p.member && present(p)) skipped.delete(p.id); // they're back
    const solo = skipped.size > 0;

    type Lack = { id: string; name: string; reason: "loading" | "absent" | "reconnecting"; pct: number };
    let lacking: Lack | null = null;
    if (m.playing) {
      const need = Math.min(m.waiting ? HIGH_WATER : LOW_WATER, Math.max(0, remaining - 0.5));
      // Most pressing first: a dropped connection, then someone loading, then someone
      // who hasn't opened the video.
      const rank = { reconnecting: 0, loading: 1, absent: 2 };
      for (const p of people) {
        if (skipped.has(p.id)) continue;
        let l: Lack | null = null;
        if (p.away) l = { id: p.id, name: p.name, reason: "reconnecting", pct: 0 };
        else if (!present(p)) l = { id: p.id, name: p.name, reason: "absent", pct: 0 };
        else if (p.st!.ahead < need) l = { id: p.id, name: p.name, reason: "loading", pct: p.st!.progress };
        if (!l) continue;
        // Keep showing the same person while they're still the reason, so the message
        // doesn't flick between two people.
        const same = m.waiting && l.id === m.waitId;
        if (!lacking || rank[l.reason] < rank[lacking.reason] || (rank[l.reason] === rank[lacking.reason] && same)) lacking = l;
      }
    }

    if (lacking && !m.waiting) {
      return { waiting: true, waitReason: lacking.reason, waitName: lacking.name, waitId: lacking.id, waitPct: lacking.pct, position: pos, at: now, solo };
    } else if (lacking && m.waiting) {
      if (lacking.id !== m.waitId || lacking.name !== m.waitName || lacking.reason !== m.waitReason || Math.abs(lacking.pct - m.waitPct) >= 0.01 || solo !== m.solo) {
        return { waitReason: lacking.reason, waitName: lacking.name, waitId: lacking.id, waitPct: lacking.pct, solo };
      }
    } else if (!lacking && m.waiting) {
      return { waiting: false, waitReason: null, waitName: "", waitId: "", at: now, solo };
    } else if (solo !== m.solo) {
      return { solo };
    }
    return null;
  }
}
