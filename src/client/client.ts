// Hearth web's connection to Hearth Server.
//
// Joining: the token gives the relay topic and key; the browser sends a WebRTC offer
// through the relays (again every few seconds until answered), the server answers, and
// from then on everything goes over the direct connection. A dropped connection is
// rebuilt the same way for up to two minutes, keeping this browser's seat.
//
// Watching: the <video> asks the service worker for bytes (stream.ts), which asks this
// file. Pieces come from the server (which gets them from the owner's browser) and are
// kept in memory; the next few megabytes are fetched ahead. Your own videos are read
// straight from the file on this computer.
//
// Owning: when the server asks for pieces of a video you added, they're read from the
// file and sent back. Nothing is uploaded unless someone is watching that part.

import { ByteCache } from "../shared/cache";
import { closeLink, gathered, Link, makeLink, Sender } from "../shared/rtc";
import { Signal } from "../shared/signal";
import { findToken, Keys, parseToken, tokenKeys } from "../shared/token";
import {
  CatalogEntry,
  MAX_PEOPLE,
  packPiece,
  Person,
  PIECE,
  pieceCount,
  PROTOCOL,
  randomId,
  SignalMsg,
  ToClient,
  ToServer,
  unpackPiece,
  unpackVoice,
  VideoMeta,
} from "../shared/protocol";

export type ClientState = "idle" | "connecting" | "connected" | "reconnecting";

/** Your own videos, as the client needs them. LocalLibrary (local.ts) provides this. */
export type OwnVideos = {
  available(): (VideoMeta & { thumb: string })[];
  file(id: string): File | undefined;
};

type Events = {
  state: ClientState;
  members: Person[];
  catalog: CatalogEntry[];
  sync: Record<string, unknown>;
  voice: { from: string; frame: Uint8Array };
  ended: { reason: string };
};

/** Pieces kept in this browser for playback. */
const STORE_BYTES = 192 * 1024 * 1024;
/** How far ahead of what the player asked for to fetch. */
const READ_AHEAD = 64; // pieces = 4 MB
const PIECE_TIMEOUT_MS = 10_000;
const PIECE_TRIES = 8;
const RECONNECT_MS = 120_000;
const PING_MS = 2000;
const SILENT_MS = 9000;

export class JoinError extends Error {}

export const NOT_FOUND = "Couldn't find the server. Check the token, and that Hearth Server is started.";
export const NO_ROUTE = "Found the server, but couldn't connect to it from this network. Try another network (mobile data or Wi-Fi).";
export const NO_RELAY = "Couldn't reach the internet services Hearth uses to find the server. Check your connection and try again.";

type Inflight = { waiters: ((d: Uint8Array | null) => void)[]; at: number; tries: number; n: number; i: number };

export class HearthClient {
  /** This tab's id: the same across reloads of this tab, different in another tab. */
  readonly id: string;
  private readonly secret: string;
  state: ClientState = "idle";
  you = "";
  max = MAX_PEOPLE;
  members: Person[] = [];
  catalog: CatalogEntry[] = [];
  thumbs = new Map<string, string>();
  private keys: Keys | null = null;
  private signal: Signal | null = null;
  private link: Link | null = null;
  private ctl: Sender | null = null;
  private bulk: Sender | null = null;
  private waiting: { nonce: string; done: (m: SignalMsg) => void } | null = null;
  private greeted: ((m: ToClient) => void) | null = null;
  private lastHeard = 0;
  private timers: number[] = [];
  private store = new ByteCache<Uint8Array>(STORE_BYTES);
  private inflight = new Map<string, Inflight>();
  private want = new Map<number, Set<number>>();
  private flushQueued = false;
  private listeners: { [K in keyof Events]?: Set<(v: Events[K]) => void> } = {};
  /** What the server was last told about your videos: id → title and size. */
  private sentVideos = new Map<string, string>();
  /** Bumped on leave, so a reconnect loop from before stops. */
  private epoch = 0;
  profile = { name: "", avatar: "" };

  constructor(private own: OwnVideos) {
    const saved = sessionStorage.getItem("hearth-client");
    const parsed = saved ? (JSON.parse(saved) as { id: string; secret: string }) : null;
    this.id = parsed?.id ?? randomId(8);
    this.secret = parsed?.secret ?? randomId(16);
    if (!parsed) sessionStorage.setItem("hearth-client", JSON.stringify({ id: this.id, secret: this.secret }));
  }

  on<K extends keyof Events>(event: K, fn: (v: Events[K]) => void): () => void {
    const all = this.listeners as Record<string, Set<(v: never) => void> | undefined>;
    const set = (all[event] ??= new Set()) as unknown as Set<(v: Events[K]) => void>;
    set.add(fn);
    return () => set.delete(fn);
  }

  private emit<K extends keyof Events>(event: K, v: Events[K]) {
    (this.listeners[event] as Set<(v: Events[K]) => void> | undefined)?.forEach((fn) => fn(v));
  }

  private setState(s: ClientState) {
    if (this.state === s) return;
    this.state = s;
    this.emit("state", s);
  }

  // ------------------------------------------------------------- joining

  /** Joins the server behind `tokenText`. Throws a JoinError with a message for people. */
  async join(tokenText: string): Promise<void> {
    const token = findToken(tokenText);
    const bytes = token ? parseToken(token) : null;
    if (!bytes) throw new JoinError("That doesn't look like a Hearth token. It starts with hearth-, copied from Hearth Server.");
    this.leave();
    const epoch = this.epoch;
    this.keys = await tokenKeys(bytes);
    this.signal = new Signal(this.keys, `c/${this.id}`, (m) => this.onSignal(m));
    this.signal.start();
    this.setState("connecting");
    try {
      if (!(await this.signal.ready(12000))) throw new JoinError(NO_RELAY);
      await this.connectOnce(20000);
    } catch (e) {
      if (epoch === this.epoch) this.leave();
      throw e instanceof JoinError ? e : new JoinError(NOT_FOUND);
    }
    if (epoch !== this.epoch) throw new JoinError("Cancelled.");
    this.setState("connected");
    this.timers.push(window.setInterval(() => this.keepAlive(), PING_MS));
    this.timers.push(window.setInterval(() => this.retryPieces(), 1000));
  }

  /** Back to not connected, and the server frees the seat. */
  leave() {
    this.epoch++;
    this.timers.forEach(clearInterval);
    this.timers = [];
    const link = this.link;
    if (link && this.state === "connected") {
      this.send({ t: "leave" });
      // A moment for the goodbye to go out before the connection closes.
      window.setTimeout(() => closeLink(link), 300);
    } else {
      closeLink(link);
    }
    this.link = this.ctl = this.bulk = null;
    this.signal?.stop();
    this.signal = null;
    this.waiting = null;
    this.greeted = null;
    this.members = [];
    this.catalog = [];
    this.you = "";
    for (const f of this.inflight.values()) f.waiters.forEach((w) => w(null));
    this.inflight.clear();
    this.want.clear();
    this.setState("idle");
  }

  private onSignal(m: SignalMsg) {
    if ((m.kind === "answer" || m.kind === "refuse") && this.waiting?.nonce === m.nonce) this.waiting.done(m);
  }

  /** One attempt at a connection, within `ms`. */
  private async connectOnce(ms: number) {
    const t0 = Date.now();
    const left = () => Math.max(0, ms - (Date.now() - t0));
    const link = makeLink();
    try {
      await link.pc.setLocalDescription(await link.pc.createOffer());
      await gathered(link.pc);
      const nonce = randomId(8);
      const offer: SignalMsg = { kind: "offer", from: this.id, nonce, sdp: link.pc.localDescription!.sdp };
      const answer = await new Promise<SignalMsg | null>((done) => {
        const resend = window.setInterval(() => void this.signal?.send("s", offer), 3000);
        const give = window.setTimeout(() => finish(null), left());
        const finish = (m: SignalMsg | null) => {
          clearInterval(resend);
          clearTimeout(give);
          this.waiting = null;
          done(m);
        };
        this.waiting = { nonce, done: finish };
        void this.signal?.send("s", offer);
      });
      if (!answer) throw new JoinError(NOT_FOUND);
      if (answer.kind === "refuse") throw new JoinError(answer.reason === "full" ? `The server is full (${MAX_PEOPLE} people).` : "The server said no.");
      if (answer.kind !== "answer") throw new JoinError(NOT_FOUND);
      await link.pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
      if (!(await opened(link, Math.max(left(), 8000)))) throw new JoinError(NO_ROUTE);
      this.attach(link);
      const reply = await new Promise<ToClient | null>((done) => {
        const give = window.setTimeout(() => done(null), Math.max(left(), 8000));
        this.greeted = (m) => {
          clearTimeout(give);
          this.greeted = null;
          done(m);
        };
        const videos = this.own.available();
        this.sentVideos = new Map(videos.map((v) => [v.id, sig(v)]));
        this.send({ t: "hello", v: PROTOCOL, name: this.profile.name, avatar: this.profile.avatar, secret: this.secret, videos });
      });
      if (!reply) throw new JoinError(NO_ROUTE);
      if (reply.t === "bye") throw new JoinError(reply.reason);
    } catch (e) {
      if (this.link === link) this.link = this.ctl = this.bulk = null;
      closeLink(link);
      throw e;
    }
  }

  private attach(link: Link) {
    this.link = link;
    this.ctl = new Sender(link.ctl);
    this.bulk = new Sender(link.bulk, undefined, 2 << 20);
    this.lastHeard = Date.now();
    link.ctl.onmessage = (e) => {
      if (this.link !== link || typeof e.data !== "string") return;
      this.lastHeard = Date.now();
      try {
        this.onCtl(JSON.parse(e.data));
      } catch (err) {
        console.warn("hearth: bad message", err);
      }
    };
    link.bulk.onmessage = (e) => {
      if (this.link !== link || !(e.data instanceof ArrayBuffer)) return;
      this.lastHeard = Date.now();
      this.onPiece(e.data);
    };
    link.voice.onmessage = (e) => {
      if (this.link !== link || !(e.data instanceof ArrayBuffer)) return;
      const v = unpackVoice(e.data);
      if (v) this.emit("voice", v);
    };
    link.ctl.onclose = () => this.dropped(link);
    link.pc.onconnectionstatechange = () => {
      if (link.pc.connectionState === "failed" || link.pc.connectionState === "closed") this.dropped(link);
    };
  }

  private keepAlive() {
    if (this.state !== "connected" || !this.link) return;
    if (Date.now() - this.lastHeard > SILENT_MS) {
      this.dropped(this.link);
      return;
    }
    this.send({ t: "ping" });
  }

  /** The connection is gone: build a new one, keeping the seat. */
  private dropped(link: Link) {
    if (this.link !== link || this.state !== "connected") return;
    closeLink(link);
    this.link = this.ctl = this.bulk = null;
    this.setState("reconnecting");
    void this.reconnect(this.epoch);
  }

  private async reconnect(epoch: number) {
    const t0 = Date.now();
    while (epoch === this.epoch && Date.now() - t0 < RECONNECT_MS) {
      try {
        await this.connectOnce(15000);
        if (epoch !== this.epoch) return;
        this.setState("connected");
        this.videosChanged();
        // Anything that was on its way died with the old connection.
        for (const f of this.inflight.values()) f.at = 0;
        return;
      } catch (e) {
        if (epoch !== this.epoch) return;
        // Told to go (full, or the server stopped): no point trying again.
        if (e instanceof JoinError && e.message !== NOT_FOUND && e.message !== NO_ROUTE) {
          this.end(e.message);
          return;
        }
        await sleep(2000);
      }
    }
    if (epoch === this.epoch) this.end("Lost the connection to the server.");
  }

  private end(reason: string) {
    this.leave();
    this.emit("ended", { reason });
  }

  // ------------------------------------------------------------- messages

  private send(msg: ToServer) {
    this.ctl?.send(JSON.stringify(msg));
  }

  private onCtl(msg: ToClient) {
    switch (msg.t) {
      case "welcome":
        this.you = msg.you;
        this.max = msg.max;
        this.greeted?.(msg);
        break;
      case "bye":
        if (this.greeted) this.greeted(msg);
        else this.end(msg.reason);
        break;
      case "members":
        this.members = msg.members;
        this.emit("members", msg.members);
        break;
      case "catalog":
        this.catalog = msg.videos;
        this.emit("catalog", msg.videos);
        break;
      case "thumb":
        this.thumbs.set(msg.id, msg.data);
        this.emit("catalog", this.catalog);
        break;
      case "read":
        void this.serve(msg.n, msg.i, msg.c);
        break;
      case "sync":
        this.emit("sync", msg.m);
        break;
    }
  }

  sendSync(m: unknown) {
    if (m && typeof m === "object") this.send({ t: "sync", m: m as Record<string, unknown> });
  }

  sendVoice(frame: Uint8Array) {
    const ch = this.link?.voice;
    if (!ch || ch.readyState !== "open" || ch.bufferedAmount > 64 * 1024) return;
    try {
      ch.send(frame.slice().buffer as ArrayBuffer);
    } catch {
      /* closing */
    }
  }

  setProfile(name: string, avatar: string) {
    this.profile = { name, avatar };
    if (this.state === "connected") this.send({ t: "profile", name, avatar });
  }

  /** Your videos changed (added, removed, allowed again): tell the server what's new. */
  videosChanged() {
    if (this.state !== "connected") return;
    const now = this.own.available();
    for (const v of now) {
      if (this.sentVideos.get(v.id) === sig(v)) continue;
      const { thumb, ...video } = v;
      this.send({ t: "add", video, thumb });
      this.sentVideos.set(v.id, sig(v));
    }
    for (const id of [...this.sentVideos.keys()]) {
      if (now.some((v) => v.id === id)) continue;
      this.send({ t: "remove", id });
      this.sentVideos.delete(id);
    }
  }

  // ------------------------------------------------------------- your videos, for others

  private async serve(n: number, i: number, c: number) {
    const v = this.catalog.find((x) => x.n === n && x.owner === this.you);
    const file = v && this.own.file(v.id);
    if (!v || !file || !Number.isInteger(i) || !Number.isInteger(c)) return;
    const last = Math.min(i + Math.min(c, 64), pieceCount(v.size));
    for (let k = Math.max(0, i); k < last; k++) {
      try {
        const data = new Uint8Array(await file.slice(k * PIECE, (k + 1) * PIECE).arrayBuffer());
        this.bulk?.send(packPiece(n, k, data));
      } catch {
        return; // the file moved or changed: the viewers wait, then the card goes away
      }
    }
  }

  // ------------------------------------------------------------- watching

  /** Size and type of a video, for the service worker's response headers. */
  meta(id: string): { size: number; type: string } | null {
    const mine = this.own.file(id);
    const v = this.catalog.find((x) => x.id === id);
    if (mine) return { size: mine.size, type: v?.type || mine.type || "video/mp4" };
    return v ? { size: v.size, type: v.type } : null;
  }

  /**
   * Seconds of video ready ahead of `pos` in this tab: in memory, or all of it for your
   * own file. A paused player only buffers so much itself, so the "everyone starts
   * together" check counts this too.
   */
  ahead(id: string, pos: number): number {
    if (this.own.file(id)) return Infinity;
    const v = this.catalog.find((x) => x.id === id);
    if (!v || !(v.duration > 0)) return 0;
    const rate = v.size / v.duration;
    const from = Math.min(v.size, Math.max(0, Math.floor(pos * rate)));
    const total = pieceCount(v.size);
    let k = Math.floor(from / PIECE);
    while (k < total && this.store.has(`${id}:${k}`)) k++;
    if (k >= total) return Infinity; // the rest of the video is here
    return Math.max(0, (k * PIECE - from) / rate);
  }

  /** Asks for the next `secs` of video after `pos`, so it's here before the player needs it. */
  prefetch(id: string, pos: number, secs: number) {
    if (this.own.file(id) || this.state !== "connected") return;
    const v = this.catalog.find((x) => x.id === id);
    if (!v || !(v.duration > 0)) return;
    const rate = v.size / v.duration;
    const first = Math.floor(Math.max(0, pos * rate) / PIECE);
    const last = Math.min(pieceCount(v.size) - 1, Math.floor(((pos + secs) * rate) / PIECE), first + 512);
    for (let k = first; k <= last; k++) {
      const key = `${id}:${k}`;
      if (!this.store.has(key) && !this.inflight.has(key)) void this.piece(v, k);
    }
  }

  /** Bytes [start, end) of a video, from your own file or through the server. */
  async read(id: string, start: number, end: number): Promise<Uint8Array> {
    const mine = this.own.file(id);
    if (mine) return new Uint8Array(await mine.slice(start, end).arrayBuffer());
    const v = this.catalog.find((x) => x.id === id);
    if (!v) throw new Error("not in the library");
    end = Math.min(end, v.size);
    if (start >= end) return new Uint8Array(0);
    const first = Math.floor(start / PIECE);
    const last = Math.floor((end - 1) / PIECE);
    // Ask ahead so the next reads are already here.
    for (let k = last + 1; k <= Math.min(last + READ_AHEAD, pieceCount(v.size) - 1); k++) void this.piece(v, k);
    const parts: Promise<Uint8Array | null>[] = [];
    for (let k = first; k <= last; k++) parts.push(this.piece(v, k));
    const got = await Promise.all(parts);
    const out = new Uint8Array(end - start);
    let o = 0;
    for (let j = 0; j < got.length; j++) {
      const p = got[j];
      if (!p) throw new Error("piece missing");
      const base = (first + j) * PIECE;
      const from = Math.max(start, base) - base;
      const to = Math.min(end, base + p.byteLength) - base;
      out.set(p.subarray(from, to), o);
      o += to - from;
    }
    return out;
  }

  private piece(v: CatalogEntry, i: number): Promise<Uint8Array | null> {
    const key = `${v.id}:${i}`;
    const hit = this.store.get(key);
    if (hit) return Promise.resolve(hit);
    return new Promise((done) => {
      const f = this.inflight.get(key);
      if (f) {
        f.waiters.push(done);
        return;
      }
      this.inflight.set(key, { waiters: [done], at: Date.now(), tries: 1, n: v.n, i });
      this.request(v.n, i);
    });
  }

  private request(n: number, i: number) {
    let s = this.want.get(n);
    if (!s) this.want.set(n, (s = new Set()));
    s.add(i);
    if (this.flushQueued) return;
    this.flushQueued = true;
    // Everything asked for in this moment goes out as a few "get" messages.
    queueMicrotask(() => {
      this.flushQueued = false;
      for (const [n, set] of this.want) {
        const idx = [...set].sort((a, b) => a - b);
        let start = idx[0];
        let prev = start;
        const flush = () => {
          for (let s = start; s <= prev; s += 64) this.send({ t: "get", n, i: s, c: Math.min(64, prev - s + 1) });
        };
        for (const k of idx.slice(1)) {
          if (k !== prev + 1) {
            flush();
            start = k;
          }
          prev = k;
        }
        flush();
      }
      this.want.clear();
    });
  }

  private onPiece(buf: ArrayBuffer) {
    const p = unpackPiece(buf);
    if (!p) return;
    const v = this.catalog.find((x) => x.n === p.n);
    if (!v) return;
    const key = `${v.id}:${p.i}`;
    this.store.set(key, p.data);
    const f = this.inflight.get(key);
    this.inflight.delete(key);
    f?.waiters.forEach((w) => w(p.data));
  }

  /** Pieces that didn't come: ask again, and give up after a while. */
  private retryPieces() {
    if (this.state !== "connected") return;
    const now = Date.now();
    for (const [key, f] of this.inflight) {
      if (now - f.at < PIECE_TIMEOUT_MS) continue;
      if (f.tries >= PIECE_TRIES || !this.catalog.some((v) => v.n === f.n)) {
        this.inflight.delete(key);
        f.waiters.forEach((w) => w(null));
        continue;
      }
      f.tries++;
      f.at = now;
      this.request(f.n, f.i);
    }
  }
}

function opened(link: Link, ms: number): Promise<boolean> {
  if (link.ctl.readyState === "open") return Promise.resolve(true);
  return new Promise((done) => {
    const t = window.setTimeout(() => done(false), ms);
    link.ctl.addEventListener("open", () => {
      clearTimeout(t);
      done(true);
    });
    link.pc.addEventListener("connectionstatechange", () => {
      if (link.pc.connectionState === "failed") {
        clearTimeout(t);
        done(false);
      }
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sig = (v: VideoMeta) => `${v.title}|${v.size}|${v.duration}`;
