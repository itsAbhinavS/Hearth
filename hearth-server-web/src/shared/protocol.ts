// What Hearth Server (the Windows app) and Hearth web (the browser) say to each other.
//
// Finding each other: the token holds a random secret. Both sides derive a relay topic
// and an AES key from it (token.ts) and swap WebRTC offers / answers through free
// public MQTT relays (signal.ts), sealed so the relays can't read or fake them.
//
// After that everything is one WebRTC connection per browser, straight to the server,
// with three data channels set up the same way on both ends (rtc.ts):
// - ctl:   JSON messages (ToServer / ToClient below), reliable and in order.
// - bulk:  video pieces, binary (packPiece), reliable and in order.
// - voice: Opus frames, unreliable: a late frame is worth nothing in live voice.
//
// Videos are never uploaded. The person who adds one keeps it on their computer; the
// server asks their browser for the pieces someone is watching, keeps recent pieces in
// memory and passes them on, so everyone streams it like a web video.

export const PROTOCOL = 1;

/** One piece of a video: what the server asks an owner for and keeps in its cache. */
export const PIECE = 64 * 1024;
/** Most people one server takes. */
export const MAX_PEOPLE = 6;

/** Where Hearth web lives (the server app links to it). */
export const WEB_URL = "https://itsabhinavs.github.io/Hearth/";

/** Public STUN servers: they tell each side its own address as the internet sees it. */
export const ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  { urls: "stun:stun.cloudflare.com:3478" },
];

/** Public MQTT relays for the first hello. Several, so one being down doesn't matter. */
export const RELAYS = ["wss://broker.hivemq.com:8884/mqtt", "wss://broker.emqx.io:8084/mqtt", "wss://test.mosquitto.org:8081/mqtt"];

export type VideoMeta = {
  /** Made up by the owner's browser when the video is added; stays the same after reloads. */
  id: string;
  title: string;
  size: number;
  duration: number;
  /** MIME type for the player. */
  type: string;
};

/** A video in the shared library. */
export type CatalogEntry = VideoMeta & {
  /** The server's short number for it, used in binary piece headers. */
  n: number;
  /** Who has it (their client id) and their name. */
  owner: string;
  ownerName: string;
  /** False while the owner's connection is down. */
  online: boolean;
};

/** Someone connected to the server. */
export type Person = {
  id: string;
  name: string;
  avatar: string;
  online: boolean;
  reconnecting: boolean;
  /** 0-5, for their colour. */
  slot: number;
};

/** Browser → server, on ctl. */
export type ToServer =
  | { t: "hello"; v: number; name: string; avatar: string; secret: string; videos: (VideoMeta & { thumb: string })[] }
  | { t: "profile"; name: string; avatar: string }
  | { t: "add"; video: VideoMeta; thumb: string }
  | { t: "remove"; id: string }
  /** Send me pieces i .. i+c-1 of video n. */
  | { t: "get"; n: number; i: number; c: number }
  | { t: "sync"; m: Record<string, unknown> }
  | { t: "ping" }
  /** Pressed Leave: free the seat now rather than holding it for a reconnect. */
  | { t: "leave" };

/** Server → browser, on ctl. */
export type ToClient =
  | { t: "welcome"; you: string; max: number }
  | { t: "members"; members: Person[] }
  | { t: "catalog"; videos: CatalogEntry[] }
  | { t: "thumb"; id: string; data: string }
  /** To an owner: send pieces i .. i+c-1 of your video n. */
  | { t: "read"; n: number; i: number; c: number }
  | { t: "sync"; m: Record<string, unknown> }
  | { t: "pong" }
  | { t: "bye"; reason: string };

/** Sealed messages on the relay. */
export type SignalMsg =
  | { kind: "offer"; from: string; nonce: string; sdp: string }
  | { kind: "answer"; nonce: string; sdp: string }
  | { kind: "refuse"; nonce: string; reason: string };

// ---------------------------------------------------------------- binary pieces

const HEADER = 12;

/** [1][0][0][0][n: u32][i: u32][bytes]: piece i of video n. */
export function packPiece(n: number, i: number, data: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(HEADER + data.byteLength);
  const dv = new DataView(out.buffer);
  out[0] = 1;
  dv.setUint32(4, n);
  dv.setUint32(8, i);
  out.set(data, HEADER);
  return out.buffer;
}

export function unpackPiece(buf: ArrayBuffer): { n: number; i: number; data: Uint8Array } | null {
  if (buf.byteLength < HEADER) return null;
  const dv = new DataView(buf);
  if (dv.getUint8(0) !== 1) return null;
  return { n: dv.getUint32(4), i: dv.getUint32(8), data: new Uint8Array(buf, HEADER) };
}

export function pieceCount(size: number) {
  return Math.ceil(size / PIECE);
}

// ---------------------------------------------------------------- voice

/** Server → browser: [id length][id][the speaker's frame]. */
export function packVoice(from: string, frame: Uint8Array): ArrayBuffer {
  const id = new TextEncoder().encode(from);
  const out = new Uint8Array(1 + id.length + frame.byteLength);
  out[0] = id.length;
  out.set(id, 1);
  out.set(frame, 1 + id.length);
  return out.buffer;
}

export function unpackVoice(buf: ArrayBuffer): { from: string; frame: Uint8Array } | null {
  const b = new Uint8Array(buf);
  if (b.length < 1 || b.length < 1 + b[0] + 3) return null;
  return { from: new TextDecoder().decode(b.subarray(1, 1 + b[0])), frame: b.subarray(1 + b[0]) };
}

// ---------------------------------------------------------------- checks

const AVATAR = /^(bears|cats|dogs|jonna-kids|sprouts):[A-Za-z0-9_-]{1,24}$/;

/** One line, at most `max` characters, no control characters. */
export function cleanText(s: unknown, max: number): string {
  return String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function cleanAvatar(a: unknown): string {
  return typeof a === "string" && AVATAR.test(a) ? a : "";
}

const ID = /^[a-z0-9]{8,32}$/;
export const isId = (s: unknown): s is string => typeof s === "string" && ID.test(s);

export function randomId(bytes = 8): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** A video description from the other side, or null if anything about it is off. */
export function cleanMeta(v: unknown): VideoMeta | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const size = Number(o.size);
  const duration = Number(o.duration);
  if (!isId(o.id) || !Number.isSafeInteger(size) || size <= 0 || !(duration >= 0) || !isFinite(duration)) return null;
  const type = typeof o.type === "string" && /^(video|audio)\/[a-z0-9.+-]{1,40}$/i.test(o.type) ? o.type : "video/mp4";
  return { id: o.id, title: cleanText(o.title, 120) || "Video", size, duration, type };
}

/** Thumbnails are small JPEG data URLs; anything else is dropped. */
export function cleanThumb(t: unknown): string {
  return typeof t === "string" && t.length < 200_000 && t.startsWith("data:image/jpeg;base64,") ? t : "";
}
