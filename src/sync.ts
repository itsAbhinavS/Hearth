// Watch-together sync.
//
// The host owns the clock. The shared "model" says which video is open, whether it
// is playing, and where the playhead was at a given host time. Both players (the
// host's own too) follow the model; nobody's <video> is the source of truth.
//
// Every play / pause / seek from either side goes through the host, which applies
// it and broadcasts the new model. Each side reports how many seconds are ready
// ahead of its playhead; if anyone runs low, the host pauses both and shows who we
// are waiting for, then resumes both when there is enough buffered.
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
  waitPct: number;
  solo: boolean; // host chose to continue without an absent guest
  seq: number;
};

export type LocalStatus = {
  inPlayer: boolean;
  movieId: string | null;
  ahead: number;
  progress: number;
};

type Status = LocalStatus & { ts: number };

/** How sync messages travel. The app uses the Rust side; tests use a fake network. */
export type Transport = {
  send: (msg: unknown) => Promise<unknown>;
  listen: (cb: (msg: never) => void) => Promise<() => void>;
};

const appTransport: Transport = {
  send: (msg) => api.sendSync(msg),
  listen: (cb) => on("sync", cb),
};

type Msg =
  | { type: "state"; model: Model }
  | { type: "cmd"; action: "open" | "play" | "pause" | "seek" | "stop" | "solo"; position?: number; movie?: Pick<MovieInfo, "id" | "title" | "duration">; by?: string }
  | { type: "status"; status: LocalStatus }
  | { type: "ping"; t0: number }
  | { type: "pong"; t0: number; hostNow: number };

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
  waitPct: 0,
  solo: false,
  seq: 0,
};

export class SyncController {
  model: Model = { ...EMPTY };
  private offset = 0; // hostNow - localNow (guest only)
  private bestRtt = Infinity;
  private local: Status = { inPlayer: false, movieId: null, ahead: 0, progress: 0, ts: 0 };
  private remote: Status | null = null;
  private listeners = new Set<(m: Model) => void>();
  private timers: number[] = [];
  private unlisten: Promise<() => void> | null = null;
  private lastBroadcast = 0;

  constructor(
    readonly role: "host" | "guest",
    readonly me: string,
    /** The other person: online now, or `away` while their connection is being re-established. */
    private partner: () => { name: string | null; online: boolean; away?: boolean },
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
      if (!this.model.movieId || this.model.waitReason === "reconnecting") return;
      this.publish({ ...this.model, waiting: true, waitReason: "reconnecting", waitName: hostName, position: this.target(), at: this.hostNow() });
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
  continueSolo() {
    this.command({ type: "cmd", action: "solo" });
  }

  private command(msg: Extract<Msg, { type: "cmd" }>) {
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
        if (this.role === "host") this.remote = { ...msg.status, ts: this.now() };
        break;
      case "ping":
        if (this.role === "host") this.send({ type: "pong", t0: msg.t0, hostNow: this.now() });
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

  private apply(msg: Extract<Msg, { type: "cmd" }>) {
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
        this.update({ solo: true });
        break;
      case "stop":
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
    const partner = this.partner();
    const people: { name: string; st: Status | null; away?: boolean }[] = [{ name: this.me, st: this.local }];
    let solo = m.solo;
    // Someone whose connection dropped is still "in the room": wait for them (unless
    // the host chose to carry on), they'll be back in a few seconds.
    const away = !partner.online && !!partner.away;
    if ((partner.online || away) && partner.name) {
      const st = !away && this.remote && this.now() - this.remote.ts < 3000 ? this.remote : null;
      const present = !!st && st.inPlayer && st.movieId === m.movieId;
      if (present && solo) solo = false; // they came back
      if (!solo) people.push({ name: partner.name, st, away });
    }

    let lacking: { name: string; reason: "loading" | "absent" | "reconnecting"; pct: number } | null = null;
    if (m.playing) {
      const need = Math.min(m.waiting ? HIGH_WATER : LOW_WATER, Math.max(0, remaining - 0.5));
      for (const p of people) {
        const st = p.st;
        if (p.away) {
          lacking = { name: p.name, reason: "reconnecting", pct: 0 };
          break;
        } else if (!st || !st.inPlayer || st.movieId !== m.movieId) {
          lacking ??= { name: p.name, reason: "absent", pct: 0 };
        } else if (st.ahead < need) {
          lacking = { name: p.name, reason: "loading", pct: st.progress };
          break;
        }
      }
    }

    const now = this.now();
    if (lacking && !m.waiting) {
      this.update({ waiting: true, waitReason: lacking.reason, waitName: lacking.name, waitPct: lacking.pct, position: pos, at: now, solo });
    } else if (lacking && m.waiting) {
      if (lacking.name !== m.waitName || lacking.reason !== m.waitReason || Math.abs(lacking.pct - m.waitPct) >= 0.01 || solo !== m.solo) {
        this.update({ waitReason: lacking.reason, waitName: lacking.name, waitPct: lacking.pct, solo });
      }
    } else if (!lacking && m.waiting) {
      this.update({ waiting: false, waitReason: null, waitName: "", at: now, solo });
    } else if (solo !== m.solo) {
      this.update({ solo });
    } else if (now - this.lastBroadcast > 2000) {
      this.update({});
    }
  }
}
