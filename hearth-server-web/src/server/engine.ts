// Hearth Server: what the Windows app does once "Start server" is pressed.
//
// - Waits on the relays for browsers holding the token (shared/signal.ts) and answers
//   each with a direct WebRTC connection. Up to MAX_PEOPLE at a time; someone whose
//   connection drops keeps their seat for a minute while their browser reconnects.
// - Keeps the shared library: every video someone added, which browser has it, its
//   thumbnail. Videos stay on the owner's computer and leave the library when they do.
// - Streams: a viewer asks for pieces; the server sends what it has in memory and asks
//   the owner's browser for the rest, then passes each piece to everyone waiting for it.
//   So five people watching one video cost the owner one upload, not five.
// - Keeps the watch-together clock for every video that's on (sync.ts, as the host that
//   never watches anything itself) and relays voice between everyone.

import { SyncController, Guest } from "../sync";
import { ByteCache } from "../shared/cache";
import { closeLink, gathered, Link, makeLink, Sender } from "../shared/rtc";
import { Signal } from "../shared/signal";
import { parseToken, tokenKeys } from "../shared/token";
import {
  CatalogEntry,
  cleanAvatar,
  cleanMeta,
  cleanText,
  cleanThumb,
  isId,
  MAX_PEOPLE,
  packVoice,
  pieceCount,
  PIECE,
  Person,
  PROTOCOL,
  SignalMsg,
  ToClient,
  ToServer,
  unpackPiece,
  VideoMeta,
} from "../shared/protocol";

/** Pieces kept in memory for everyone watching. */
const CACHE_BYTES = 384 * 1024 * 1024;
/** A dropped connection keeps its seat this long. */
const SEAT_MS = 60_000;
/** No message at all for this long: the connection is treated as dropped. */
const SILENT_MS = 10_000;
/** Ask the owner again if a piece hasn't come in this long. */
const REASK_MS = 8_000;
/** Most videos one person can have in the library. */
const MAX_VIDEOS = 200;

type Peer = {
  id: string;
  secret: string;
  name: string;
  avatar: string;
  slot: number;
  link: Link | null;
  ctl: Sender | null;
  bulk: Sender | null;
  online: boolean;
  awaySince: number;
  lastHeard: number;
  /** Thumbnails this browser already has. */
  thumbs: Set<string>;
};

type Video = VideoMeta & { n: number; owner: string; thumb: string };

export type ServerPhase = "stopped" | "starting" | "live" | "offline";

export type ServerStatus = {
  phase: ServerPhase;
  /** People connected right now (not counting dropped ones keeping their seat). */
  people: number;
  max: number;
  /** Bytes per second, sent and received. */
  up: number;
  down: number;
  /** Bytes since the server started. */
  sent: number;
  received: number;
  /** Public relays reachable for new joins. */
  relays: number;
};

const STOPPED: ServerStatus = { phase: "stopped", people: 0, max: MAX_PEOPLE, up: 0, down: 0, sent: 0, received: 0, relays: 0 };

export class HearthServer {
  status: ServerStatus = STOPPED;
  private signal: Signal | null = null;
  private sync: SyncController | null = null;
  private syncCb: ((m: never) => void) | null = null;
  private peers = new Map<string, Peer>();
  /** Offer nonce → the reply sent, re-sent if the browser asks again (a lost message). */
  private replies = new Map<string, SignalMsg>();
  private answering = new Set<string>();
  private videos = new Map<string, Video>();
  private byN = new Map<number, Video>();
  private nextN = 1;
  private cache = new ByteCache<ArrayBuffer>(CACHE_BYTES);
  /** Piece key "n:i" → who is waiting for it. */
  private waiters = new Map<string, Set<string>>();
  /** Piece key → when the owner was asked. */
  private asked = new Map<string, number>();
  private timers: number[] = [];
  private listeners = new Set<(s: ServerStatus) => void>();
  private sent = 0;
  private received = 0;
  private lastSent = 0;
  private lastReceived = 0;
  private wasLive = false;

  subscribe(fn: (s: ServerStatus) => void) {
    this.listeners.add(fn);
    fn(this.status);
    return () => {
      this.listeners.delete(fn);
    };
  }

  get running() {
    return this.status.phase !== "stopped";
  }

  async start(token: string) {
    if (this.running) return;
    const bytes = parseToken(token);
    if (!bytes) throw new Error("The server token is broken. Make a new one.");
    const keys = await tokenKeys(bytes);
    this.sent = this.received = this.lastSent = this.lastReceived = 0;
    this.wasLive = false;
    this.set({ ...STOPPED, phase: "starting" });
    this.signal = new Signal(keys, "s", (m) => this.onSignal(m), () => this.relaysChanged());
    this.signal.start();
    this.sync = new SyncController(
      "host",
      "Hearth",
      () => this.guests(),
      {
        send: async (msg) => this.syncOut(msg as Record<string, unknown>),
        listen: async (cb) => {
          this.syncCb = cb;
          return () => {
            this.syncCb = null;
          };
        },
      },
      Date.now,
      () => "",
      false,
    );
    this.sync.start();
    this.timers.push(window.setInterval(() => this.tick(), 1000));
  }

  stop() {
    if (!this.running) return;
    for (const p of this.peers.values()) {
      this.sendTo(p, { t: "bye", reason: "The server was stopped." });
      const link = p.link;
      // Give the goodbye a moment to leave before the connection closes.
      window.setTimeout(() => closeLink(link), 300);
    }
    this.timers.forEach(clearInterval);
    this.timers = [];
    this.signal?.stop();
    this.signal = null;
    this.sync?.stop();
    this.sync = null;
    this.peers.clear();
    this.replies.clear();
    this.videos.clear();
    this.byN.clear();
    this.cache.clear();
    this.waiters.clear();
    this.asked.clear();
    this.set(STOPPED);
  }

  // ------------------------------------------------------------- joining

  private async onSignal(m: SignalMsg) {
    if (m.kind !== "offer" || !isId(m.from) || typeof m.sdp !== "string" || typeof m.nonce !== "string" || m.sdp.length > 20000) return;
    const done = this.replies.get(m.nonce);
    if (done) {
      void this.signal?.send(`c/${m.from}`, done);
      return;
    }
    if (this.answering.has(m.nonce)) return;
    const seated = [...this.peers.values()].filter((p) => p.id !== m.from).length;
    if (seated >= MAX_PEOPLE) {
      this.reply(m.from, { kind: "refuse", nonce: m.nonce, reason: "full" });
      return;
    }
    this.answering.add(m.nonce);
    const link = makeLink();
    try {
      await link.pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
      await link.pc.setLocalDescription(await link.pc.createAnswer());
      await gathered(link.pc);
      if (!this.running) throw new Error("stopped");
      this.adopt(m.from, link);
      this.reply(m.from, { kind: "answer", nonce: m.nonce, sdp: link.pc.localDescription!.sdp });
    } catch {
      closeLink(link);
    } finally {
      this.answering.delete(m.nonce);
    }
  }

  private reply(to: string, msg: SignalMsg) {
    this.replies.set((msg as { nonce: string }).nonce, msg);
    if (this.replies.size > 300) this.replies.delete(this.replies.keys().next().value!);
    void this.signal?.send(`c/${to}`, msg);
  }

  /** A new connection from `from`: it counts once it says hello. */
  private adopt(from: string, link: Link) {
    let greeted = false;
    const current = () => {
      const p = this.peers.get(from);
      return p && p.link === link ? p : null;
    };
    link.ctl.onmessage = (e) => {
      if (typeof e.data !== "string" || e.data.length > 400_000) return;
      this.received += e.data.length;
      let msg: ToServer;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (!greeted) {
        if (msg.t === "hello") greeted = this.hello(from, link, msg);
        return;
      }
      const p = current();
      if (p) this.onCtl(p, msg);
    };
    link.bulk.onmessage = (e) => {
      const p = current();
      if (p && e.data instanceof ArrayBuffer) this.onPiece(p, e.data);
    };
    link.voice.onmessage = (e) => {
      const p = current();
      if (p && e.data instanceof ArrayBuffer) this.onVoice(p, e.data);
    };
    const down = () => this.linkDown(link);
    link.ctl.onclose = down;
    link.pc.onconnectionstatechange = () => {
      if (link.pc.connectionState === "failed" || link.pc.connectionState === "closed") down();
    };
    // Never said hello: let it go.
    window.setTimeout(() => {
      if (!greeted) closeLink(link);
    }, 30_000);
  }

  private hello(from: string, link: Link, msg: Extract<ToServer, { t: "hello" }>): boolean {
    const bye = (reason: string) => {
      link.ctl.send(JSON.stringify({ t: "bye", reason } satisfies ToClient));
      window.setTimeout(() => closeLink(link), 300);
      return false;
    };
    if (msg.v !== PROTOCOL) return bye("This page is out of date. Reload it to join.");
    if (typeof msg.secret !== "string" || msg.secret.length < 16 || msg.secret.length > 64) return bye("Couldn't join.");
    let p = this.peers.get(from);
    if (p && p.secret !== msg.secret) return bye("Couldn't join: reload the page and try again.");
    if (!p) {
      if (this.peers.size >= MAX_PEOPLE) return bye(`The server is full (${MAX_PEOPLE} people).`);
      const used = new Set([...this.peers.values()].map((x) => x.slot));
      let slot = 0;
      while (used.has(slot)) slot++;
      p = { id: from, secret: msg.secret, name: "", avatar: "", slot, link: null, ctl: null, bulk: null, online: false, awaySince: 0, lastHeard: 0, thumbs: new Set() };
      this.peers.set(from, p);
    }
    const old = p.link;
    p.link = link;
    p.ctl = new Sender(link.ctl, (n) => (this.sent += n));
    p.bulk = new Sender(link.bulk, (n) => (this.sent += n), 2 << 20);
    if (old && old !== link) closeLink(old);
    p.name = cleanText(msg.name, 32) || "Someone";
    p.avatar = cleanAvatar(msg.avatar);
    p.online = true;
    p.awaySince = 0;
    p.lastHeard = Date.now();
    p.thumbs = new Set();
    // Their videos, as their browser has them now.
    const theirs = new Set<string>();
    for (const v of Array.isArray(msg.videos) ? msg.videos.slice(0, MAX_VIDEOS) : []) {
      const meta = cleanMeta(v);
      if (meta && this.putVideo(p, meta, cleanThumb(v.thumb))) theirs.add(meta.id);
    }
    for (const v of [...this.videos.values()]) if (v.owner === p.id && !theirs.has(v.id)) this.dropVideo(v);
    this.sendTo(p, { t: "welcome", you: p.id, max: MAX_PEOPLE });
    this.everyoneChanged();
    return true;
  }

  private linkDown(link: Link) {
    closeLink(link);
    for (const p of this.peers.values()) {
      if (p.link !== link) continue;
      p.link = null;
      p.ctl = null;
      p.bulk = null;
      p.online = false;
      p.awaySince = Date.now();
      this.everyoneChanged();
    }
  }

  private removePeer(p: Peer) {
    this.peers.delete(p.id);
    closeLink(p.link);
    for (const v of [...this.videos.values()]) if (v.owner === p.id) this.dropVideo(v);
    for (const w of this.waiters.values()) w.delete(p.id);
    this.everyoneChanged();
  }

  // ------------------------------------------------------------- messages

  private onCtl(p: Peer, msg: ToServer) {
    p.lastHeard = Date.now();
    switch (msg.t) {
      case "ping":
        this.sendTo(p, { t: "pong" });
        break;
      case "leave":
        this.removePeer(p);
        break;
      case "profile":
        p.name = cleanText(msg.name, 32) || p.name;
        p.avatar = cleanAvatar(msg.avatar);
        this.everyoneChanged();
        break;
      case "add": {
        const meta = cleanMeta(msg.video);
        if (meta && this.putVideo(p, meta, cleanThumb(msg.thumb))) this.sendCatalog();
        break;
      }
      case "remove": {
        const v = this.videos.get(msg.id);
        if (v && v.owner === p.id) {
          this.dropVideo(v);
          this.sendCatalog();
        }
        break;
      }
      case "get":
        this.onGet(p, msg.n, msg.i, msg.c);
        break;
      case "sync": {
        if (!msg.m || typeof msg.m !== "object") break;
        const m: Record<string, unknown> = { ...msg.m, from: p.id };
        delete m.to;
        this.syncCb?.(m as never);
        // Mic on / off is for everyone else's speaker icons.
        if (m.type === "voice") {
          for (const o of this.peers.values()) if (o !== p) this.sendTo(o, { t: "sync", m: { type: "voice", micOn: !!m.micOn, from: p.id } });
        }
        break;
      }
    }
  }

  private sendTo(p: Peer, msg: ToClient) {
    p.ctl?.send(JSON.stringify(msg));
  }

  private syncOut(msg: Record<string, unknown>) {
    const { to, ...rest } = msg;
    if (typeof to === "string") {
      const p = this.peers.get(to);
      if (p) this.sendTo(p, { t: "sync", m: rest });
      return;
    }
    for (const p of this.peers.values()) this.sendTo(p, { t: "sync", m: rest });
  }

  private guests(): Guest[] {
    return [...this.peers.values()].map((p) => ({ id: p.id, name: p.name, online: p.online, away: !p.online }));
  }

  // ------------------------------------------------------------- library

  private putVideo(p: Peer, meta: VideoMeta, thumb: string): boolean {
    const old = this.videos.get(meta.id);
    if (old && old.owner !== p.id) return false;
    if (!old && [...this.videos.values()].filter((v) => v.owner === p.id).length >= MAX_VIDEOS) return false;
    const v: Video = { ...meta, n: old?.n ?? this.nextN++, owner: p.id, thumb: thumb || old?.thumb || "" };
    if (old && (old.size !== v.size || old.type !== v.type)) this.cache.dropPrefix(`${v.n}:`);
    this.videos.set(v.id, v);
    this.byN.set(v.n, v);
    for (const o of this.peers.values()) o.thumbs.delete(v.id);
    return true;
  }

  private dropVideo(v: Video) {
    this.videos.delete(v.id);
    this.byN.delete(v.n);
    this.cache.dropPrefix(`${v.n}:`);
    for (const k of [...this.waiters.keys()]) if (k.startsWith(`${v.n}:`)) this.waiters.delete(k);
  }

  private catalog(): CatalogEntry[] {
    return [...this.videos.values()].map((v) => {
      const o = this.peers.get(v.owner);
      return { id: v.id, title: v.title, size: v.size, duration: v.duration, type: v.type, n: v.n, owner: v.owner, ownerName: o?.name ?? "", online: !!o?.online };
    });
  }

  private sendCatalog() {
    const videos = this.catalog();
    for (const p of this.peers.values()) {
      if (!p.online) continue;
      this.sendTo(p, { t: "catalog", videos });
      for (const v of this.videos.values()) {
        if (v.thumb && !p.thumbs.has(v.id)) {
          p.thumbs.add(v.id);
          this.sendTo(p, { t: "thumb", id: v.id, data: v.thumb });
        }
      }
    }
  }

  private sendMembers() {
    const members: Person[] = [...this.peers.values()]
      .sort((a, b) => a.slot - b.slot)
      .map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, online: p.online, reconnecting: !p.online, slot: p.slot }));
    for (const p of this.peers.values()) this.sendTo(p, { t: "members", members });
  }

  /** Who's here or what's in the library changed. */
  private everyoneChanged() {
    this.sendMembers();
    this.sendCatalog();
    this.refresh();
  }

  // ------------------------------------------------------------- streaming

  private onGet(p: Peer, n: unknown, i: unknown, c: unknown) {
    const v = typeof n === "number" ? this.byN.get(n) : undefined;
    if (!v || !Number.isInteger(i) || !Number.isInteger(c)) return;
    const first = i as number;
    const total = pieceCount(v.size);
    const count = Math.max(0, Math.min(c as number, 64, total - first));
    if (first < 0) return;
    const now = Date.now();
    const ask: number[] = [];
    for (let k = first; k < first + count; k++) {
      const key = `${v.n}:${k}`;
      const hit = this.cache.get(key);
      if (hit) {
        p.bulk?.send(hit);
        continue;
      }
      let w = this.waiters.get(key);
      if (!w) this.waiters.set(key, (w = new Set()));
      w.add(p.id);
      const t = this.asked.get(key);
      if (!t || now - t > REASK_MS) ask.push(k);
    }
    if (ask.length) this.askOwner(v, ask, now);
  }

  /** Asks the owner's browser for pieces, in runs of neighbours. */
  private askOwner(v: Video, pieces: number[], now: number) {
    const owner = this.peers.get(v.owner);
    if (!owner?.online) return; // back soon, or gone: the viewers ask again
    let start = pieces[0];
    let prev = start;
    const flush = () => this.sendTo(owner, { t: "read", n: v.n, i: start, c: prev - start + 1 });
    for (const k of pieces.slice(1)) {
      if (k !== prev + 1) {
        flush();
        start = k;
      }
      prev = k;
    }
    flush();
    for (const k of pieces) this.asked.set(`${v.n}:${k}`, now);
  }

  private onPiece(p: Peer, buf: ArrayBuffer) {
    this.received += buf.byteLength;
    const piece = unpackPiece(buf);
    if (!piece) return;
    const v = this.byN.get(piece.n);
    // Only the owner can supply a video's pieces, and only whole ones.
    if (!v || v.owner !== p.id || piece.i >= pieceCount(v.size)) return;
    if (piece.data.byteLength !== Math.min(PIECE, v.size - piece.i * PIECE)) return;
    const key = `${v.n}:${piece.i}`;
    this.cache.set(key, buf);
    this.asked.delete(key);
    const w = this.waiters.get(key);
    this.waiters.delete(key);
    if (w) for (const id of w) this.peers.get(id)?.bulk?.send(buf);
  }

  private onVoice(p: Peer, buf: ArrayBuffer) {
    this.received += buf.byteLength;
    if (!p.online || buf.byteLength < 3 || buf.byteLength > 1500) return;
    const out = packVoice(p.id, new Uint8Array(buf));
    for (const o of this.peers.values()) {
      if (o === p || !o.online || !o.link) continue;
      const ch = o.link.voice;
      if (ch.readyState !== "open" || ch.bufferedAmount > 64 * 1024) continue;
      try {
        ch.send(out);
        this.sent += out.byteLength;
      } catch {
        /* closing */
      }
    }
  }

  // ------------------------------------------------------------- upkeep

  private tick() {
    const now = Date.now();
    for (const p of [...this.peers.values()]) {
      if (p.online && now - p.lastHeard > SILENT_MS && p.link) this.linkDown(p.link);
      else if (!p.online && now - p.awaySince > SEAT_MS) this.removePeer(p);
    }
    for (const [k, t] of this.asked) if (now - t > 30_000) this.asked.delete(k);
    for (const [k, w] of this.waiters) if (!w.size || !this.asked.has(k)) this.waiters.delete(k);
    this.refresh(true);
  }

  private relaysChanged() {
    this.refresh();
  }

  /** Updates the status; `second` (once a second, from tick) also measures the speeds. */
  private refresh(second = false) {
    if (!this.running) return;
    const relays = this.signal?.up ?? 0;
    if (relays) this.wasLive = true;
    const phase: ServerPhase = relays ? "live" : this.wasLive ? "offline" : "starting";
    let { up, down } = this.status;
    if (second) {
      // Smoothed a little so the numbers don't jump about every second.
      up = Math.round(up * 0.5 + (this.sent - this.lastSent) * 0.5);
      down = Math.round(down * 0.5 + (this.received - this.lastReceived) * 0.5);
      this.lastSent = this.sent;
      this.lastReceived = this.received;
    }
    this.set({
      phase,
      people: [...this.peers.values()].filter((p) => p.online).length,
      max: MAX_PEOPLE,
      up,
      down,
      sent: this.sent,
      received: this.received,
      relays,
    });
  }

  private set(s: ServerStatus) {
    this.status = s;
    this.listeners.forEach((fn) => fn(s));
  }
}
