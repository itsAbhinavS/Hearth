// Watch-together sync.
//
// The host owns the clock. The shared "model" says which video is open, whether it
// is playing, and where the playhead was at a given host time. Both players (the
// host's own too) follow the model; nobody's <video> is the source of truth.
//
// Every play / pause / seek from anyone goes through the host, which applies it and
// broadcasts the new model to every guest. Each guest reports how many seconds are
// ready ahead of its playhead; if anyone runs low, the host pauses everyone and shows
// who we are waiting for, then resumes everyone when there is enough buffered.
//
// Messages a guest receives carry `from` (the sender's device id, added by the Rust
// side, so nobody can pretend to be someone else). The host answers a guest's ping
// with `to` set, and the Rust side delivers that answer to that guest only.
//
// Messages can be lost (a dropped connection, a reconnect). Nothing depends on any
// single message arriving: the host re-sends the whole model every couple of
// seconds, and the guest re-sends its status twice a second, so both sides always
// come back in line once messages flow again.

import { api, on, MovieInfo } from "./api";

/** Pause both when anyone has less than this buffered (seconds). */
export const LOW_WATER = 3;
/** Resume both once everyone has this much buffered. */
export const HIGH_WATER = 15;

export type Model = {
  movieId: string | null;
  title: string;
  duration: number;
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
  solo: boolean; // host chose to continue without someone
  seq: number;
};

/** waitId while a guest's own connection to the host is down. */
export const OWN_LINK = "own-link";

export type LocalStatus = {
  inPlayer: boolean;
  movieId: string | null;
  ahead: number;
  progress: number;
};

type Status = LocalStatus & { ts: number };

/** A guest as the host's app knows them: online now, or `away` while they reconnect. */
export type Guest = { id: string; name: string; online: boolean; away?: boolean };

/** How sync messages travel. The app uses the Rust side; tests use a fake network. */
export type Transport = {
  send: (msg: unknown) => Promise<unknown>;
  listen: (cb: (msg: never) => void) => Promise<() => void>;
};

const appTransport: Transport = {
  send: (msg) => api.sendSync(msg),
  listen: (cb) => on("sync", cb),
};

type Body =
  | { type: "state"; model: Model }
  | {
      type: "cmd";
      action: "open" | "play" | "pause" | "seek" | "stop" | "solo";
      position?: number;
      movie?: Pick<MovieInfo, "id" | "title" | "duration">;
      by?: string;
      /** solo: who to start without. */
      who?: string;
    }
  | { type: "status"; status: LocalStatus }
  | { type: "ping"; t0: number }
  | { type: "pong"; t0: number; hostNow: number };
type Msg = Body & { from?: string; to?: string };

const EMPTY: Model = {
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
  seq: 0,
};

export class SyncController {
  model: Model = { ...EMPTY };
  private offset = 0; // hostNow - localNow (guest only)
  private bestRtt = Infinity;
  private local: Status = { inPlayer: false, movieId: null, ahead: 0, progress: 0, ts: 0 };
  /** Each guest's last status, by device id. */
  private remote = new Map<string, Status>();
  /** Guests the host chose to start without, until they're back in the player. */
  private skipped = new Set<string>();
  private listeners = new Set<(m: Model) => void>();
  private timers: number[] = [];
  private unlisten: Promise<() => void> | null = null;
  private lastBroadcast = 0;

  constructor(
    readonly role: "host" | "guest",
    readonly me: string,
    /** Host: the guests in the room. */
    private guests: () => Guest[],
    private net: Transport = appTransport,
    /** This computer's clock (ms). Tests give each side its own, skewed clock. */
    private now: () => number = Date.now,
  ) {}

  start() {
    this.unlisten = this.net.listen((m: Msg) => this.receive(m));
    this.timers.push(window.setInterval(() => this.tick(), 250));
    if (this.role === "guest") {
      this.timers.push(window.setInterval(() => this.send({ type: "status", status: this.localStatus() }), 500));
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

  subscribe(fn: (m: Model) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  hostNow() {
    return this.now() + (this.role === "host" ? 0 : this.offset);
  }

  /** Where every player should be right now. */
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
      if (!this.model.movieId || this.model.waitId === OWN_LINK) return;
      this.publish({
        ...this.model,
        waiting: true,
        waitReason: "reconnecting",
        waitName: hostName,
        waitId: OWN_LINK,
        position: this.target(),
        at: this.hostNow(),
      });
    } else {
      // Say where we are straight away rather than at the next timer.
      this.send({ type: "status", status: this.localStatus() });
      this.send({ type: "ping", t0: this.now() });
    }
  }

  // ------------------------------------------------------------- actions

  open(movie: MovieInfo) {
    this.command({ type: "cmd", action: "open", movie: { id: movie.id, title: movie.title, duration: movie.duration }, by: this.me });
  }
  play() {
    this.command({ type: "cmd", action: "play" });
  }
  pause() {
    this.command({ type: "cmd", action: "pause" });
  }
  seek(position: number) {
    this.command({ type: "cmd", action: "seek", position });
  }
  stopMovie() {
    this.command({ type: "cmd", action: "stop" });
  }
  /** Carry on without the person we're waiting for. */
  continueSolo() {
    this.command({ type: "cmd", action: "solo", who: this.model.waitId });
  }

  private command(msg: Extract<Body, { type: "cmd" }>) {
    if (this.role === "host") this.apply(msg);
    else this.send(msg);
  }

  // ------------------------------------------------------------- plumbing

  private send(msg: Msg) {
    this.net.send(msg).catch(() => {});
  }

  private localStatus(): LocalStatus {
    const { inPlayer, movieId, ahead, progress } = this.local;
    return { inPlayer, movieId, ahead, progress };
  }

  private receive(msg: Msg) {
    switch (msg.type) {
      case "state":
        if (this.role === "guest" && msg.model.seq >= this.model.seq) this.publish(msg.model);
        break;
      case "cmd":
        if (this.role === "host") this.apply(msg);
        break;
      case "status":
        if (this.role === "host" && msg.from) this.remote.set(msg.from, { ...msg.status, ts: this.now() });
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

  private publish(m: Model) {
    this.model = m;
    this.listeners.forEach((fn) => fn(m));
  }

  /** Host: change the model and tell the guest. */
  private update(patch: Partial<Model>) {
    const m = { ...this.model, ...patch, seq: this.model.seq + 1 };
    this.publish(m);
    this.lastBroadcast = this.now();
    this.send({ type: "state", model: m });
  }

  private apply(msg: Extract<Body, { type: "cmd" }>) {
    const now = this.now();
    const pos = this.target();
    switch (msg.action) {
      case "open":
        if (!msg.movie) return;
        if (msg.movie.id === this.model.movieId) return;
        this.update({
          ...EMPTY,
          seq: this.model.seq,
          movieId: msg.movie.id,
          title: msg.movie.title,
          duration: msg.movie.duration,
          openedBy: msg.by ?? "",
          playing: true,
          position: 0,
          at: now,
        });
        break;
      case "play":
        this.update({ playing: true, position: pos, at: now });
        break;
      case "pause":
        this.update({ playing: false, position: pos, at: now, waiting: false, waitReason: null });
        break;
      case "seek":
        this.update({ position: Math.max(0, msg.position ?? pos), at: now });
        break;
      case "solo":
        if (msg.who === undefined || msg.who === "") return; // never without the host
        this.skipped.add(msg.who);
        this.update({ solo: true });
        break;
      case "stop":
        this.skipped.clear();
        this.update({ ...EMPTY, seq: this.model.seq });
        break;
    }
  }

  private tick() {
    if (this.role !== "host") return;
    const m = this.model;
    if (!m.movieId) {
      // Nothing on, but keep re-sending: a lost "stop" must still reach the guest.
      if (this.now() - this.lastBroadcast > 2000) this.update({});
      return;
    }

    const pos = this.target();
    const remaining = m.duration ? m.duration - pos : Infinity;
    const now = this.now();
    const guests = this.guests();
    const people: { id: string; name: string; st: Status | null; away?: boolean }[] = [{ id: "", name: this.me, st: this.local }];
    // Forget people who left the room.
    for (const id of [...this.skipped]) if (!guests.some((g) => g.id === id)) this.skipped.delete(id);
    for (const id of [...this.remote.keys()]) if (!guests.some((g) => g.id === id)) this.remote.delete(id);
    for (const g of guests) {
      // Someone whose connection dropped is still "in the room": wait for them (unless
      // the host chose to carry on), they'll be back in a few seconds.
      const away = !g.online && !!g.away;
      if (!g.online && !away) continue;
      const r = this.remote.get(g.id);
      const st = !away && r && now - r.ts < 3000 ? r : null;
      const present = !!st && st.inPlayer && st.movieId === m.movieId;
      if (present) this.skipped.delete(g.id); // they came back
      if (!this.skipped.has(g.id)) people.push({ id: g.id, name: g.name, st, away });
    }
    const solo = this.skipped.size > 0;

    type Lack = { id: string; name: string; reason: "loading" | "absent" | "reconnecting"; pct: number };
    let lacking: Lack | null = null;
    if (m.playing) {
      const need = Math.min(m.waiting ? HIGH_WATER : LOW_WATER, Math.max(0, remaining - 0.5));
      // Most pressing first: a dropped connection, then someone loading, then someone
      // who hasn't opened the video.
      const rank = { reconnecting: 0, loading: 1, absent: 2 };
      for (const p of people) {
        const st = p.st;
        let l: Lack | null = null;
        if (p.away) l = { id: p.id, name: p.name, reason: "reconnecting", pct: 0 };
        else if (!st || !st.inPlayer || st.movieId !== m.movieId) l = { id: p.id, name: p.name, reason: "absent", pct: 0 };
        else if (st.ahead < need) l = { id: p.id, name: p.name, reason: "loading", pct: st.progress };
        if (!l) continue;
        // Keep showing the same person while they're still the reason, so the message
        // doesn't flick between two people.
        const same = m.waiting && l.id === m.waitId;
        if (!lacking || rank[l.reason] < rank[lacking.reason] || (rank[l.reason] === rank[lacking.reason] && same)) lacking = l;
      }
    }

    if (lacking && !m.waiting) {
      this.update({ waiting: true, waitReason: lacking.reason, waitName: lacking.name, waitId: lacking.id, waitPct: lacking.pct, position: pos, at: now, solo });
    } else if (lacking && m.waiting) {
      if (lacking.id !== m.waitId || lacking.name !== m.waitName || lacking.reason !== m.waitReason || Math.abs(lacking.pct - m.waitPct) >= 0.01 || solo !== m.solo) {
        this.update({ waitReason: lacking.reason, waitName: lacking.name, waitId: lacking.id, waitPct: lacking.pct, solo });
      }
    } else if (!lacking && m.waiting) {
      this.update({ waiting: false, waitReason: null, waitName: "", waitId: "", at: now, solo });
    } else if (solo !== m.solo) {
      this.update({ solo });
    }
    // Re-send the state every couple of seconds whatever else is going on: someone who
    // missed a change (a dropout, a lost message) would otherwise never hear of it,
    // and a room waiting for them would wait forever.
    if (this.now() - this.lastBroadcast > 2000) this.update({});
  }
}
