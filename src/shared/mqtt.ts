// The smallest MQTT 3.1.1 client that does the job, over a WebSocket: connect,
// subscribe, publish (QoS 0), keep alive, reconnect. Used only for the first hello
// between a browser and the server (signal.ts); nothing else goes through the relays.

type Handler = (topic: string, payload: Uint8Array) => void;

export type LinkState = "connecting" | "up" | "down";

const KEEPALIVE_S = 30;

function utf8(s: string) {
  return new TextEncoder().encode(s);
}

/** MQTT's variable-length "remaining length". */
export function encodeLength(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 128;
    out.push(b);
  } while (n > 0);
  return out;
}

function packet(type: number, body: Uint8Array): Uint8Array {
  const len = encodeLength(body.length);
  const out = new Uint8Array(1 + len.length + body.length);
  out[0] = type;
  out.set(len, 1);
  out.set(body, 1 + len.length);
  return out;
}

function str(s: string): Uint8Array {
  const b = utf8(s);
  const out = new Uint8Array(2 + b.length);
  out[0] = b.length >> 8;
  out[1] = b.length & 255;
  out.set(b, 2);
  return out;
}

function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
  const arrs = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

export function connectPacket(clientId: string): Uint8Array {
  // Protocol "MQTT", level 4, clean session, keep alive.
  return packet(0x10, concat(str("MQTT"), [4, 0x02, KEEPALIVE_S >> 8, KEEPALIVE_S & 255], str(clientId)));
}

export function subscribePacket(id: number, topic: string): Uint8Array {
  return packet(0x82, concat([id >> 8, id & 255], str(topic), [0]));
}

export function publishPacket(topic: string, payload: Uint8Array): Uint8Array {
  return packet(0x30, concat(str(topic), payload));
}

/**
 * Splits a byte stream into MQTT packets. A WebSocket message can hold several packets,
 * or part of one, so leftovers wait for the next message.
 */
export class PacketReader {
  private buf: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): { type: number; body: Uint8Array }[] {
    this.buf = this.buf.length ? concat(this.buf, chunk) : chunk;
    const out: { type: number; body: Uint8Array }[] = [];
    for (;;) {
      if (this.buf.length < 2) break;
      let len = 0;
      let mul = 1;
      let i = 1;
      for (;;) {
        if (i >= this.buf.length) return out; // length not all here yet
        const b = this.buf[i++];
        len += (b & 127) * mul;
        mul *= 128;
        if (!(b & 128)) break;
        if (i > 4) throw new Error("bad MQTT length");
      }
      if (this.buf.length < i + len) break;
      out.push({ type: this.buf[0], body: this.buf.slice(i, i + len) });
      this.buf = this.buf.slice(i + len);
    }
    return out;
  }
}

/** A PUBLISH packet's topic and payload. */
export function readPublish(type: number, body: Uint8Array): { topic: string; payload: Uint8Array } | null {
  if (type >> 4 !== 3 || body.length < 2) return null;
  const tl = (body[0] << 8) | body[1];
  if (body.length < 2 + tl) return null;
  const qos = (type >> 1) & 3;
  const start = 2 + tl + (qos > 0 ? 2 : 0);
  return { topic: new TextDecoder().decode(body.subarray(2, 2 + tl)), payload: body.subarray(start) };
}

/** One relay connection that keeps itself up. */
export class MqttLink {
  state: LinkState = "connecting";
  private ws: WebSocket | null = null;
  private topics = new Set<string>();
  private packetId = 1;
  private pinger = 0;
  private retry = 0;
  private wait = 1000;
  private closed = false;

  constructor(
    readonly url: string,
    private onMessage: Handler,
    private onState: (s: LinkState) => void = () => {},
  ) {}

  start() {
    this.closed = false;
    this.open();
  }

  close() {
    this.closed = true;
    clearInterval(this.pinger);
    clearTimeout(this.retry);
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.send(new Uint8Array([0xe0, 0]));
        this.ws.close();
      } catch {
        /* already gone */
      }
    }
    this.ws = null;
  }

  subscribe(topic: string) {
    this.topics.add(topic);
    if (this.state === "up") this.sendRaw(subscribePacket(this.nextId(), topic));
  }

  /** False when this relay is down right now. */
  publish(topic: string, payload: Uint8Array): boolean {
    if (this.state !== "up") return false;
    return this.sendRaw(publishPacket(topic, payload));
  }

  private nextId() {
    this.packetId = (this.packetId % 65535) + 1;
    return this.packetId;
  }

  private sendRaw(bytes: Uint8Array) {
    try {
      this.ws?.send(bytes);
      return true;
    } catch {
      return false;
    }
  }

  private setState(s: LinkState) {
    if (this.state === s) return;
    this.state = s;
    this.onState(s);
  }

  private open() {
    if (this.closed) return;
    this.setState("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, ["mqtt"]);
    } catch {
      this.later();
      return;
    }
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    const reader = new PacketReader();
    // A relay that accepts the socket but never answers counts as down.
    const giveUp = window.setTimeout(() => ws.close(), 10000);
    ws.onopen = () => ws.send(connectPacket("hearth" + Math.random().toString(36).slice(2, 12)));
    ws.onmessage = (e) => {
      let packets;
      try {
        packets = reader.push(new Uint8Array(e.data as ArrayBuffer));
      } catch {
        ws.close();
        return;
      }
      for (const p of packets) {
        const kind = p.type >> 4;
        if (kind === 2) {
          clearTimeout(giveUp);
          if (p.body[1] !== 0) {
            ws.close(); // refused
            return;
          }
          this.wait = 1000;
          this.setState("up");
          for (const t of this.topics) this.sendRaw(subscribePacket(this.nextId(), t));
          clearInterval(this.pinger);
          this.pinger = window.setInterval(() => this.sendRaw(new Uint8Array([0xc0, 0])), (KEEPALIVE_S - 10) * 1000);
        } else if (kind === 3) {
          const m = readPublish(p.type, p.body);
          if (m) this.onMessage(m.topic, m.payload);
        }
      }
    };
    ws.onclose = () => {
      clearTimeout(giveUp);
      clearInterval(this.pinger);
      if (this.ws !== ws) return;
      this.ws = null;
      this.setState("down");
      this.later();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private later() {
    if (this.closed) return;
    clearTimeout(this.retry);
    this.retry = window.setTimeout(() => this.open(), this.wait);
    this.wait = Math.min(this.wait * 2, 30000);
  }
}
