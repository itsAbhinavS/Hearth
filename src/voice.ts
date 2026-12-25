// Voice chat.
//
// Mic → Chromium's echo cancellation / noise suppression / auto gain (same as a
// Meet call, and it also cancels the video sound this app is playing) → Opus at
// 32 kbps in 20 ms frames (WebCodecs) → the voice data channel to Hearth Server, which
// passes it to everyone else.
//
// Everyone else → the server (which says who's talking) → one Opus decoder and one small
// jitter buffer (AudioWorklet) per person → their own volume → speakers. Web Audio
// mixes the voices.
// Wire format of a frame: [seq: u16 big endian][opus packet].
//
// Voice must never go quiet without anyone noticing, so both ends heal themselves:
// - Sending: Opus sends a frame every 20 ms even in silence. If none has gone out for
//   a while (the mic was unplugged or switched, Windows reopened it, the encoder
//   failed), the capture is started again from scratch while the mic stays on.
// - Receiving: someone who rejoins starts counting frames from 0 again. A frame far
//   behind the last one means a new stream, not a late frame, so it's played (and
//   their decoder starts fresh) instead of being dropped.

import { api, on } from "./api";

declare const MediaStreamTrackProcessor: {
  new (init: { track: MediaStreamTrack }): { readable: ReadableStream<AudioData> };
};

const SAMPLE_RATE = 48000;

// Plays decoded audio with ~60 ms of buffering; drops old audio if it piles up so
// the delay never creeps up during a long video.
const WORKLET = `
class HearthVoiceOut extends AudioWorkletProcessor {
  constructor() {
    super();
    this.q = []; this.off = 0; this.buffered = 0; this.started = false;
    this.port.onmessage = (e) => {
      const f = e.data;
      this.q.push(f); this.buffered += f.length;
      while (this.buffered > 14400 && this.q.length > 1) {   // > 300 ms queued
        const d = this.q.shift(); this.buffered -= d.length - this.off; this.off = 0;
      }
    };
  }
  process(_in, outputs) {
    const out = outputs[0][0];
    if (!this.started) {
      if (this.buffered < 2880) { out.fill(0); return true; }  // wait for 60 ms
      this.started = true;
    }
    let i = 0;
    while (i < out.length && this.q.length) {
      const f = this.q[0];
      const n = Math.min(out.length - i, f.length - this.off);
      out.set(f.subarray(this.off, this.off + n), i);
      i += n; this.off += n; this.buffered -= n;
      if (this.off >= f.length) { this.q.shift(); this.off = 0; }
    }
    if (i < out.length) { out.fill(0, i); this.started = false; }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    return true;
  }
}
registerProcessor("hearth-voice-out", HearthVoiceOut);
`;

/** Someone else in the room, as far as voice goes. */
export type PeerVoice = { micOn: boolean; level: number; volume: number };

export type VoiceState = {
  micOn: boolean;
  starting: boolean;
  myLevel: number;
  /** Everyone else, by device id. */
  peers: Record<string, PeerVoice>;
  error: string | null;
};

/** One person's playback chain. */
type Speaker = {
  decoder: AudioDecoder | null;
  node: AudioWorkletNode;
  gain: GainNode;
  lastSeq: number;
  /** When their last frame was taken (ms). */
  lastFrame: number;
  /** When their last sound came out of the decoder (ms). */
  lastHeard: number;
};

/** A frame this far behind the last one is a restarted stream, not a late frame. */
const RESTART_GAP = 50; // 1 s of frames
/** No frame sent for this long while the mic is on: start the capture again. */
const CAPTURE_STALL_MS = 1500;

const QUIET: PeerVoice = { micOn: false, level: 0, volume: 1 };

function rms(samples: Float32Array) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

export class VoiceController {
  state: VoiceState = { micOn: false, starting: false, myLevel: 0, peers: {}, error: null };
  private listeners = new Set<(s: VoiceState) => void>();
  private subs: Promise<() => void>[] = [];
  private timers: number[] = [];
  private resume = () => {
    if (this.ctx?.state === "suspended") this.ctx.resume();
  };

  // capture
  private stream: MediaStream | null = null;
  private encoder: AudioEncoder | null = null;
  /** The input format the encoder was set up for; a different one needs a new encoder. */
  private encoderFormat = "";
  private seq = 0;
  /** When the last encoded frame went out (ms). */
  private lastSent = 0;
  private restarting = false;
  private restarts: number[] = [];

  // playback
  private ctx: AudioContext | null = null;
  private workletLoaded = false;
  private speakers = new Map<string, Speaker>();

  start() {
    this.subs.push(on<{ from: string; frame: Uint8Array }>("voice", (v) => this.receive(v.from, v.frame)));
    this.subs.push(
      on<{ type?: string; micOn?: boolean; from?: string }>("sync", (m) => {
        if (m?.type === "voice" && m.from) this.setPeer(m.from, { micOn: !!m.micOn });
      }),
    );
    // Audio may only start after a click; resume on the next one if it was blocked.
    document.addEventListener("pointerdown", this.resume);
    // Re-announce mic state now and then, so someone who (re)joins knows it.
    this.announce();
    this.timers.push(window.setInterval(() => this.announce(), 4000));
    // The mic is on but nothing has gone out for a while: start the capture again.
    this.timers.push(
      window.setInterval(() => {
        if (this.state.micOn && !this.restarting && Date.now() - this.lastSent > CAPTURE_STALL_MS) this.restartCapture();
      }, 500),
    );
    // Let the speaking glow fade out when nothing arrives.
    this.timers.push(
      window.setInterval(() => {
        const now = Date.now();
        for (const [id, sp] of this.speakers) {
          if ((this.state.peers[id]?.level ?? 0) > 0 && now - sp.lastHeard > 300) this.setPeer(id, { level: 0 });
        }
      }, 300),
    );
  }

  stop() {
    document.removeEventListener("pointerdown", this.resume);
    this.stopMic();
    this.subs.forEach((s) => s.then((f) => f()));
    this.subs = [];
    this.timers.forEach(clearInterval);
    this.timers = [];
    for (const id of [...this.speakers.keys()]) this.forget(id);
    this.ctx?.close();
    this.ctx = null;
    this.listeners.clear();
  }

  subscribe(fn: (s: VoiceState) => void) {
    this.listeners.add(fn);
    fn(this.state);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private set(patch: Partial<VoiceState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn(this.state));
  }

  private setPeer(id: string, patch: Partial<PeerVoice>) {
    const old = this.state.peers[id] ?? QUIET;
    this.set({ peers: { ...this.state.peers, [id]: { ...old, ...patch } } });
  }

  private announce() {
    api.sendSync({ type: "voice", micOn: this.state.micOn }).catch(() => {});
  }

  /** This person's volume, 0 to 1.5. */
  setVolume(id: string, v: number) {
    this.setPeer(id, { volume: v });
    const sp = this.speakers.get(id);
    if (sp) sp.gain.gain.value = v;
  }

  /** They left the room: free their decoder. */
  forget(id: string) {
    this.dropSpeaker(id);
    if (this.state.peers[id]) {
      const peers = { ...this.state.peers };
      delete peers[id];
      this.set({ peers });
    }
  }

  /**
   * They (re)joined: play their voice through a fresh chain, so nothing from their
   * last visit (frame numbers, decoder state) gets in the way. Keeps their volume.
   */
  rejoined(id: string) {
    this.dropSpeaker(id);
    this.announce(); // let them know our mic state straight away
  }

  private dropSpeaker(id: string) {
    const sp = this.speakers.get(id);
    if (!sp) return;
    if (sp.decoder && sp.decoder.state !== "closed") sp.decoder.close();
    sp.node.disconnect();
    sp.gain.disconnect();
    this.speakers.delete(id);
  }

  async toggleMic() {
    if (this.state.micOn || this.state.starting) this.stopMic();
    else await this.startMic();
  }

  // ------------------------------------------------------------ capture

  private async startMic() {
    this.set({ starting: true, error: null });
    const stream = await this.openMic();
    if (!stream) return;
    this.ensureContext(); // a click just happened, so audio is allowed to start
    this.lastSent = Date.now();
    this.restarts = [];
    this.set({ micOn: true, starting: false });
    this.announce();
    this.capture(stream);
  }

  /** Asks for the mic. On failure says why and leaves the mic off. */
  private async openMic(): Promise<MediaStream | null> {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: SAMPLE_RATE,
        },
      });
    } catch (e) {
      const blocked = e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "SecurityError");
      this.set({
        micOn: false,
        starting: false,
        myLevel: 0,
        error: blocked
          ? "Microphone access was blocked. Allow it for this site, and for the browser in your computer's privacy settings."
          : "Couldn't find a microphone.",
      });
      this.announce();
      return null;
    }
  }

  private capture(stream: MediaStream) {
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    // Unplugged, switched or taken away by Windows: get the mic back.
    track.addEventListener("ended", () => {
      if (this.stream === stream && this.state.micOn) this.restartCapture();
    });
    this.pump(stream, track);
  }

  /** The mic is meant to be on but nothing is going out: open it again from scratch. */
  private async restartCapture() {
    if (this.restarting) return;
    this.restarting = true;
    try {
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < 30_000);
      this.restarts.push(now);
      // Keeps failing (no mic at all any more): stop and say so rather than loop.
      if (this.restarts.length > 5) {
        this.stopMic();
        this.set({ error: "The microphone stopped working. Turn it on again, or check it in your computer's sound settings." });
        return;
      }
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null;
      this.closeEncoder();
      const stream = await this.openMic();
      if (!stream) return;
      if (!this.state.micOn) {
        stream.getTracks().forEach((t) => t.stop()); // turned off meanwhile
        return;
      }
      this.lastSent = Date.now();
      this.capture(stream);
    } finally {
      this.restarting = false;
    }
  }

  private closeEncoder() {
    if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    this.encoder = null;
    this.encoderFormat = "";
  }

  private stopMic() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.closeEncoder();
    const was = this.state.micOn;
    this.set({ micOn: false, starting: false, myLevel: 0 });
    if (was) this.announce();
  }

  private async pump(stream: MediaStream, track: MediaStreamTrack) {
    let reader: ReadableStreamDefaultReader<AudioData>;
    try {
      reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    } catch {
      return; // the watchdog opens the mic again
    }
    let levelAt = 0;
    try {
      while (this.stream === stream) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        try {
          // A new encoder when there's none, the last one failed, or the mic's format changed.
          const format = `${frame.sampleRate}/${frame.numberOfChannels}`;
          if (!this.encoder || this.encoder.state === "closed" || format !== this.encoderFormat) {
            this.closeEncoder();
            this.encoder = this.makeEncoder(frame);
            this.encoderFormat = format;
          }
          if (this.encoder.state === "configured") this.encoder.encode(frame);

          const now = performance.now();
          if (now - levelAt > 100) {
            levelAt = now;
            const buf = new Float32Array(frame.numberOfFrames);
            frame.copyTo(buf, { planeIndex: 0, format: "f32-planar" });
            this.set({ myLevel: rms(buf) });
          }
        } catch {
          this.closeEncoder(); // rebuilt with the next frame
        } finally {
          frame.close();
        }
      }
    } catch {
      /* mic stopped; if it's still meant to be on, the watchdog opens it again */
    } finally {
      reader.releaseLock();
    }
  }

  private makeEncoder(first: AudioData) {
    const enc = new AudioEncoder({
      output: (chunk) => {
        const bytes = new Uint8Array(chunk.byteLength + 2);
        bytes[0] = (this.seq >> 8) & 0xff;
        bytes[1] = this.seq & 0xff;
        this.seq = (this.seq + 1) & 0xffff;
        chunk.copyTo(bytes.subarray(2));
        this.lastSent = Date.now();
        api.voiceSend(bytes).catch(() => {});
      },
      // The encoder closes itself on an error; the next frame builds a new one.
      error: () => {
        if (this.encoder === enc) this.encoder = null;
      },
    });
    enc.configure({
      codec: "opus",
      sampleRate: first.sampleRate,
      numberOfChannels: first.numberOfChannels,
      bitrate: 32000,
      opus: { frameDuration: 20000, complexity: 9 },
    } as AudioEncoderConfig);
    return enc;
  }

  // ------------------------------------------------------------ playback

  private ensureContext() {
    if (this.ctx?.state === "closed") {
      // Gone (audio device trouble): start over, and everyone's chain with it.
      for (const id of [...this.speakers.keys()]) this.dropSpeaker(id);
      this.ctx = null;
    }
    if (this.ctx) {
      if (this.ctx.state === "suspended") this.ctx.resume();
      return;
    }
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
    this.ctx = ctx;
    this.workletLoaded = false;
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    ctx.audioWorklet
      .addModule(url)
      .then(() => {
        if (this.ctx === ctx) this.workletLoaded = true;
      })
      .catch(() => {
        // Try again from scratch on the next frame.
        if (this.ctx === ctx) {
          this.ctx = null;
          ctx.close();
        }
      });
  }

  private speaker(id: string): Speaker | null {
    const have = this.speakers.get(id);
    if (have) return have;
    const ctx = this.ctx;
    if (!ctx || !this.workletLoaded) return null; // frames before the worklet is ready are dropped
    const node = new AudioWorkletNode(ctx, "hearth-voice-out", { outputChannelCount: [2] });
    const gain = ctx.createGain();
    gain.gain.value = this.state.peers[id]?.volume ?? 1;
    node.connect(gain).connect(ctx.destination);
    const sp: Speaker = { decoder: null, node, gain, lastSeq: -1, lastFrame: 0, lastHeard: 0 };
    this.speakers.set(id, sp);
    return sp;
  }

  private decoderFor(id: string, sp: Speaker) {
    if (sp.decoder && sp.decoder.state !== "closed") return sp.decoder;
    const dec = new AudioDecoder({
      output: (data) => {
        const pcm = new Float32Array(data.numberOfFrames);
        data.copyTo(pcm, { planeIndex: 0, format: "f32-planar" });
        data.close();
        // Measure before handing the samples over: sending empties this side's copy.
        const level = rms(pcm);
        sp.node.port.postMessage(pcm, [pcm.buffer]);
        sp.lastHeard = Date.now();
        this.setPeer(id, { level });
      },
      error: () => {
        sp.decoder = null; // rebuilt on the next frame
      },
    });
    dec.configure({ codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
    sp.decoder = dec;
    return dec;
  }

  private receive(from: string, frame: Uint8Array) {
    if (!from || !(frame instanceof Uint8Array) || frame.length < 3) return;
    this.ensureContext();
    const sp = this.speaker(from);
    if (!sp) return;
    const seq = (frame[0] << 8) | frame[1];
    const now = Date.now();
    if (sp.lastSeq >= 0 && now - sp.lastFrame < 2000) {
      const behind = (sp.lastSeq - seq + 0x10000) & 0xffff;
      if (behind === 0) return; // the same frame twice
      if (behind < RESTART_GAP) return; // arrived after a newer one: too late for live voice
      if (behind < 0x8000) {
        // Far behind: they started a new stream (rejoined, or their app restarted).
        if (sp.decoder && sp.decoder.state !== "closed") sp.decoder.close();
        sp.decoder = null;
      }
    }
    sp.lastSeq = seq;
    sp.lastFrame = now;
    if (!this.state.peers[from]?.micOn) this.setPeer(from, { micOn: true });
    try {
      this.decoderFor(from, sp).decode(
        new EncodedAudioChunk({ type: "key", timestamp: seq * 20000, data: new Uint8Array(frame.slice(2)) }),
      );
    } catch {
      sp.decoder = null; // a broken frame; start over with the next one
    }
  }
}
