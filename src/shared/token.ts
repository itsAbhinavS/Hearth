// The token people copy from Hearth Server and paste into Hearth web.
//
// "hearth-" + 20 random bytes in lowercase base32 (32 letters and digits). Anyone with it
// can join, so it stays the same between starts until the server owner makes a new one.
// From it both sides derive the same relay topic and AES-256-GCM key; the relays only
// ever see sealed bytes on a topic that says nothing about the token.

const PREFIX = "hearth-";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BYTES = 20;

export function newToken(): string {
  return encode(crypto.getRandomValues(new Uint8Array(BYTES)));
}

function encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return PREFIX + out;
}

/** The token's bytes, or null if it isn't a Hearth token (spaces and case don't matter). */
export function parseToken(text: string): Uint8Array | null {
  const t = text.replace(/\s+/g, "").toLowerCase();
  if (!t.startsWith(PREFIX)) return null;
  const body = t.slice(PREFIX.length);
  if (body.length !== Math.ceil((BYTES * 8) / 5)) return null;
  const out = new Uint8Array(BYTES);
  let bits = 0;
  let value = 0;
  let k = 0;
  for (const ch of body) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return null;
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      if (k < BYTES) out[k++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return k === BYTES ? out : null;
}

/** A token pasted with anything around it ("Join with hearth-… please") still works. */
export function findToken(text: string): string | null {
  const m = text.toLowerCase().match(/hearth-[a-z2-7\s]{32,48}/);
  if (!m) return null;
  const t = m[0].replace(/\s+/g, "").slice(0, PREFIX.length + 32);
  return parseToken(t) ? t : null;
}

async function sha256(...parts: (Uint8Array | string)[]): Promise<Uint8Array> {
  const chunks = parts.map((p) => (typeof p === "string" ? new TextEncoder().encode(p) : p));
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", all));
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export type Keys = { topic: string; key: CryptoKey };

export async function tokenKeys(bytes: Uint8Array): Promise<Keys> {
  const topic = "hearth/v1/" + hex(await sha256("hearth topic", bytes)).slice(0, 32);
  const raw = await sha256("hearth key", bytes);
  const key = await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { topic, key };
}

/** JSON → [12-byte IV][AES-GCM ciphertext]. */
export async function seal(key: CryptoKey, value: unknown): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

/** The value, or null for anything not sealed with this key. */
export async function unseal<T = unknown>(key: CryptoKey, bytes: Uint8Array): Promise<T | null> {
  if (bytes.length < 12 + 16) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  } catch {
    return null;
  }
}
