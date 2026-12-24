// WebRTC set-up shared by the server and the browser.

import { ICE_SERVERS } from "./protocol";

export type Link = {
  pc: RTCPeerConnection;
  ctl: RTCDataChannel;
  bulk: RTCDataChannel;
  voice: RTCDataChannel;
};

/** A connection with Hearth's three channels, agreed in advance so neither side waits. */
export function makeLink(): Link {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const ctl = pc.createDataChannel("ctl", { negotiated: true, id: 0, ordered: true });
  const bulk = pc.createDataChannel("bulk", { negotiated: true, id: 1, ordered: true });
  const voice = pc.createDataChannel("voice", { negotiated: true, id: 2, ordered: false, maxRetransmits: 0 });
  for (const c of [ctl, bulk, voice]) c.binaryType = "arraybuffer";
  return { pc, ctl, bulk, voice };
}

/**
 * Waits until the connection knows its addresses (or `ms` passes), so the offer or answer
 * goes out once with all of them instead of in a stream of small relay messages.
 */
export function gathered(pc: RTCPeerConnection, ms = 2500): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((done) => {
    const t = window.setTimeout(finish, ms);
    function finish() {
      clearTimeout(t);
      pc.removeEventListener("icegatheringstatechange", check);
      done();
    }
    function check() {
      if (pc.iceGatheringState === "complete") finish();
    }
    pc.addEventListener("icegatheringstatechange", check);
  });
}

export function closeLink(l: Link | null | undefined) {
  if (!l) return;
  for (const c of [l.ctl, l.bulk, l.voice]) {
    try {
      c.close();
    } catch {
      /* gone */
    }
  }
  try {
    l.pc.close();
  } catch {
    /* gone */
  }
}

/**
 * Sends on a data channel without overfilling it: Chromium closes a channel whose send
 * buffer passes 16 MB, so anything beyond `high` waits here until it drains.
 */
export class Sender {
  private q: (ArrayBuffer | string)[] = [];
  private queued = 0;

  constructor(
    readonly ch: RTCDataChannel,
    private onSent: (bytes: number) => void = () => {},
    private high = 1 << 20,
  ) {
    ch.bufferedAmountLowThreshold = high / 4;
    ch.addEventListener("bufferedamountlow", () => this.flush());
  }

  /** Bytes waiting here (not yet handed to the channel). */
  get backlog() {
    return this.queued;
  }

  send(data: ArrayBuffer | string) {
    if (this.ch.readyState !== "open") return;
    this.q.push(data);
    this.queued += typeof data === "string" ? data.length : data.byteLength;
    this.flush();
  }

  clear() {
    this.q = [];
    this.queued = 0;
  }

  private flush() {
    while (this.q.length && this.ch.readyState === "open" && this.ch.bufferedAmount < this.high) {
      const d = this.q.shift()!;
      const n = typeof d === "string" ? d.length : d.byteLength;
      this.queued -= n;
      try {
        if (typeof d === "string") this.ch.send(d);
        else this.ch.send(d);
        this.onSent(n);
      } catch {
        this.clear();
        return;
      }
    }
  }
}
