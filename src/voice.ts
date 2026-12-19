// Voice chat.
//
// Mic → Chromium's echo cancellation / noise suppression / auto gain (same as a
// Meet call, and it also cancels the video sound this app is playing) → Opus at
// 32 kbps in 20 ms frames (WebCodecs) → Rust → QUIC datagram to the other person.
//
// Other person → Rust → Opus decode → small jitter buffer in an AudioWorklet → speakers.
// Wire format of a frame: [seq: u16 big endian][opus packet].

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

export type VoiceState = {
  micOn: boolean;
  starting: boolean;
  myLevel: number;
  partnerMicOn: boolean;
  partnerLevel: number;
  partnerVolume: number;
  error: string | null;
};

function rms(samples: Float32Array) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

export class VoiceController {
  state: VoiceState = {
    micOn: false,
    starting: false,
    myLevel: 0,
    partnerMicOn: false,
    partnerLevel: 0,
    partnerVolume: 1,
    error: null,
  };
  private listeners = new Set<(s: VoiceState) => void>();
  private subs: Promise<() => void>[] = [];
  private timers: number[] = [];
  private resume = () => {
    if (this.ctx?.state === "suspended") this.ctx.resume();
  };

  // capture
  private stream: MediaStream | null = null;
  private encoder: AudioEncoder | null = null;
  private seq = 0;

  // playback
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private gain: GainNode | null = null;
  private decoder: AudioDecoder | null = null;
  private lastSeq = -1;
  private lastHeard = 0;

  start() {
    this.subs.push(on<number[]>("voice", (frame) => this.receive(frame)));
    this.subs.push(
      on<{ type?: string; micOn?: boolean }>("sync", (m) => {
        if (m?.type === "voice") this.set({ partnerMicOn: !!m.micOn });
      }),
    );
    // Audio may only start after a click; resume on the next one if it was blocked.
    document.addEventListener("pointerdown", this.resume);
    // Re-announce mic state now and then, so someone who (re)joins knows it.
    this.timers.push(window.setInterval(() => this.announce(), 4000));
    // Let the speaking glow fade out when nothing arrives.
    this.timers.push(
      window.setInterval(() => {
        if (this.state.partnerLevel > 0 && Date.now() - this.lastHeard > 300) this.set({ partnerLevel: 0 });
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
    this.decoder?.close();
    this.decoder = null;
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

  private announce() {
    api.sendSync({ type: "voice", micOn: this.state.micOn }).catch(() => {});
  }

  setPartnerVolume(v: number) {
    this.set({ partnerVolume: v });
    if (this.gain) this.gain.gain.value = v;
  }

  async toggleMic() {
    if (this.state.micOn || this.state.starting) this.stopMic();
    else await this.startMic();
  }

  // ------------------------------------------------------------ capture

  private async startMic() {
    this.set({ starting: true, error: null });
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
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
        starting: false,
        error: blocked
          ? "Microphone access was blocked. Allow it in Windows Settings → Privacy → Microphone."
          : "Couldn't find a microphone.",
      });
      return;
    }
    this.ensurePlayback(); // a click just happened, so audio is allowed to start
    this.set({ micOn: true, starting: false });
    this.announce();
    this.pump(this.stream.getAudioTracks()[0]);
  }

  private stopMic() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    this.encoder = null;
    const was = this.state.micOn;
    this.set({ micOn: false, starting: false, myLevel: 0 });
    if (was) this.announce();
  }

  private async pump(track: MediaStreamTrack) {
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    const stream = this.stream;
    let levelAt = 0;
    try {
      while (this.stream === stream) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        if (!this.encoder) this.encoder = this.makeEncoder(frame);
        if (this.encoder.state === "configured") this.encoder.encode(frame);

        const now = performance.now();
        if (now - levelAt > 100) {
          levelAt = now;
          const buf = new Float32Array(frame.numberOfFrames);
          frame.copyTo(buf, { planeIndex: 0, format: "f32-planar" });
          this.set({ myLevel: rms(buf) });
        }
        frame.close();
      }
    } catch {
      /* mic stopped */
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
        api.voiceSend(Array.from(bytes)).catch(() => {});
      },
      error: (e) => this.set({ error: `Voice encoder failed: ${e.message}` }),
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

  private ensurePlayback() {
    if (this.ctx) {
      if (this.ctx.state === "suspended") this.ctx.resume();
      return;
    }
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
    this.ctx = ctx;
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
    ctx.audioWorklet.addModule(url).then(() => {
      if (this.ctx !== ctx) return;
      this.node = new AudioWorkletNode(ctx, "hearth-voice-out", { outputChannelCount: [2] });
      this.gain = ctx.createGain();
      this.gain.gain.value = this.state.partnerVolume;
      this.node.connect(this.gain).connect(ctx.destination);
    });
    this.decoder = new AudioDecoder({
      output: (data) => {
        const pcm = new Float32Array(data.numberOfFrames);
        data.copyTo(pcm, { planeIndex: 0, format: "f32-planar" });
        data.close();
        this.node?.port.postMessage(pcm, [pcm.buffer]);
        this.lastHeard = Date.now();
        this.set({ partnerLevel: rms(pcm) });
      },
      error: () => {
        this.decoder = null; // rebuilt on the next frame
      },
    });
    this.decoder.configure({ codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: 1 });
  }

  private receive(frame: number[]) {
    if (frame.length < 3) return;
    if (!this.decoder || this.decoder.state === "closed") {
      this.ctx?.close();
      this.ctx = null;
      this.node = null;
      this.ensurePlayback();
    }
    const seq = (frame[0] << 8) | frame[1];
    // Drop frames that arrive after a newer one (late = useless for live voice).
    if (this.lastSeq >= 0 && Date.now() - this.lastHeard < 2000) {
      const diff = (seq - this.lastSeq + 0x10000) & 0xffff;
      if (diff === 0 || diff > 0x8000) return;
    }
    this.lastSeq = seq;
    if (!this.state.partnerMicOn) this.set({ partnerMicOn: true });
    this.decoder!.decode(
      new EncodedAudioChunk({ type: "key", timestamp: seq * 20000, data: new Uint8Array(frame.slice(2)) }),
    );
  }
}
