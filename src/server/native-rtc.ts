// RTCPeerConnection for the server page where the webview has none (Linux's
// WebKitGTK). The connections live in Rust (src-tauri/src/rtc.rs, webrtc-rs); this
// is the part of the browser API the server uses (src/shared/rtc.ts, engine.ts):
// answering an offer, the three pre-agreed channels, connection state, send buffers.

import { Channel, invoke } from "@tauri-apps/api/core";

type Ev = { t: string; peer: number; ch: number; [k: string]: unknown };

const peers = new Map<number, NativePeerConnection>();
let nextPeer = 1;
const text = new TextDecoder();

/**
 * The ordered channel everything about one connection comes back on. One per
 * connection: Tauri numbers each channel's messages from 0 and holds back anything
 * out of turn, so two connections can't share one.
 */
function inbox(pc: NativePeerConnection) {
  const c = new Channel<ArrayBuffer | Ev>();
  const take = (m: ArrayBuffer | Ev | number[]) => {
    if (m instanceof ArrayBuffer || ArrayBuffer.isView(m)) {
      const buf = m instanceof ArrayBuffer ? m : (m as unknown as Uint8Array).slice().buffer;
      const v = new DataView(buf);
      const ch = pc.channels.get(v.getUint16(5, true));
      if (!ch) return;
      const body = buf.slice(7);
      ch.deliver(v.getUint8(0) === 0 ? text.decode(body) : body);
    } else if (Array.isArray(m)) {
      // Raw bytes can arrive as a number array.
      take(new Uint8Array(m).buffer);
    } else {
      pc.event(m);
    }
  };
  c.onmessage = take;
  return c;
}

class NativeDataChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";
  binaryType: BinaryType = "arraybuffer";
  onmessage: ((e: MessageEvent) => void) | null = null;
  onopen: ((e: Event) => void) | null = null;
  onclose: ((e: Event) => void) | null = null;
  onbufferedamountlow: ((e: Event) => void) | null = null;
  private threshold = 0;
  /** What Rust last said was waiting, and up to which of our messages. */
  private reported = 0;
  private reportedSeq = 0;
  /** Messages sent since, by number. */
  private unreported: [number, number][] = [];
  private seq = 0;
  readonly ready: Promise<unknown>;

  constructor(
    private pc: NativePeerConnection,
    readonly label: string,
    readonly id: number,
    readonly ordered: boolean,
    readonly maxRetransmits: number | null,
  ) {
    super();
    this.ready = pc.ready.then(() =>
      invoke("rtc_channel", { peer: pc.id, ch: id, label, ordered, maxRetransmits }),
    );
  }

  get bufferedAmount() {
    let n = this.reported;
    for (const [, size] of this.unreported) n += size;
    return n;
  }

  get bufferedAmountLowThreshold() {
    return this.threshold;
  }
  set bufferedAmountLowThreshold(v: number) {
    this.threshold = v;
  }

  send(data: string | ArrayBuffer | ArrayBufferView) {
    if (this.readyState !== "open") throw new DOMException("not open", "InvalidStateError");
    const text = typeof data === "string";
    const body = text
      ? new TextEncoder().encode(data as string)
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array((data as ArrayBufferView).buffer, (data as ArrayBufferView).byteOffset, (data as ArrayBufferView).byteLength);
    const seq = ++this.seq;
    this.unreported.push([seq, body.byteLength]);
    void this.ready.then(() =>
      invoke("rtc_send", body, {
        headers: { "x-peer": String(this.pc.id), "x-ch": String(this.id), "x-seq": String(seq), "x-text": text ? "1" : "0" },
      }).catch(() => {}),
    );
  }

  close() {
    if (this.readyState === "closed" || this.readyState === "closing") return;
    this.readyState = "closing";
    void this.ready.then(() => invoke("rtc_close_channel", { peer: this.pc.id, ch: this.id })).catch(() => this.closed());
  }

  deliver(data: string | ArrayBuffer) {
    if (this.readyState === "connecting") this.opened();
    const e = new MessageEvent("message", { data });
    this.onmessage?.(e);
    this.dispatchEvent(e);
  }

  opened() {
    if (this.readyState !== "connecting") return;
    this.readyState = "open";
    const e = new Event("open");
    this.onopen?.(e);
    this.dispatchEvent(e);
  }

  closed() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.unreported = [];
    this.reported = 0;
    const e = new Event("close");
    this.onclose?.(e);
    this.dispatchEvent(e);
  }

  buffered(done: number, amount: number) {
    const before = this.bufferedAmount;
    this.reported = amount;
    this.reportedSeq = done;
    this.unreported = this.unreported.filter(([s]) => s > this.reportedSeq);
    if (before > this.threshold && this.bufferedAmount <= this.threshold) {
      const e = new Event("bufferedamountlow");
      this.onbufferedamountlow?.(e);
      this.dispatchEvent(e);
    }
  }
}

class NativePeerConnection extends EventTarget {
  readonly id = nextPeer++;
  readonly channels = new Map<number, NativeDataChannel>();
  readonly ready: Promise<unknown>;
  connectionState: RTCPeerConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "new";
  onconnectionstatechange: ((e: Event) => void) | null = null;
  onicegatheringstatechange: ((e: Event) => void) | null = null;
  private local: RTCSessionDescriptionInit | null = null;
  private offer = "";

  constructor(config?: RTCConfiguration) {
    super();
    peers.set(this.id, this);
    const ice = (config?.iceServers ?? []).flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
    this.ready = invoke("rtc_open", { peer: this.id, ice, out: inbox(this) });
  }

  get localDescription() {
    return this.local;
  }

  createDataChannel(label: string, init: RTCDataChannelInit = {}) {
    if (!init.negotiated || init.id == null) throw new Error("only pre-agreed channels are supported here");
    const c = new NativeDataChannel(this, label, init.id, init.ordered ?? true, init.maxRetransmits ?? null);
    this.channels.set(init.id, c);
    return c as unknown as RTCDataChannel;
  }

  async setRemoteDescription(d: RTCSessionDescriptionInit) {
    if (d.type !== "offer" || !d.sdp) throw new Error("only offers are supported here");
    this.offer = d.sdp;
  }

  /** Rust answers in one go: sets the offer, makes the answer and sets it. */
  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    await this.ready;
    await Promise.all([...this.channels.values()].map((c) => c.ready));
    const sdp = await invoke<string>("rtc_answer", { peer: this.id, offer: this.offer });
    return { type: "answer", sdp };
  }

  async setLocalDescription(d?: RTCSessionDescriptionInit) {
    if (d && !this.local) this.local = d;
    if (this.iceGatheringState === "new") this.gathering("gathering");
  }

  close() {
    if (this.connectionState === "closed") return;
    void this.ready.then(() => invoke("rtc_close", { peer: this.id })).catch(() => {});
    this.state("closed");
  }

  event(m: Ev) {
    if (m.ch !== 0xffff) {
      const c = this.channels.get(m.ch);
      if (!c) return;
      if (m.t === "open") c.opened();
      else if (m.t === "close") c.closed();
      else if (m.t === "buffered") c.buffered(m.done as number, m.amount as number);
      return;
    }
    if (m.t === "sdp") {
      if (typeof m.sdp === "string" && m.sdp) this.local = { type: "answer", sdp: m.sdp };
      if (m.complete) this.gathering("complete");
    } else if (m.t === "state") {
      this.state(m.state as RTCPeerConnectionState);
    }
  }

  private gathering(s: RTCIceGatheringState) {
    if (this.iceGatheringState === s) return;
    this.iceGatheringState = s;
    const e = new Event("icegatheringstatechange");
    this.onicegatheringstatechange?.(e);
    this.dispatchEvent(e);
  }

  private state(s: RTCPeerConnectionState) {
    if (this.connectionState === s || this.connectionState === "closed") return;
    this.connectionState = s;
    const e = new Event("connectionstatechange");
    this.onconnectionstatechange?.(e);
    this.dispatchEvent(e);
    if (s === "closed" || s === "failed") {
      for (const c of this.channels.values()) c.closed();
      if (s === "closed") peers.delete(this.id);
    }
  }
}

/** Puts this RTCPeerConnection in place of the webview's (missing) one. */
export function useNativeRtc() {
  (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = NativePeerConnection;
}
