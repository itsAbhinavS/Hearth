// Sealed messages between a browser and the server through the public relays, used
// only to swap WebRTC offers and answers. Every message goes out on every relay that's
// up and is read once (by its nonce), so one slow or broken relay doesn't matter.
//
// Topics: <base>/s is the server's inbox, <base>/c/<client id> a browser's.

import { MqttLink, LinkState } from "./mqtt";
import { RELAYS, SignalMsg } from "./protocol";
import { Keys, seal, unseal } from "./token";

export class Signal {
  private links: MqttLink[];
  private seen: string[] = [];
  private seenSet = new Set<string>();

  constructor(
    private keys: Keys,
    /** This side's inbox: "s", or "c/<id>". */
    inbox: string,
    private onMsg: (m: SignalMsg) => void,
    private onLinks: (up: number) => void = () => {},
    relays: string[] = RELAYS,
  ) {
    this.links = relays.map((url) => new MqttLink(url, (_t, payload) => this.receive(payload), (s: LinkState) => this.stateChanged(s)));
    for (const l of this.links) l.subscribe(`${keys.topic}/${inbox}`);
  }

  start() {
    for (const l of this.links) l.start();
  }

  stop() {
    for (const l of this.links) l.close();
  }

  /** Relays up right now. */
  get up() {
    return this.links.filter((l) => l.state === "up").length;
  }

  /** Resolves once at least one relay is up, or false after `ms`. */
  ready(ms: number): Promise<boolean> {
    if (this.up) return Promise.resolve(true);
    return new Promise((done) => {
      const t0 = Date.now();
      const check = window.setInterval(() => {
        if (this.up || Date.now() - t0 > ms) {
          clearInterval(check);
          done(this.up > 0);
        }
      }, 100);
    });
  }

  /** Sends to "s" or "c/<id>" on every relay that's up. False if none is. */
  async send(to: string, msg: SignalMsg & { ts?: number }): Promise<boolean> {
    const bytes = await seal(this.keys.key, { ...msg, ts: Date.now(), id: Math.random().toString(36).slice(2) });
    let sent = false;
    for (const l of this.links) sent = l.publish(`${this.keys.topic}/${to}`, bytes) || sent;
    return sent;
  }

  private async receive(payload: Uint8Array) {
    const m = await unseal<SignalMsg & { ts: number; id: string }>(this.keys.key, payload);
    if (!m || typeof m.id !== "string" || typeof m.ts !== "number") return;
    // The same message arrives once per relay; ignore copies and anything ancient.
    if (this.seenSet.has(m.id) || Math.abs(Date.now() - m.ts) > 10 * 60_000) return;
    this.seenSet.add(m.id);
    this.seen.push(m.id);
    if (this.seen.length > 1000) this.seenSet.delete(this.seen.shift()!);
    this.onMsg(m);
  }

  private stateChanged(_s: LinkState) {
    this.onLinks(this.up);
  }
}
